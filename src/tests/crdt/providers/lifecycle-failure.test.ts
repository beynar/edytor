/**
 * Provider lifecycle + terminal-failure pins (D4 / D10 / D22 / D24).
 *
 * - `failed` is the terminal half of the sync contract: a provider that can
 *   never reach `synced` reports it exactly once — destroy-before-sync, a
 *   persistence load failure (including a container of another schema
 *   generation, D-2). Never on a synced provider, never twice.
 * - The hydration-refusal latch (D10) is deleted with per-row staging
 *   (L55): under D-2 an unversioned row hydrates into a read-only,
 *   quarantined doc.
 * - `whenSynced` settles on destroy-before-open — rejects, never hangs,
 *   and `destroy()` itself still resolves (D22).
 * - A refused inbound payload (a forged stamp) produces exactly one
 *   schema-mismatch report (D24); the provider never reports its own
 *   document's state (D-2: that signal is the document's).
 * - BroadcastChannel room lifecycle: `connectBc`/`disconnectBc` drive
 *   membership; a peer that leaves stops receiving and resyncs on rejoin.
 */
// @ts-nocheck -- tests import vendored engine JS directly (excluded lane).
import 'fake-indexeddb/auto';
import { bindProviders } from '../../../lib/crdt/providers/index.js';
import { Awareness } from '../../../lib/crdt/protocols/awareness.js';
import { createEditor } from '../../../lib/core/editor.js';
import { applyRoomAccess, connectSync } from '../../../lib/crdt/v9/sync.js';
import { createCrdtBackend } from '../../../lib/crdt/v9/backend.js';
import { describe, expect, test, vi } from 'vitest';
import * as Y from '../../../lib/crdt/vendor/yjs/src/index.js';
import { bindIndexeddbProvider } from '../../../lib/crdt/providers/indexeddb.js';
import { bindSync } from '../../../lib/crdt/protocols/sync.js';
import { checkSchema, SchemaMismatchError } from '../../../lib/crdt/admission.js';
import * as encoding from 'lib0-v14/encoding';
import { tabs as bc } from '../../../lib/crdt/providers/room.js';
import * as idb from 'lib0-v14/indexeddb';
import {
	writeProtocolVersion,
	generationDbName,
	GENERATION_KEY,
	GENERATION_RECORD
} from '../../../lib/crdt/protocols/envelope.js';

const providers = bindIndexeddbProvider(Y);
const sync = bindSync(Y);

const nextTick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, timeout = 5000) => {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeout) throw new Error('until() timed out');
		await new Promise((r) => setTimeout(r, 10));
	}
};

let counter = 0;
const uniqueName = (base) => `${base}-${counter++}`;

/**
 * A rogue doc carrying registry content but NO meta.v — the 'unversioned'
 * refusal path (no EdytorDoc init needed: the gate reads raw roots).
 */
const makeUnversionedUpdate = (key = 'rogue') => {
	const rogue = new Y.Doc();
	rogue.get('blocks').setAttr(
		key,
		(() => {
			const n = new Y.Node('block');
			n.setAttr('id', key);
			n.setAttr('type', 'paragraph');
			return n;
		})()
	);
	return Y.encodeStateAsUpdate(rogue);
};

/** A same-generation update carrying a forged `meta.v = 99` stamp. */
const makeV99Update = () => {
	const rogue = new Y.Doc();
	rogue.clientID = Number.MAX_SAFE_INTEGER;
	rogue.transact(() => rogue.get('meta').setAttr('v', 99));
	return Y.encodeStateAsUpdate(rogue);
};

const readRows = async (name) => {
	const db = await idb.openDB(generationDbName(name), () => {});
	try {
		const [updates] = idb.transact(db, ['updates'], 'readonly');
		return await idb.getAll(updates);
	} finally {
		db.close();
	}
};

/** Seed the v14 generation DB directly: generation record + update rows. */
const seedGenerationDb = async (name, rows, customEntries = {}) => {
	const db = await idb.openDB(generationDbName(name), (db) =>
		idb.createStores(db, [['updates', { autoIncrement: true }], ['custom']])
	);
	try {
		const [updatesStore, custom] = idb.transact(db, ['updates', 'custom']);
		await idb.rtop(custom.put({ ...GENERATION_RECORD }, GENERATION_KEY));
		for (const [k, v] of Object.entries(customEntries)) {
			await idb.rtop(custom.put(v, k));
		}
		for (const row of rows) {
			const copy = new Uint8Array(row.byteLength);
			copy.set(row);
			await idb.addAutoKey(updatesStore, copy.buffer);
		}
	} finally {
		db.close();
	}
};

