import { expect, test } from 'vitest';
import fc from 'fast-check';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { caret } from '../../lib/core/selection.js';
import type { ContentRun, Editor, JsonDoc, Tx } from '../../lib/core/types.js';
import type { DocAnchor } from '../../lib/crdt/doc/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import { toRuns } from '../../lib/crdt/v9/json.js';
import { Steps } from '../oracles/steps.js';

// Atomic runs, independent of how each engine joins adjacent pieces.
const units = (runs: readonly ContentRun[] = []) =>
	runs.flatMap((r) =>
		'atom' in r
			? ['@' + r.type + '/' + r.id]
			: [...r.text].map((c) => (r.marks?.bold ? '*' : '') + c)
	);
const mention = { type: 'mention', id: 'm', data: { label: 'Lou' } };
const p = (id: string, runs: ContentRun[] = []) => ({ id, type: 'paragraph', runs });

const mutations: Record<string, { issue: string; inject: (tx: Tx) => void }> = {
	'delete-character': { issue: 'text', inject: (tx) => tx.splice('p', 0, 1) },
	'duplicate-mention': {
		issue: 'atom',
		inject: (tx) => tx.splice('p', 4, 0, { ...mention, id: 'copy' })
	},
	'move-mark': {
		issue: 'mark',
		inject: (tx) => {
			tx.format('p', 0, 1, { bold: null });
			tx.format('p', 1, 2, { bold: true });
		}
	},
	'erase-remote': { issue: 'remote', inject: (tx) => tx.splice('q', 0, 1) },
	'revive-block': { issue: 'order', inject: (tx) => tx.insert(null, 1, [p('deleted')]) },
	'utf16-drift': { issue: 'caret', inject: (tx) => tx.select(caret('p', 2)) }
};
function diagnose(ed: Editor) {
	const d = ed.doc;
	if (d.children(null).join() !== 'p,q') return 'order';
	if (d.textOf('q') !== 'א') return 'remote';
	const observed = units(d.block('p')?.runs);
	if (observed.filter((x) => x.startsWith('@')).join() !== '@mention/m') return 'atom';
	if (d.textOf('p') !== 'a📌\ufffc') return 'text';
	if (observed.join() !== '*a,📌,@mention/m') return 'mark';
	if (
		ed.selection?.kind !== 'range' ||
		ed.selection.anchor.block !== 'p' ||
		ed.selection.anchor.offset !== 3 ||
		ed.selection.focus.block !== 'p' ||
		ed.selection.focus.offset !== 3
	)
		return 'caret';
	return null;
}
for (const [kind, make] of [
	['local', createLocalBackend],
	['crdt', createCrdtBackend]
] as const) {
	test.each(Object.entries(mutations))(kind + ' detects %s', (_name, { inject, issue }) => {
		const backend = make({
			initial: {
				children: [
					p('p', [
						{ text: 'a', marks: { bold: true } },
						{ text: '📌' },
						{ atom: true, ...mention }
					]),
					p('deleted'),
					p('q')
				]
			}
		});
		const editor = createEditor({ backend });
		try {
			editor.transact((tx) => tx.remove(['deleted']));
			editor.transact((tx) => tx.splice('q', 0, 0, 'א'), 'remote');
			editor.setSelection(caret('p', 3));
			expect(diagnose(editor)).toBeNull();
			editor.transact(inject);
			expect(diagnose(editor)).toBe(issue);
		} finally {
			editor.destroy();
			backend.destroy();
		}
	});
}

