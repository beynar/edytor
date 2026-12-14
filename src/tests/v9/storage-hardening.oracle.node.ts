import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import { bindIndexeddbProvider } from '../../lib/crdt/providers/indexeddb.js';
import { rtop, UPDATES } from '../../lib/crdt/providers/container.js';
import { Y } from '../../lib/crdt/engine.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { asEngineDoc } from '../../lib/crdt/structs.js';
import { bindCrdt, defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import type { EdytorDoc } from '../../lib/crdt/edytor-doc.js';

const { IndexeddbPersistence, storeState, clearDocument } = bindIndexeddbProvider(Y);
const modes = ['success', 'quota', 'add', 'delete', 'count'] as const;
type Mode = (typeof modes)[number];

// Scope the fault to the compactor's write. The initial fetch also counts
// rows and must be allowed to commit. Abort after a successful request.
function interrupt(mode: Mode) {
	const proto = IDBObjectStore.prototype;
	const add = proto.add,
		remove = proto.delete,
		count = proto.count;
	let write: IDBTransaction | undefined;
	const after = <T>(op: string, store: IDBObjectStore, req: IDBRequest<T>) => {
		if (mode === op && write === store.transaction)
			req.addEventListener('success', () => store.transaction.abort());
		return req;
	};
	const spies = [
		vi.spyOn(proto, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
			write = this.transaction;
			if (mode === 'quota') throw new DOMException('full', 'QuotaExceededError');
			return after('add', this, add.call(this, value, key));
		}),
		vi.spyOn(proto, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
			return after('delete', this, remove.call(this, key));
		}),
		vi.spyOn(proto, 'count').mockImplementation(function (this: IDBObjectStore, key) {
			return after('count', this, count.call(this, key));
		})
	];
	return () => spies.forEach((s) => s.mockRestore());
}

const rounds = Number(import.meta.env.EDYTOR_STORAGE_ROUNDS ?? 1);
test.each(modes)('retain both writers through compaction %s, reopen and purge', async (mode) => {
	expect(Number.isInteger(rounds) && rounds > 0).toBe(true);
	const name = 'oracle-compact-' + mode;
	const open = async (initial = false) => {
		const backend = createCrdtBackend(
			initial
				? { initial: { children: ['a', 'b', 'obsolete'].map((id) => ({ id, type: 'paragraph' })) } }
				: {}
		);
		const provider = new IndexeddbPersistence(name, backend.ydoc, { disableBc: true });
		await provider.whenSynced;
		return {
			backend,
			provider,
			async rows() {
				// A read transaction is queued behind all preceding writes.
				return rtop(provider.db!.transaction(UPDATES).objectStore(UPDATES).getAll());
			},
			async close() {
				await provider.destroy();
				backend.destroy();
			}
		};
	};
	const expected = { a: '', b: '' };
	const check = (doc: ReturnType<typeof createCrdtBackend>) => {
		expect(doc.children(null)).toEqual(['a', 'b']);
		expect(doc.textOf('a')).toBe(expected.a);
		expect(doc.textOf('b')).toBe(expected.b);
	};
	try {
		const a = await open(true);
		let snapshot: Uint8Array;
		try {
			await a.rows();
			const b = await open();
			try {
				snapshot = b.backend.encodeState();
				a.backend.commit([{ op: 'remove', ids: ['obsolete'] }]);
				for (let i = 0; i < rounds; i++) {
					for (const id of ['a', 'b'] as const) {
						const tab = id === 'a' ? a : b;
						const text = id === 'a' ? '📌' + i : '界' + i;
						tab.backend.commit([
							{ op: 'splice', block: id, offset: expected[id].length, del: 0, ins: text }
						]);
						expected[id] += text;
					}
					const before = await a.rows();
					const restore = interrupt(mode);
					try {
						if (mode === 'success') await storeState(a.provider);
						else
							await expect(storeState(a.provider)).rejects.toThrow(
								mode === 'quota' ? 'full' : 'aborted'
							);
					} finally {
						restore();
					}
					const rows = await a.rows();
					if (mode === 'success') expect(rows).toHaveLength(1);
					else expect(rows).toEqual(before);
					check(a.backend);
					const cold = await open();
					try {
						check(cold.backend);
					} finally {
						await cold.close();
					}
				}
			} finally {
				await b.close();
			}
		} finally {
			await a.close();
		}
		const recovered = await open();
		try {
			check(recovered.backend);
			await storeState(recovered.provider);
			expect(await recovered.rows()).toHaveLength(1);
			const bytes = recovered.backend.encodeState();
			const room = loadDocument(bytes, { actor: { id: 'purger' }, semantics: defaultSemantics });
			const fresh = createCrdtBackend();
			try {
				const { doc, facade } = room;
				room.sync();
				const horizon = { at: 1, sv: Y.encodeStateVector(doc) };
				doc.transact(() => {
					const report = bindCrdt(Y).doc.purge(asEngineDoc(doc), facade as EdytorDoc, horizon);
					expect(report.removed).toBeGreaterThan(0);
				}, Symbol('purge'));
				fresh.applyUpdate(Y.encodeStateAsUpdate(doc));
				check(fresh);
				for (const stale of [snapshot, bytes, snapshot]) {
					fresh.applyUpdate(stale, 'remote');
					check(fresh);
				}
				expect(fresh.canUndo()).toBe(false);
			} finally {
				fresh.destroy();
				room.destroy();
			}
		} finally {
			await recovered.close();
		}
	} finally {
		await clearDocument(name);
	}
});