describe('failure channel (D4) — IndexeddbPersistence', () => {
	test('destroy before sync rejects whenSynced and emits failed exactly once (D22)', async () => {
		const name = uniqueName('fail-destroy');
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		const failed = [];
		p.on('failed', (error, provider) => failed.push([error, provider]));

		// Destroy BEFORE the open/hydration settles — the provider can never
		// reach synced. destroy() itself resolves (there is a handle to
		// close once the open lands); whenSynced rejects.
		await p.destroy();
		await expect(p.whenSynced).rejects.toThrow(/destroyed before it synced/);
		expect(failed.length).toBe(1);
		expect(failed[0][0]).toBeInstanceOf(Error);
		expect(failed[0][1]).toBe(p);
		expect(p.synced).toBe(false);

		// Idempotent destroy does not re-emit.
		await p.destroy();
		expect(failed.length).toBe(1);
	});

	test('an aborted generation stamp leaves a new store reopenable', async () => {
		const name = uniqueName('stamp');
		const doc = new Y.Doc();
		doc.get('content').insert(0, 'offline');
		const count = IDBObjectStore.prototype.count;
		let calls = 0;
		const spy = vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function () {
			const req = count.call(this);
			if (++calls === 2) req.addEventListener('success', () => this.transaction.abort());
			return req;
		});
		const first = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
		try {
			await expect(first.whenSynced).rejects.toThrow();
		} finally {
			await first.destroy();
			spy.mockRestore();
		}
		expect(await readRows(name)).toEqual([]);
		const next = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
		try {
			await next.whenSynced;
			expect(doc.get('content').length).toBe(7);
		} finally {
			await next.destroy();
			doc.destroy();
		}
	});
	test('an aborted startup snapshot cannot suppress durable offline edits', async () => {
		const name = uniqueName('startup');
		const doc = new Y.Doc();
		const first = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
		await first.whenSynced;
		doc.transact(() => doc.get('content').setAttr('offline', 'edit'));
		await readRows(name);
		await first.destroy();
		doc.destroy();
		const add = IDBObjectStore.prototype.add;
		const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (value) {
			const req = add.call(this, value);
			req.addEventListener('success', () => this.transaction.abort());
			return req;
		});
		const restored = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, restored, { disableBc: true });
		const errors = [];
		p.on('message-error', (e) => errors.push(e));
		try {
			await p.whenSynced;
			expect(restored.get('content').getAttr('offline')).toBe('edit');
			await until(() => errors.length > 0);
			expect(errors).toHaveLength(1);
		} finally {
			spy.mockRestore();
			await p.destroy();
			restored.destroy();
		}
	});
	test.each(['quota', 'abort', 'queued', 'close', 'doc-close'])(
		'reports %s and retains the live edit for a retry',
		async (mode) => {
			const name = uniqueName(mode);
			const doc = new Y.Doc();
			const p = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
			await p.whenSynced;
			const before = await readRows(name);
			const errors = [];
			p.on('message-error', (e) => errors.push(e));
			const add = IDBObjectStore.prototype.add;
			let done;
			const finished = new Promise((resolve) => {
				done = resolve;
			});
			const spy = vi
				.spyOn(IDBObjectStore.prototype, 'add')
				.mockImplementationOnce(function (value) {
					if (mode === 'quota') {
						done();
						throw new DOMException('full', 'QuotaExceededError');
					}
					const req = add.call(this, value);
					this.transaction.addEventListener('abort', done);
					req.addEventListener('success', () => this.transaction.abort());
					return req;
				});
			try {
				doc.transact(() => doc.get('content').setAttr('draft', 'unsaved'));
				const queued = mode === 'queued' || mode.endsWith('close');
				if (queued) doc.transact(() => doc.get('content').setAttr('next', 'saved'));
				if (mode === 'doc-close') doc.destroy();
				if (mode.endsWith('close')) await p.destroy();
				await finished;
				await until(() => errors.length > 0);
				expect(doc.get('content').getAttr('draft')).toBe('unsaved');
				if (!queued) expect(await readRows(name)).toEqual(before);
				expect(errors).toHaveLength(1);
				if (!queued) doc.transact(() => doc.get('content').setAttr('next', 'saved'));
				const recovered = new Y.Doc();
				for (const row of await readRows(name)) Y.applyUpdate(recovered, new Uint8Array(row));
				expect(recovered.get('content').getAttr('draft')).toBe('unsaved');
				expect(recovered.get('content').getAttr('next')).toBe('saved');
				recovered.destroy();
			} finally {
				spy.mockRestore();
				await p.destroy();
				doc.destroy();
			}
		}
	);
	test('destroy after sync emits no failure', async () => {
		const name = uniqueName('fail-after-sync');
		const p = new providers.IndexeddbPersistence(name, new Y.Doc());
		await p.whenSynced;
		const failed = [];
		p.on('failed', (e) => failed.push(e));
		await p.destroy();
		expect(failed.length).toBe(0);
	});

	test('a generation load failure emits failed once alongside load-error', async () => {
		const name = uniqueName('fail-load');
		// A populated v14-named DB stamped with a FOREIGN record fails the
		// storage gate — the load-error path.
		await seedGenerationDb(name, [makeUnversionedUpdate()], {
			[GENERATION_KEY]: { engine: 'yjs-v13', protocol: 13 }
		});
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		const failed = [];
		const loadErrors = [];
		p.on('failed', (e) => failed.push(e));
		p.on('load-error', (e) => loadErrors.push(e));

		await expect(p.whenSynced).rejects.toThrow(/not a v14 document generation/);
		expect(p.synced).toBe(false);
		expect(loadErrors.length).toBe(1);
		expect(failed.length).toBe(1);

		// Destroying the failed provider does not double-report.
		await p.destroy();
		expect(failed.length).toBe(1);
	});

	test('a container of another schema generation emits failed once and never joins', async () => {
		const name = uniqueName('fail-schema-gen');
		await seedGenerationDb(name, [makeV99Update()], {
			[GENERATION_KEY]: { ...GENERATION_RECORD, schema: 99 }
		});
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		const failed = [];
		p.on('failed', (e) => failed.push(e));
		await expect(p.whenSynced).rejects.toThrow(/not a v14 document generation/);
		expect(p.synced).toBe(false);
		expect(p.bcconnected).toBe(false);
		expect(failed.length).toBe(1);
		await p.destroy();
		expect(failed.length).toBe(1);
	});

	// D-2 / R13: the container record proves the generation, so an
	// unversioned row (registry content, no stamp) is not refused — it
	// hydrates, the provider syncs, and the document is read-only and
	// quarantined until admission accepts it. Nothing fails, nothing is
	// reported, nothing is compacted away.
	test('an unversioned row hydrates into a read-only, quarantined doc (D-2)', async () => {
		const name = uniqueName('fail-refused');
		const row = makeUnversionedUpdate();
		await seedGenerationDb(name, [row]);
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		const failed = [];
		const mismatches = [];
		p.on('failed', (e) => failed.push(e));
		p.on('schema-mismatch', (d) => mismatches.push(d));

		await p.whenSynced;
		expect(p.synced).toBe(true);
		expect(failed.length).toBe(0);
		expect(mismatches.length).toBe(0);
		expect(checkSchema(doc)?.kind).toBe('unversioned');
		expect(doc.get('blocks').getAttr('rogue')).toBeDefined();

		// Quarantine: a local write is not persisted, and nothing compacts.
		doc.transact(() => doc.get('scratch').setAttr('local', 1));
		await providers.storeState(p);
		const stored = new Y.Doc();
		for (const r of await readRows(name)) Y.applyUpdate(stored, new Uint8Array(r));
		expect(stored.get('scratch').getAttr('local')).toBeUndefined();
		expect(
			(await readRows(name)).some((r) => new Uint8Array(r).every((b, i) => b === row[i]))
		).toBe(true);
		await p.destroy();
		expect(failed.length).toBe(0);
	});

	test('a read-only (forged-stamp) provider still receives valid peer updates', async () => {
		const name = uniqueName('fail-recover');
		await seedGenerationDb(name, [makeV99Update()]);
		const docA = new Y.Doc();
		const pA = new providers.IndexeddbPersistence(name, docA);
		await pA.whenSynced;

		// A peer in the same room keeps feeding it — a read-only document
		// is quarantined outbound, not deaf inbound.
		const docB = new Y.Doc();
		docB.get('content').setAttr('peer', 'live');
		const e = encoding.createEncoder();
		writeProtocolVersion(e);
		encoding.writeVarUint(e, 0);
		sync.writeSyncStep2(e, docB);
		bc.publish(generationDbName(name), encoding.toUint8Array(e).slice().buffer, 'peer');
		await until(() => docA.get('content').getAttr('peer') === 'live', 4000);

		await pA.destroy();
	});
});