// Each append has one writer, a unique code point or mention ID, a
// destination and an explicit style. Independent histories describe
// which writes survive. Concurrent appends need not have a total order
// in the model, but every replica must agree on one.
type Write = { block: string; unit: string };
const action = fc.record({
	writer: fc.nat(14),
	op: fc.constantFrom('append', 'atom', 'bold', 'shared', 'undo', 'redo', 'shared', 'append'),
	packet: fc.nat(65535),
	duplicate: fc.boolean()
});
type Action = typeof action extends fc.Arbitrary<infer A> ? A : never;
function checkWrites(doc: JsonDoc, logs: Steps<Write>[]) {
	const entries = logs.flatMap((log) => log.active);
	expect(doc.children.map((c) => c.id)).toEqual([...logs.map((_, i) => 'p' + i), 'all']);
	for (const [i, block] of doc.children.entries()) {
		const expected = entries.filter((w) => w.block === block.id).map((w) => w.unit);
		const actual = units(block.runs);
		if (i === logs.length) {
			// Each writer's shared subsequence is ordered even after undo/redo.
			for (const log of logs) {
				const wanted = log.active.filter((w) => w.block === 'all').map((w) => w.unit);
				const own = new Set(wanted);
				expect(actual.filter((x) => own.has(x))).toEqual(wanted);
			}
			actual.sort();
			expected.sort();
		}
		expect(actual, block.id).toEqual(expected);
	}
}
function exercise(n: number, actions: Action[], substituteWriter?: number) {
	const initial = { children: [...Array.from({ length: n }, (_, i) => p('p' + i)), p('all')] };
	const peers = Array.from({ length: n }, (_, i) => {
		const b = createCrdtBackend({ initial });
		b.ydoc.clientID = 2 ** 28 + i;
		return b;
	});
	const logs = peers.map(() => new Steps<Write>(200));
	const queue: { from: number; to: number; bytes: Uint8Array }[] = [];
	const deliver = (index: number, duplicate: boolean) => {
		const { to, bytes } = queue.splice(index, 1)[0]!;
		peers[to]!.applyUpdate(bytes, 'remote');
		if (duplicate) peers[to]!.applyUpdate(bytes, 'remote');
	};
	const verify = (authors = false) => {
		const expected = peers[0]!.toJSON();
		checkWrites(expected, logs);
		if (authors) {
			const who = new Map(
				logs.flatMap((log, i) => log.active.map((w) => [w.unit, 2 ** 28 + i] as const))
			);
			for (const block of expected.children) {
				const observed = units(block.runs);
				// All generated units occupy one UTF-16 position, including mentions.
				const clients = observed.map(
					(_, i) => (peers[0]!.anchorAt({ block: block.id!, offset: i + 1 }) as DocAnchor)?.a.i?.c
				);
				expect(clients, 'unexpected writer for ' + block.id).toEqual(
					observed.map((token) => who.get(token))
				);
			}
		}
		for (const peer of peers.slice(1)) expect(peer.toJSON()).toEqual(expected);
		const room = loadDocument(peers[0]!.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		try {
			room.sync();
			const read = toRuns(room.facade.toJSON());
			checkWrites(read, logs);
			expect(read.children.map((b) => units(b.runs))).toEqual(
				expected.children.map((b) => units(b.runs))
			);
		} finally {
			room.destroy();
		}
	};
	try {
		peers.forEach((b, from) =>
			b.ydoc.on('update', (bytes: Uint8Array, origin: unknown) => {
				if (origin === 'remote') return;
				for (let to = 0; to < n; to++)
					if (to !== from) queue.push({ from, to, bytes: bytes.slice() });
			})
		);
		// Four network partitions. A different writer is isolated in each.
		let stale = peers[0]!.encodeState();
		const round = Math.ceil(actions.length / 4);
		for (const [i, a] of actions.entries()) {
			const writer = a.writer % n,
				peer = peers[substituteWriter ?? writer]!,
				history = logs[writer]!;
			const isolated = Math.floor(i / round) % n;
			const j = queue.length ? a.packet % queue.length : 0;
			const pending = queue[j];
			if (pending && pending.from !== isolated && pending.to !== isolated) deliver(j, a.duplicate);
			if (a.op === 'undo' || a.op === 'redo') {
				expect(!!peer[a.op]()).toBe(history[a.op]());
			} else {
				const block = a.op === 'shared' ? 'all' : 'p' + writer;
				const ch = String.fromCodePoint(0xe000 + i);
				const id = 'm' + i;
				const atom = a.op === 'atom',
					bold = a.op === 'bold';
				peer.stopCapturing();
				expect(
					peer.commit([
						{
							op: 'splice',
							block,
							offset: peer.lengthOf(block),
							del: 0,
							ins: atom ? { type: 'mention', id } : ch,
							marks: bold ? { bold: true } : {}
						}
					])
				).toBeTruthy();
				history.push({ block, unit: atom ? '@mention/' + id : (bold ? '*' : '') + ch });
			}
			if ((i + 1) % round === 0 || i === actions.length - 1) {
				// Drain actual deltas before checking. A snapshot rescue could
				// otherwise conceal a packet dropped by the incremental path.
				while (queue.length) deliver(a.packet % queue.length, a.duplicate);
				verify(true);
				for (const b of peers) b.applyUpdate(stale, 'remote');
				stale = peers.at(-1)!.encodeState();
				verify();
			}
		}
	} finally {
		for (const b of peers) b.destroy();
	}
}
// Send the same edit from the wrong writer before transport. Text, marks,
// position and mention identity alone cannot distinguish these histories.
test.each(['shared', 'append', 'bold', 'atom'] as const)(
	'detects a substituted %s writer',
	(op) => {
		const command = { op, writer: 0, packet: 1, duplicate: true };
		exercise(3, [command]);
		expect(() => exercise(3, [command], 1)).toThrow('unexpected writer for');
	}
);

const seeds = [3404, 4635, -1810744148, 1308194398, 586429941, 13];
const start = Number(import.meta.env.EDYTOR_ORACLE_SEED ?? 0);
const cases = Number(import.meta.env.EDYTOR_ORACLE_CASES ?? seeds.length);
const length = Number(import.meta.env.EDYTOR_ORACLE_STEPS ?? 40);
test('partitioned appends, marks, atoms and per-writer history', () => {
	expect(
		Number.isSafeInteger(cases) &&
			cases > 0 &&
			Number.isSafeInteger(start) &&
			Number.isSafeInteger(length) &&
			length > 0 &&
			length <= 6400
	).toBe(true);
	for (let i = 0; i < cases; i++) {
		const seed =
			import.meta.env.EDYTOR_ORACLE_SEED === undefined && i < seeds.length ? seeds[i]! : start + i;
		const peers = 3 + (Math.abs(seed) % 3);
		// Keep the full random history, then let fast-check delete commands
		// and shrink their fields. A seed alone reproduces the initial history.
		const plan = fc.array(action, { minLength: 1, maxLength: length });
		const [full] = fc.sample(fc.array(action, { minLength: length, maxLength: length }), {
			seed,
			numRuns: 1
		});
		fc.assert(
			fc.property(plan, (ops) => exercise(peers, ops)),
			{ seed, numRuns: 1, examples: [[full!]], path: import.meta.env.EDYTOR_ORACLE_PATH }
		);
	}
});