describe('schema-mismatch reporting (D24)', () => {
	/** A v14-enveloped SyncStep2 carrying `live`'s state plus a forged v99 stamp. */
	const forgedStep2 = (live) => {
		const rogueDoc = new Y.Doc();
		rogueDoc.clientID = Number.MAX_SAFE_INTEGER;
		Y.applyUpdate(rogueDoc, Y.encodeStateAsUpdate(live));
		rogueDoc.transact(() => rogueDoc.get('meta').setAttr('v', 99));
		rogueDoc.get('blocks').setAttr('rogue', new Y.Node('block'));
		const e = encoding.createEncoder();
		writeProtocolVersion(e);
		encoding.writeVarUint(e, 0); // messageSync
		sync.writeSyncStep2(e, rogueDoc);
		return encoding.toUint8Array(e).slice().buffer;
	};

	test('a refused inbound payload reports schema-mismatch exactly once', async () => {
		const name = uniqueName('d24');
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		await p.whenSynced;
		const mismatches = [];
		const msgErrs = [];
		p.on('schema-mismatch', (d) => mismatches.push(d));
		p.on('message-error', (e) => msgErrs.push(e));

		bc.publish(generationDbName(name), forgedStep2(doc), 'foreign');
		await nextTick(60);

		// Exactly one structured report + its SchemaMismatchError mirror on
		// the error channel.
		expect(mismatches.length).toBe(1);
		expect(mismatches[0].problem).toMatchObject({ kind: 'unsupported', version: 99 });
		expect(msgErrs.filter((err) => err instanceof SchemaMismatchError).length).toBe(1);
		expect(doc.get('blocks').getAttr('rogue')).toBeUndefined();
		await p.destroy();
	});

	test('a refused payload on an independently read-only doc adds exactly one report', async () => {
		const name = uniqueName('d24-dirty');
		const doc = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, doc);
		await p.whenSynced;
		const mismatches = [];
		p.on('schema-mismatch', (d) => mismatches.push(d));

		// A local write leaves the doc read-only: the provider quarantines
		// it silently — the visible signal is the document's (D-2).
		doc.get('blocks').setAttr('local-rogue', new Y.Node('block'));
		await nextTick();
		expect(mismatches.length).toBe(0);

		// The refused inbound reports its own verdict exactly once.
		bc.publish(generationDbName(name), forgedStep2(doc), 'foreign');
		await nextTick(60);
		expect(mismatches.length).toBe(1);
		expect(doc.get('blocks').getAttr('rogue')).toBeUndefined();
		await p.destroy();
	});
});

describe('BroadcastChannel room lifecycle', () => {
	test('disconnectBc leaves the room; connectBc rejoins and resyncs', async () => {
		const name = uniqueName('bc-life');
		const docA = new Y.Doc();
		const docB = new Y.Doc();
		const pA = new providers.IndexeddbPersistence(name, docA);
		const pB = new providers.IndexeddbPersistence(name, docB);
		await pA.whenSynced;
		await pB.whenSynced;
		expect(pA.bcconnected).toBe(true);
		expect(pB.bcconnected).toBe(true);

		// B leaves the room — A's updates stop reaching it.
		pB.disconnectBc();
		expect(pB.bcconnected).toBe(false);
		docA.get('content').setAttr('while-away', 1);
		await nextTick(80);
		expect(docB.get('content').getAttr('while-away')).toBeUndefined();

		// Rejoin: the SyncStep1 re-handshake pulls the missed state, and
		// live updates flow again.
		pB.connectBc();
		docA.get('content').setAttr('after-back', 2);
		await until(() => docB.get('content').getAttr('while-away') === 1, 4000);
		expect(docB.get('content').getAttr('after-back')).toBe(2);
		expect(pB.synced).toBe(true);

		await pA.destroy();
		await pB.destroy();
	});

	test('awareness removal announces the disconnect to the room', async () => {
		const name = uniqueName('bc-aw');
		const docA = new Y.Doc();
		const docB = new Y.Doc();
		const pA = new providers.IndexeddbPersistence(name, docA);
		const pB = new providers.IndexeddbPersistence(name, docB);
		await pA.whenSynced;
		await pB.whenSynced;

		pA.awareness.setLocalStateField('user', { name: 'ada' });
		await until(() => pB.awareness.getStates().get(docA.clientID)?.user?.name === 'ada', 4000);

		// Leaving the room publishes an awareness removal for the doc's
		// client — B observes the departure event. (End-state is NOT
		// pinned: a peer rebroadcasts the removal back to pA, whose live
		// local state rebuts it with a clock bump — upstream semantics —
		// so a still-alive client may reappear. The DELIVERY is the pin.)
		const removals: number[] = [];
		pB.awareness.on('update', ({ removed }) => removals.push(...removed));
		pA.disconnectBc();
		await until(() => removals.includes(docA.clientID), 4000);

		await pA.destroy();
		await pB.destroy();
	});
});
test('a later compaction cannot delete the other tab snapshot when decoding previously failed', async () => {
	const name = uniqueName('compact-decode');
	const provider = async () => {
		const doc = new Y.Doc(),
			p = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
		await p.whenSynced;
		return p;
	};
	const a = await provider(),
		b = await provider();
	b.doc.get('content').insert(0, 'A'.repeat(5000));
	await providers.storeState(b);
	await b.destroy();
	vi.stubGlobal(
		'DecompressionStream',
		class {
			constructor() {
				throw new Error('injected temporary failure');
			}
		}
	);
	try {
		await expect(providers.storeState(a)).rejects.toThrow('injected temporary failure');
	} finally {
		vi.unstubAllGlobals();
	}
	await providers.storeState(a);
	await a.destroy();
	const r = await provider();
	try {
		expect(r.doc.get('content').length).toBe(5000);
	} finally {
		await r.destroy();
	}
});

test.each(['sync', 'factory'])(
	'4410 must not erase a store that %s could not load',
	async (mode) => {
		const server = 'ws://test',
			room = uniqueName('failed-reseed'),
			name = 'edytor:' + server + '/' + room;
		const update = makeUnversionedUpdate();
		await seedGenerationDb(name, [update], {
			[GENERATION_KEY]: { engine: 'yjs-v13', protocol: 13 }
		});
		const sockets = [];
		class Socket {
			readyState = 0;
			constructor() {
				sockets.push(this);
			}
			close() {}
		}
		const backend = createCrdtBackend();
		const awareness = new Awareness(backend.ydoc);
		const access = vi.fn();
		const options = { server, url: server, room, WebSocketPolyfill: Socket, onAccess: access };
		const editor = createEditor({ backend });
		const sync = mode === 'sync' ? connectSync(backend, options) : null;
		const unbind = sync && applyRoomAccess(editor, sync);
		const release =
			sync?.destroy ??
			bindProviders(Y).createWebsocketSync(options)({
				doc: backend.ydoc,
				awareness,
				access,
				synced: () => {}
			});
		const deletion = vi.spyOn(indexedDB, 'deleteDatabase');
		try {
			await until(() => sockets.length > 0);
			for (let i = 0; i < 2; i++) sockets.at(-1).onclose?.({ code: 4410, reason: 'reseeded' });
			await nextTick();
			expect(deletion).not.toHaveBeenCalledWith(generationDbName(name));
			expect(access).toHaveBeenCalledWith('read');
			if (sync) {
				expect(editor.readonly).toBe(true);
				const edit = vi.fn();
				editor.transact(edit);
				expect(edit).not.toHaveBeenCalled();
			}
		} finally {
			deletion.mockRestore();
			unbind?.();
			editor.destroy();
			await release();
			awareness.destroy();
			backend.destroy();
		}
		expect(await readRows(name)).toEqual([
			update.buffer.slice(update.byteOffset, update.byteOffset + update.byteLength)
		]);
	}
);

test.each(['opening', 'replay'])(
	'closing during %s flushes a local edit after stamp verification',
	async (mode) => {
		const name = uniqueName('close-' + mode);
		const first = new Y.Doc();
		const initial = new providers.IndexeddbPersistence(name, first, { disableBc: true });
		await initial.whenSynced;
		first.get('content').setAttr('old', 'present');
		await initial.destroy();
		first.destroy();
		const b = new Y.Doc();
		const p = new providers.IndexeddbPersistence(name, b, { disableBc: true });
		if (mode === 'replay') await new Promise((resolve) => b.on('update', () => resolve()));
		expect(p.synced).toBe(false);
		b.get('content').setAttr('new', 'draft');
		const closing = p.destroy();
		b.get('content').setAttr('late', 'elsewhere');
		b.destroy();
		await closing;
		const c = new Y.Doc();
		const reopened = new providers.IndexeddbPersistence(name, c, { disableBc: true });
		try {
			await reopened.whenSynced;
			const node = c.get('content');
			expect(node.getAttr('old')).toBe('present');
			expect(node.getAttr('new')).toBe('draft');
			expect(node.getAttr('late')).toBeUndefined();
		} finally {
			await reopened.destroy();
			c.destroy();
		}
	}
);

test('persistent quota failures bound full snapshots and retain the closing edit', async () => {
	const name = uniqueName('full');
	const encode = vi.fn(Y.encodeStateAsUpdate);
	const { IndexeddbPersistence } = bindIndexeddbProvider({ ...Y, encodeStateAsUpdate: encode });
	const b = new Y.Doc();
	const p = new IndexeddbPersistence(name, b, { disableBc: true });
	await p.whenSynced;
	await readRows(name);
	encode.mockClear();
	const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
		throw new DOMException('full', 'QuotaExceededError');
	});
	try {
		for (let i = 0; i < 20; i++) b.get('content').setAttr('draft', i);
		expect(encode.mock.calls.length).toBeLessThanOrEqual(1);
	} finally {
		add.mockRestore();
		await p.destroy();
		b.destroy();
	}
	const c = new Y.Doc();
	for (const row of await readRows(name)) Y.applyUpdate(c, new Uint8Array(row));
	expect(c.get('content').getAttr('draft')).toBe(19);
	c.destroy();
});

test('closing directly from the first change notification freezes nested edits', async () => {
	const room = uniqueName('inside-replay');
	const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'A' }] }] };
	const a = createCrdtBackend({ initial });
	const first = new providers.IndexeddbPersistence(room, a.ydoc, { disableBc: true });
	await first.whenSynced;
	await first.destroy();
	a.destroy();
	const b = createCrdtBackend();
	await new Promise((resolve) => {
		const sync = connectSync(b, { room });
		const off = b.onChange(() => {
			off();
			b.commit([{ op: 'splice', block: 'p', offset: 1, del: 0, ins: 'draft' }]);
			sync.destroy();
			b.destroy();
			resolve();
		});
	});
	const c = createCrdtBackend();
	const last = new providers.IndexeddbPersistence(room, c.ydoc, { disableBc: true });
	try {
		await last.whenSynced;
		expect(c.textOf('p')).toBe('Adraft');
	} finally {
		await last.destroy();
		c.destroy();
	}
});

test('closing inside onChange preserves a post-hydration edit (with or without pending startup snapshot)', async () => {
	for (const waitStartup of [true, false]) {
		const room = uniqueName('onchange-close-' + waitStartup);
		const initial = { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'A' }] }] };
		const seed = createCrdtBackend({ initial });
		const p0 = new providers.IndexeddbPersistence(room, seed.ydoc, { disableBc: true });
		await p0.whenSynced;
		await p0.destroy();
		seed.destroy();

		const b = createCrdtBackend();
		const p = new providers.IndexeddbPersistence(room, b.ydoc, { disableBc: true });
		await p.whenSynced;
		if (waitStartup) await readRows(room);

		let closing: Promise<void> | undefined;
		const off = b.onChange(() => {
			off();
			closing = p.destroy();
		});
		b.commit([{ op: 'splice', block: 'p', offset: 1, del: 0, ins: 'draft' }]);
		await closing;
		b.destroy();

		const c = createCrdtBackend();
		const reopened = new providers.IndexeddbPersistence(room, c.ydoc, { disableBc: true });
		try {
			await reopened.whenSynced;
			expect(c.textOf('p')).toBe('Adraft');
		} finally {
			await reopened.destroy();
			c.destroy();
		}
	}
});

test('backoff retryAt clears when a queued write commits so the repair snapshot persists without destroy', async () => {
	const name = uniqueName('retry-backoff');
	const doc = new Y.Doc();
	const p = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
	await p.whenSynced;
	await readRows(name);

	let n = 0;
	const origAdd = IDBObjectStore.prototype.add;
	const addSpy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (
		this: IDBObjectStore,
		...args: Parameters<IDBObjectStore['add']>
	) {
		const req = origAdd.apply(this, args);
		if (this.name === 'updates' && ++n <= 2) this.transaction.abort();
		return req;
	});
	try {
		doc.get('content').insert(0, 'A');
		await nextTick(20);
		doc.get('content').insert(1, 'B');
		doc.get('content').insert(2, 'C');
		await nextTick(100);
		const probe = new Y.Doc();
		for (const r of await readRows(name)) Y.applyUpdate(probe, new Uint8Array(r));
		const text = probe.get('content').toString();
		probe.destroy();
		expect(text).toBe('ABC');
	} finally {
		addSpy.mockRestore();
		await p.destroy();
		doc.destroy();
	}
});

test('destroying during fetchUpdates without local edits appends no empty row', async () => {
	const name = uniqueName('early-destroy-no-edit');
	const seed = new Y.Doc();
	const p0 = new providers.IndexeddbPersistence(name, seed, { disableBc: true });
	await p0.whenSynced;
	seed.get('content').setAttr('k', 'v');
	await p0.destroy();
	seed.destroy();
	const before = (await readRows(name)).length;

	const doc = new Y.Doc();
	const p = new providers.IndexeddbPersistence(name, doc, { disableBc: true });
	await new Promise<void>((resolve) => {
		doc.on('update', () => {
			void p.destroy().then(resolve);
		});
	});
	doc.destroy();
	expect((await readRows(name)).length).toBe(before);
});

test('one offline room is isolated per account and organisation', async () => {
	const room = uniqueName('shared');
	const open = async (storageNamespace, text) => {
		const backend = createCrdtBackend(
			text ? { initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text }] }] } } : {}
		);
		const handle = await new Promise((resolve) => {
			const handle = connectSync(backend, {
				room,
				storageNamespace,
				onSynced: () => resolve(handle)
			});
		});
		const content = backend.textOf('p');
		await handle.destroy();
		backend.destroy();
		return content;
	};
	const a = 'org:a/user',
		b = 'org:a/user:2';
	await open(a, 'private');
	expect(await open(b)).toBe('');
	await open(b, 'other');
	expect(await open(a)).toBe('private');
	expect(await open(b)).toBe('other');
});

test('a local flush must report quota failure and retry a complete snapshot when space returns', async () => {
	const backend = createCrdtBackend();
	const room = uniqueName('quota-flush');
	const status = [];
	const errors = [];
	const handle = connectSync(backend, {
		room,
		storageNamespace: 'org',
		onState: (s) => status.push(s.persistenceState),
		onStorageError: (e) => errors.push(e)
	});
	await until(() => handle.status.localReady);
	await handle.flushLocal();
	const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
		throw new DOMException('full', 'QuotaExceededError');
	});
	try {
		backend.seed({ children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'recover me' }] }] });
		await expect(handle.flushLocal()).rejects.toMatchObject({ name: 'QuotaExceededError' });
		expect(handle.status.persistenceState).toBe('error');
		expect(errors.length).toBeGreaterThan(0);
	} finally {
		spy.mockRestore();
	}
	await handle.flushLocal();
	expect(status.at(-1)).toBe('ready');
	await handle.destroy();
	backend.destroy();
	const reloaded = createCrdtBackend();
	const verified = connectSync(reloaded, { room, storageNamespace: 'org' });
	await until(() => verified.status.localReady);
	expect(reloaded.textOf('p')).toBe('recover me');
	await verified.destroy();
	reloaded.destroy();
});

test('P0: throwing or reentrant onState/onSaving still commits IndexedDB before flushLocal resolves', async () => {
	const backend = createCrdtBackend({
		initial: { children: [{ id: 'p', type: 'paragraph', runs: [{ text: 'initial' }] }] }
	});
	const room = uniqueName('observer-throw');
	let threw = false;
	let reentered = false;
	const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	const handle = connectSync(backend, {
		room,
		storageNamespace: 'org',
		onState: (s) => {
			if (s.persistenceState === 'saving' && !threw && backend.textOf('p') === 'saved-title') {
				threw = true;
				throw new Error('boom in onState');
			}
			if (s.persistenceState === 'saving' && !reentered && backend.textOf('p') === 'reentrant-1') {
				reentered = true;
				backend.commit([{ op: 'splice', block: 'p', offset: 11, del: 0, ins: '-2' }]);
			}
		}
	});
	try {
		await until(() => handle.status.localReady);
		await handle.flushLocal();

		// 1. Throwing onState on 'saving' must not break the edit or drop persistence.
		expect(() =>
			backend.commit([{ op: 'splice', block: 'p', offset: 0, del: 7, ins: 'saved-title' }])
		).not.toThrow();
		expect(threw).toBe(true);
		await handle.flushLocal();
		expect(handle.status.persistenceState).toBe('ready');

		// Verify from a SECOND live IndexedDB connection BEFORE closing the first.
		const reader = createCrdtBackend();
		const second = connectSync(reader, { room, storageNamespace: 'org' });
		try {
			await until(() => second.status.localReady);
			expect(reader.textOf('p')).toBe('saved-title');
		} finally {
			await second.destroy();
			reader.destroy();
		}

		// 2. Reentrant edit inside onState('saving') must also flush completely.
		backend.commit([{ op: 'splice', block: 'p', offset: 0, del: 11, ins: 'reentrant-1' }]);
		expect(reentered).toBe(true);
		await handle.flushLocal();
	} finally {
		await handle.destroy();
		backend.destroy();
		errSpy.mockRestore();
	}

	// Verify after full close & reopen.
	const cold = createCrdtBackend();
	const reopened = connectSync(cold, { room, storageNamespace: 'org' });
	try {
		await until(() => reopened.status.localReady);
		expect(cold.textOf('p')).toBe('reentrant-1-2');
	} finally {
		await reopened.destroy();
		cold.destroy();
	}
});

test('P0: throwing options.onAccess on write->read still notifies applyRoomAccess subscribers', async () => {
	const backend = createCrdtBackend();
	const sockets = [];
	const createSocket = (url) => {
		const sock = {
			url,
			readyState: 0,
			binaryType: 'arraybuffer',
			send: () => {},
			close: () => {
				sock.readyState = 3;
			},
			addEventListener: () => {},
			removeEventListener: () => {}
		};
		sockets.push(sock);
		return sock;
	};
	const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	const seen = [];
	const handle = connectSync(backend, {
		room: uniqueName('access-throw'),
		url: 'wss://rooms.example.com',
		offline: false,
		createSocket,
		onAccess: (level) => {
			if (level === 'read') throw new Error('boom in onAccess');
		}
	});
	const unsub = handle.onAccess((level) => seen.push(level));
	try {
		await until(() => sockets.length === 1);
		const s = sockets[0];
		s.readyState = 1;
		s.onopen?.();
		const sendAccess = (level) => {
			const e = encoding.createEncoder();
			writeProtocolVersion(e);
			encoding.writeVarUint(e, 2); // messageAuth
			encoding.writeVarUint(e, 2); // messageAccess
			encoding.writeVarString(e, level);
			s.onmessage?.({ data: encoding.toUint8Array(e).buffer });
		};
		sendAccess('write');
		expect(seen).toEqual(['write']);
		expect(() => sendAccess('read')).not.toThrow();
		expect(handle.access).toBe('read');
		expect(seen).toEqual(['write', 'read']);
	} finally {
		unsub();
		await handle.destroy();
		backend.destroy();
		errSpy.mockRestore();
	}
});

test('P1 transport: pause cancels in-flight token getter, reconnect resumes from paused or rejected getter', async () => {
	const mkSock = (urls) => (url) => {
		urls.push(url);
		return {
			url,
			readyState: 0,
			binaryType: 'arraybuffer',
			send: () => {},
			close: () => {},
			addEventListener: () => {},
			removeEventListener: () => {}
		};
	};

	// (a) In-flight async token getter + pause() opens zero sockets when getter resolves
	{
		const backend = createCrdtBackend();
		const urls = [];
		let resolveToken;
		const handle = connectSync(backend, {
			room: uniqueName('tr-pause'),
			url: 'wss://rooms.example.com',
			offline: false,
			createSocket: mkSock(urls),
			token: () => new Promise((r) => (resolveToken = r))
		});
		try {
			await nextTick(5);
			handle.pause();
			resolveToken('late-token');
			await nextTick(20);
			expect(urls).toHaveLength(0);
		} finally {
			await handle.destroy();
			backend.destroy();
		}
	}

	// (b) paused: true then reconnect() dials with configured token
	{
		const backend = createCrdtBackend();
		const urls = [];
		const handle = connectSync(backend, {
			room: uniqueName('tr-paused-resume'),
			url: 'wss://rooms.example.com',
			offline: false,
			paused: true,
			token: 'tok-1',
			createSocket: mkSock(urls)
		});
		try {
			await nextTick(15);
			expect(urls).toHaveLength(0);
			handle.reconnect();
			await until(() => urls.length === 1);
			expect(urls[0]).toContain('token=tok-1');
		} finally {
			await handle.destroy();
			backend.destroy();
		}
	}

	// (c) Rejected token getter once, then reconnect() retries getter and dials
	{
		const backend = createCrdtBackend();
		const urls = [];
		let calls = 0;
		const handle = connectSync(backend, {
			room: uniqueName('tr-retry-getter'),
			url: 'wss://rooms.example.com',
			offline: false,
			createSocket: mkSock(urls),
			token: async () => {
				calls++;
				if (calls === 1) throw new Error('temp failure');
				return 'tok-2';
			}
		});
		try {
			await until(() => calls === 1 && handle.status.connectionState === 'disconnected');
			expect(urls).toHaveLength(0);
			handle.reconnect();
			await until(() => urls.length === 1);
			expect(calls).toBe(2);
			expect(urls[0]).toContain('token=tok-2');
		} finally {
			await handle.destroy();
			backend.destroy();
		}
	}

	// (d) Direct setToken(asyncGetter) during a 4413 refusal keeps connectionState 'refused' until reconnect()
	{
		const backend = createCrdtBackend();
		const urls: string[] = [];
		const sockets: Array<{
			url: string;
			readyState: number;
			binaryType: string;
			send: () => void;
			close: () => void;
			onopen?: () => void;
			onclose?: (ev: { code: number; reason: string }) => void;
		}> = [];
		let getterCalls = 0;
		const handle = connectSync(backend, {
			room: uniqueName('tr-settoken-refused'),
			url: 'wss://rooms.example.com',
			offline: false,
			token: 'tok-init',
			createSocket: (url) => {
				urls.push(url);
				const s = {
					url,
					readyState: 0,
					binaryType: 'arraybuffer',
					send: () => {},
					close: () => {},
					addEventListener: () => {},
					removeEventListener: () => {}
				};
				sockets.push(s);
				queueMicrotask(() => {
					s.readyState = 1;
					(s as { onopen?: () => void }).onopen?.();
				});
				return s as unknown as WebSocket;
			}
		});
		try {
			await until(() => sockets.length === 1 && handle.status.connectionState === 'connected');
			sockets[0]!.readyState = 3;
			sockets[0]!.onclose?.({ code: 4413, reason: 'quota' });
			await until(() => handle.status.connectionState === 'refused');
			handle.setToken(async () => {
				getterCalls++;
				return 'tok-after-refusal';
			});
			await nextTick(15);
			expect(handle.status.connectionState).toBe('refused');
			expect(getterCalls).toBe(0);
			expect(urls).toHaveLength(1);
			handle.reconnect();
			await until(() => urls.length === 2);
			expect(getterCalls).toBe(1);
			expect(urls[1]).toContain('token=tok-after-refusal');
		} finally {
			await handle.destroy();
			backend.destroy();
		}
	}

	// (e) In-flight async token getter + refusal (4403/4413) + setToken(undefined) + reconnect() never deadlocks
	for (const code of [4403, 4413] as const) {
		const backend = createCrdtBackend();
		const urls: string[] = [];
		const sockets: Array<{
			readyState: number;
			onopen?: () => void;
			onclose?: (ev: { code: number; reason: string }) => void;
		}> = [];
		let resolveGetter: ((v?: string) => void) | undefined;
		let rejectGetter: ((err: Error) => void) | undefined;
		const handle = connectSync(backend, {
			room: uniqueName(`tr-inflight-refused-${code}`),
			url: 'wss://rooms.example.com',
			offline: false,
			token: 'tok-initial',
			createSocket: (url) => {
				urls.push(url);
				const s = {
					url,
					readyState: 0,
					binaryType: 'arraybuffer',
					send: () => {},
					close: () => {},
					addEventListener: () => {},
					removeEventListener: () => {}
				};
				sockets.push(s);
				queueMicrotask(() => {
					s.readyState = 1;
					(s as { onopen?: () => void }).onopen?.();
				});
				return s as unknown as WebSocket;
			}
		});
		try {
			await until(() => sockets.length === 1 && handle.status.connectionState === 'connected');
			// Start deferred token getter (resolving = true)
			handle.setToken(
				() =>
					new Promise<string | undefined>((res, rej) => {
						resolveGetter = res;
						rejectGetter = rej;
					})
			);
			await nextTick(5);
			// Socket closes with refusal while getter is in flight
			sockets[0]!.readyState = 3;
			sockets[0]!.onclose?.({ code, reason: 'refused' });
			await until(() => handle.status.connectionState === 'refused');

			// On 4403 clear token to undefined; on 4413 reject stale getter first then clear token
			if (code === 4413) {
				rejectGetter!(new Error('stale getter failed'));
				await nextTick(5);
				expect(handle.status.connectionState).toBe('refused');
				handle.setToken(undefined);
			} else {
				handle.setToken(undefined);
				resolveGetter!('stale-token');
				await nextTick(5);
			}
			expect(handle.status.connectionState).toBe('refused');
			expect(urls).toHaveLength(1);

			// reconnect() must open a second socket with no stale token param
			handle.reconnect();
			await until(() => urls.length === 2);
			expect(urls[1]).not.toContain('token=');
		} finally {
			await handle.destroy();
			backend.destroy();
		}
	}
});

test('P0: synchronous QuotaExceededError with reentrant write + aborted tx never falsely resolves flushLocal', async () => {
	const room = uniqueName('p0-reentrant-quota');
	const backend = createCrdtBackend();
	const originalAdd = IDBObjectStore.prototype.add;
	let addCalls = 0;
	let nestedFlush: Promise<void> | undefined;
	let triggered = false;

	const handle = connectSync(backend, {
		room,
		storageNamespace: 'ns-p0',
		disableBc: true,
		onState: (st) => {
			if (st.persistenceState === 'error' && !triggered) {
				triggered = true;
				// Reentrant write + flushLocal inside synchronous failure notification
				backend.commit([{ op: 'splice', block: 'p1', offset: 0, del: 0, ins: 'REENTRANT-' }]);
				nestedFlush = handle.flushLocal();
			}
		}
	});
	try {
		await until(() => handle.status.localReady);
		IDBObjectStore.prototype.add = function (...args: Parameters<typeof originalAdd>) {
			addCalls++;
			if (addCalls === 1) {
				throw new DOMException('Quota exceeded', 'QuotaExceededError');
			}
			const req = originalAdd.apply(this, args);
			if (addCalls === 2) {
				const tx = this.transaction;
				queueMicrotask(() => {
					try {
						tx.abort();
					} catch {
						// already finished
					}
				});
			}
			return req;
		};

		backend.seed({
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'FIRST' }] }]
		});

		expect(nestedFlush).toBeDefined();
		await expect(nestedFlush!).rejects.toThrow();

		// Restore normal storage and verify a follow-up flushLocal actually persists REENTRANT
		IDBObjectStore.prototype.add = originalAdd;
		await handle.flushLocal();

		const reader = createCrdtBackend();
		const readerHandle = connectSync(reader, {
			room,
			storageNamespace: 'ns-p0',
			disableBc: true
		});
		try {
			await until(() => readerHandle.status.localReady);
			const text = reader
				.order()
				.map((id) => reader.textOf(id))
				.join('');
			expect(text).toContain('REENTRANT');
		} finally {
			await readerHandle.destroy();
			reader.destroy();
		}
	} finally {
		IDBObjectStore.prototype.add = originalAdd;
		await handle.destroy();
		backend.destroy();
	}
});
