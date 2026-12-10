/**
 * This oracle owns Edytor v9's atomic transaction normalization contract across
 * `buildEditor`, `createLocalBackend`, `createCrdtBackend`, and `columnsPlugin`.
 * It owns `src/lib/core/editor.ts#buildEditor`,
 * `src/lib/core/local.ts#createLocalBackend`,
 * `src/lib/crdt/v9/backend.ts#createCrdtBackend`, and
 * `src/lib/plugins/columns.ts#columnsPlugin`.
 *
 * ```ts
 * // Deleting the last block in a column inside a 2-column layout
 * deleteBlocks(ed, [lastBlockInCol1])
 * // → dissolves the columns layout in the SAME commit and SAME undo step
 * ed.undo() // → restores the entire columns layout and deleted block atomically
 * // Plain typing with a no-op normalizer registered
 * // → 0 local order-cache rebuilds, 0 mid-transaction parentOf reads
 * // Remote updates, undo/redo, seed, and suggestion
 * // → 0 calls to normalize()
 * ```
 *
 * The classic trap in post-commit normalization is running repairs in a second
 * `editor.transact` inside `onChange`: that creates two change reports, two
 * undo entries, and an O(N) document scan on every delete. Worse, deriving
 * `touched` only after `applyBatch` misses emptied parents because
 * `parentOf(removed)` is already `null` after removal.
 *
 * Laws:
 * - For every structural edit touching a `columns` layout (removing the last
 *   child of a column, moving it out, merging it away, or deleting a column),
 *   `columnsPlugin.normalize` repairs the layout inside the same commit and
 *   undo step, `undo()` restores the exact pre-edit document on both local and
 *   CRDT backends, and normalizing a second time is a no-op (idempotent).
 * - For every hostile or edge normalizer (ping-pong loop, throwing normalizer,
 *   re-entrant `editor.transact`), the commit loop caps at 8 passes without
 *   losing the user's edit, isolates exceptions cleanly, rejects re-entrancy,
 *   reflects mid-transaction writes on CRDT, skips `remote`/`undo`/`redo`/
 *   `seed`/`suggestion`, and performs zero local order-cache rebuilds or
 *   mid-transaction parent reads on plain typing.
 * - For multi-layout single-tx empties (sibling layouts and nested layouts) and
 *   concurrent CRDT edits (including bare non-column children inside `columns`),
 *   order and collaborator text are preserved with zero errors or loops.
 *
 * Limits: Concurrent deletion of the last blocks of the same column by two
 * separate peers is not re-normalized on `remote` updates (by design:
 * `normalize` never runs on remote updates).
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { deleteBlocks, moveBlocks } from '../../lib/commands/blocks.js';
import { deleteBackward, insertText } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { caret } from '../../lib/core/selection.js';
import type { BlockId, Editor, JsonDoc, Plugin } from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';

type ColAction =
	| 'remove-last-in-col1'
	| 'move-last-out-of-col1'
	| 'merge-col2-into-col1'
	| 'remove-col2-of-3'
	| 'type-in-top-para';

type ColNormHistory = {
	readonly colCount: 2 | 3;
	readonly action: ColAction;
};

const makeColDoc = (colCount: 2 | 3): JsonDoc => ({
	children: [
		{ id: 'top', type: 'paragraph', runs: [{ text: 'intro' }] },
		{
			id: 'cols',
			type: 'columns',
			data: { count: colCount },
			children: Array.from({ length: colCount }, (_, i) => ({
				id: `c${i + 1}`,
				type: 'column',
				children: [{ id: `p${i + 1}`, type: 'paragraph', runs: [{ text: `col${i + 1}` }] }]
			}))
		}
	]
});

const runColScenario = (ed: Editor, h: ColNormHistory) => {
	let changeCount = 0;
	const off = ed.onChange(() => {
		changeCount++;
	});
	const before = ed.doc.toJSON();
	if (h.action === 'remove-last-in-col1') {
		ed.setSelection(caret('p1', 0));
		deleteBlocks(ed, ['p1']);
	} else if (h.action === 'move-last-out-of-col1') {
		ed.setSelection(caret('p1', 0));
		moveBlocks(ed, ['p1'], null, 0);
	} else if (h.action === 'merge-col2-into-col1') {
		ed.setSelection(caret('p2', 0));
		deleteBackward(ed);
	} else if (h.action === 'remove-col2-of-3') {
		ed.setSelection(caret('p1', 0));
		ed.transact((tx) => {
			tx.remove(['c2'], false);
		});
	} else {
		ed.setSelection(caret('top', 2));
		insertText(ed, '!');
	}
	const actionCommits = changeCount;
	const after = ed.doc.toJSON();
	const selAfter = ed.selection;
	const selLive =
		!selAfter ||
		(selAfter.kind === 'range'
			? !!ed.doc.block(selAfter.anchor.block) && !!ed.doc.block(selAfter.focus.block)
			: selAfter.ids.every((id) => !!ed.doc.block(id)));

	// Check columns invariants: every surviving `columns` has >= 2 non-empty cols & matching count
	let layoutValid = true;
	for (const id of ed.doc.order()) {
		const b = ed.doc.block(id);
		if (b?.type === 'columns') {
			const kids = ed.doc.children(id);
			if (
				kids.length < 2 ||
				b.data.count !== kids.length ||
				kids.some((c) => ed.doc.children(c).length === 0)
			)
				layoutValid = false;
		}
	}

	// Idempotence: touching the surviving columns layout itself (if any) must be a no-op
	const targetId = ed.doc.block('cols') ? 'cols' : ed.doc.order()[0];
	if (targetId) {
		ed.transact((tx) => {
			tx.patch(targetId, { data: { _idem: true } });
		}, 'media-upload');
		ed.transact((tx) => {
			tx.patch(targetId, { data: { _idem: undefined } });
		}, 'media-upload');
	}
	const afterIdem = ed.doc.toJSON();

	const undone = ed.undo();
	const afterUndo = ed.doc.toJSON();
	const redone = ed.redo();
	const afterRedo = ed.doc.toJSON();
	off();

	return {
		singleCommit: actionCommits === 1,
		layoutValid,
		selLive,
		idempotent: JSON.stringify(afterIdem) === JSON.stringify(after),
		undoRestored: undone && JSON.stringify(afterUndo) === JSON.stringify(before),
		redoRestored: redone && JSON.stringify(afterRedo) === JSON.stringify(after),
		after,
		afterUndo,
		afterRedo
	};
};

oracleProperty({
	id: 'normalize-atomic-idempotence-and-dual-parity',
	owns: [
		'src/lib/core/editor.ts#buildEditor',
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend',
		'src/lib/plugins/columns.ts#columnsPlugin'
	],
	law: {
		statement:
			'For every structural edit touching a columns layout, columnsPlugin.normalize repairs it in 1 commit and 1 undo step, preserves live selection, is idempotent, restores exact JSON on undo, and produces identical results on createLocalBackend and createCrdtBackend.',
		authority: 'Phase 2 atomic normalization contract in v9.1-implementation-plan.md',
		limits: 'Covers 2-column and 3-column layouts across remove, move, merge, and typing.'
	},
	histories: {
		arbitrary: fc.record({
			colCount: fc.constantFrom(2 as const, 3 as const),
			action: fc.constantFrom(
				'remove-last-in-col1' as const,
				'move-last-out-of-col1' as const,
				'merge-col2-into-col1' as const,
				'remove-col2-of-3' as const,
				'type-in-top-para' as const
			)
		}),
		runs: 40,
		fixedSeeds: [2201],
		bases: 2,
		states: ['dissolve-to-root', 'shrink-3-to-2', 'move-dissolve', 'merge-dissolve'],
		constructed: [
			{
				name: 'remove-dissolves-2-cols',
				enters: ['dissolve-to-root'],
				build: (): ColNormHistory => ({ colCount: 2, action: 'remove-last-in-col1' })
			},
			{
				name: 'remove-shrinks-3-cols-to-2',
				enters: ['shrink-3-to-2'],
				build: (): ColNormHistory => ({ colCount: 3, action: 'remove-last-in-col1' })
			},
			{
				name: 'move-out-dissolves-2-cols',
				enters: ['move-dissolve'],
				build: (): ColNormHistory => ({ colCount: 2, action: 'move-last-out-of-col1' })
			},
			{
				name: 'merge-dissolves-2-cols',
				enters: ['merge-dissolve'],
				build: (): ColNormHistory => ({ colCount: 2, action: 'merge-col2-into-col1' })
			}
		]
	},
	model: () => ({
		localSingleCommit: true,
		crdtSingleCommit: true,
		localValid: true,
		crdtValid: true,
		localSelLive: true,
		crdtSelLive: true,
		localIdem: true,
		crdtIdem: true,
		localUndo: true,
		crdtUndo: true,
		localRedo: true,
		crdtRedo: true,
		parityAfter: true,
		parityUndo: true,
		parityRedo: true
	}),
	reached: (h) => {
		const s = new Set<string>();
		if (h.colCount === 2 && h.action === 'remove-last-in-col1') s.add('dissolve-to-root');
		if (h.colCount === 3 && (h.action === 'remove-last-in-col1' || h.action === 'remove-col2-of-3'))
			s.add('shrink-3-to-2');
		if (h.colCount === 2 && h.action === 'move-last-out-of-col1') s.add('move-dissolve');
		if (h.colCount === 2 && h.action === 'merge-col2-into-col1') s.add('merge-dissolve');
		return s;
	},
	driver: (h, observe) => {
		const initial = makeColDoc(h.colCount);
		const localEd = createEditor({
			backend: createLocalBackend({ initial }),
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		const crdtEd = createEditor({
			backend: createCrdtBackend({ initial }),
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		const l = runColScenario(localEd, h);
		const c = runColScenario(crdtEd, h);
		observe('col-norm', {
			localSingleCommit: l.singleCommit,
			crdtSingleCommit: c.singleCommit,
			localValid: l.layoutValid,
			crdtValid: c.layoutValid,
			localSelLive: l.selLive,
			crdtSelLive: c.selLive,
			localIdem: l.idempotent,
			crdtIdem: c.idempotent,
			localUndo: l.undoRestored,
			crdtUndo: c.undoRestored,
			localRedo: l.redoRestored,
			crdtRedo: c.redoRestored,
			parityAfter: JSON.stringify(l.after) === JSON.stringify(c.after),
			parityUndo: JSON.stringify(l.afterUndo) === JSON.stringify(c.afterUndo),
			parityRedo: JSON.stringify(l.afterRedo) === JSON.stringify(c.afterRedo)
		});
		localEd.destroy();
		crdtEd.destroy();
	},
	check: (_h, trace, expected) =>
		differs(
			'col-norm',
			'normalize-atomic-idempotence-and-dual-parity',
			trace[0]!.value,
			expected,
			'columns normalize atomicity or dual-backend parity failed'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-two-commit-normalize',
			law: 'normalize-atomic-idempotence-and-dual-parity',
			history: { constructed: 'remove-dissolves-2-cols' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), localSingleCommit: false }
				}))
		}
	]
});

type GuardKind =
	| 'ping-pong-cap'
	| 'throw-isolation'
	| 'reentrancy-guard'
	| 'mid-tx-crdt-reads'
	| 'typing-zero-overhead'
	| 'skip-remote-history-suggest';

type GuardHistory = {
	readonly kind: GuardKind;
	readonly text: string;
};

oracleProperty({
	id: 'normalize-guards-and-counters',
	owns: [
		'src/lib/core/editor.ts#buildEditor',
		'src/lib/core/local.ts#createLocalBackend',
		'src/lib/crdt/v9/backend.ts#createCrdtBackend'
	],
	law: {
		statement:
			'Normalize caps ping-pong loops at 8 passes without losing user edits, isolates thrown errors, rejects re-entrant editor.transact calls, reflects mid-transaction CRDT writes, never rebuilds local orderCache or calls mid-tx parentOf on plain typing, and never runs on remote, undo/redo, seed, or suggestion.',
		authority: 'Phase 2.2-2.3 normalization invariants in v9.1-implementation-plan.md',
		limits: 'Suppresses expected console.warn/error inside hostile normalizer scenarios.'
	},
	histories: {
		arbitrary: fc.record({
			kind: fc.constantFrom(
				'ping-pong-cap' as const,
				'throw-isolation' as const,
				'reentrancy-guard' as const,
				'mid-tx-crdt-reads' as const,
				'typing-zero-overhead' as const,
				'skip-remote-history-suggest' as const
			),
			text: fc.constantFrom('a', 'hi', 'xyz')
		}),
		runs: 30,
		fixedSeeds: [2202],
		bases: 2,
		states: [
			'ping-pong-cap',
			'throw-isolation',
			'reentrancy-guard',
			'mid-tx-crdt-reads',
			'typing-zero-overhead',
			'skip-remote-history-suggest'
		],
		constructed: [
			{
				name: 'ping-pong-capped-at-8',
				enters: ['ping-pong-cap'],
				build: (): GuardHistory => ({ kind: 'ping-pong-cap', text: 'hi' })
			},
			{
				name: 'throwing-normalizer-isolated',
				enters: ['throw-isolation'],
				build: (): GuardHistory => ({ kind: 'throw-isolation', text: 'a' })
			},
			{
				name: 'reentrant-transact-refused',
				enters: ['reentrancy-guard'],
				build: (): GuardHistory => ({ kind: 'reentrancy-guard', text: 'a' })
			},
			{
				name: 'crdt-mid-tx-reads-accurate',
				enters: ['mid-tx-crdt-reads'],
				build: (): GuardHistory => ({ kind: 'mid-tx-crdt-reads', text: 'xyz' })
			},
			{
				name: 'plain-typing-zero-extra-work',
				enters: ['typing-zero-overhead'],
				build: (): GuardHistory => ({ kind: 'typing-zero-overhead', text: 'a' })
			},
			{
				name: 'remote-undo-seed-suggest-skipped',
				enters: ['skip-remote-history-suggest'],
				build: (): GuardHistory => ({ kind: 'skip-remote-history-suggest', text: 'hi' })
			}
		]
	},
	model: () => ({ ok: true }),
	reached: (h) => new Set([h.kind]),
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'base' }] }]
		};
		const origWarn = console.warn;
		const origErr = console.error;
		console.warn = () => {};
		console.error = () => {};
		let ok: boolean;
		try {
			if (h.kind === 'ping-pong-cap') {
				let passes = 0;
				const pingPong: Plugin = () => ({
					normalize(tx) {
						passes++;
						const cur = tx.doc.block('p1')?.data.flip;
						tx.patch('p1', { data: { flip: !cur } });
					}
				});
				const lEd = createEditor({ backend: createLocalBackend({ initial }), plugins: [pingPong] });
				lEd.setSelection(caret('p1', 4));
				insertText(lEd, h.text);
				const localPasses = passes;
				const localTextOk = lEd.doc.textOf('p1') === 'base' + h.text;
				passes = 0;
				const cEd = createEditor({ backend: createCrdtBackend({ initial }), plugins: [pingPong] });
				cEd.setSelection(caret('p1', 4));
				insertText(cEd, h.text);
				ok =
					localPasses === 8 &&
					passes === 8 &&
					localTextOk &&
					cEd.doc.textOf('p1') === 'base' + h.text;
				lEd.destroy();
				cEd.destroy();
			} else if (h.kind === 'throw-isolation') {
				const bad: Plugin = () => ({
					normalize(tx) {
						tx.patch('p1', { data: { poisoned: true } });
						throw new Error('boom');
					}
				});
				const good: Plugin = () => ({
					normalize(tx) {
						if (!tx.doc.block('p1')?.data.ok) tx.patch('p1', { data: { ok: true } });
					}
				});
				const ed = createEditor({
					backend: createLocalBackend({ initial }),
					plugins: [bad, good]
				});
				ed.setSelection(caret('p1', 4));
				insertText(ed, h.text);
				ok =
					ed.doc.textOf('p1') === 'base' + h.text &&
					ed.doc.block('p1')?.data.poisoned === undefined &&
					ed.doc.block('p1')?.data.ok === true;
				ed.destroy();
			} else if (h.kind === 'reentrancy-guard') {
				let threw = false;
				const reentrant: Plugin = (ed) => ({
					normalize() {
						try {
							ed.transact((tx) => tx.patch('p1', { data: { bad: 1 } }));
						} catch {
							threw = true;
						}
					}
				});
				const ed = createEditor({
					backend: createLocalBackend({ initial }),
					plugins: [reentrant]
				});
				ed.setSelection(caret('p1', 4));
				insertText(ed, h.text);
				ok = threw && ed.doc.textOf('p1') === 'base' + h.text;
				ed.destroy();
			} else if (h.kind === 'mid-tx-crdt-reads') {
				let sawBlock = false;
				let sawParent = false;
				let sawChild = false;
				let sawOrder = false;
				const inspector: Plugin = () => ({
					normalize(tx, touched) {
						if (touched.has('child1')) {
							sawBlock = tx.doc.block('child1')?.type === 'paragraph';
							sawParent = tx.doc.parentOf('child1') === 'p1';
							sawChild = tx.doc.children('p1').includes('child1');
							sawOrder = tx.doc.order().includes('child1');
						}
					}
				});
				const ed = createEditor({
					backend: createCrdtBackend({ initial }),
					plugins: [inspector]
				});
				ed.transact((tx) => {
					tx.insert('p1', 0, [{ id: 'child1', type: 'paragraph', runs: [{ text: h.text }] }]);
				});
				ok = sawBlock && sawParent && sawChild && sawOrder;
				ed.destroy();
			} else if (h.kind === 'typing-zero-overhead') {
				const noop: Plugin = () => ({ normalize() {} });
				const lb = createLocalBackend({ initial });
				const origLocalParent = lb.parentOf.bind(lb);
				let inCommit = false;
				let localMidTxParents = 0;
				const origLocalCommit = lb.commit.bind(lb);
				lb.parentOf = (id: BlockId) => {
					if (inCommit) localMidTxParents++;
					return origLocalParent(id);
				};
				lb.commit = (ops, origin, next) => {
					inCommit = true;
					try {
						return origLocalCommit(ops, origin, next);
					} finally {
						inCommit = false;
					}
				};
				const lEd = createEditor({ backend: lb, plugins: [noop] });
				lEd.setSelection(caret('p1', 4));
				const orderBefore = lb.order();
				insertText(lEd, h.text);
				const orderAfter = lb.order();

				const cb = createCrdtBackend({ initial });
				const origCrdtParent = cb.parentOf.bind(cb);
				let crdtInCommit = false;
				let crdtMidTxParents = 0;
				const origCrdtCommit = cb.commit.bind(cb);
				cb.parentOf = (id: BlockId) => {
					if (crdtInCommit) crdtMidTxParents++;
					return origCrdtParent(id);
				};
				cb.commit = (ops, origin, next) => {
					crdtInCommit = true;
					try {
						return origCrdtCommit(ops, origin, next);
					} finally {
						crdtInCommit = false;
					}
				};
				const cEd = createEditor({ backend: cb, plugins: [noop] });
				cEd.setSelection(caret('p1', 4));
				insertText(cEd, h.text);

				ok =
					orderBefore === orderAfter &&
					localMidTxParents === 0 &&
					crdtMidTxParents === 0 &&
					lEd.doc.textOf('p1') === 'base' + h.text &&
					cEd.doc.textOf('p1') === 'base' + h.text;
				lEd.destroy();
				cEd.destroy();
			} else {
				let normCalls = 0;
				const counter: Plugin = () => ({
					normalize() {
						normCalls++;
					}
				});
				const bA = createCrdtBackend({ initial });
				const bB = createCrdtBackend({ initial });
				const edA = createEditor({ backend: bA, plugins: [counter] });
				const edB = createEditor({ backend: bB });
				edB.setSelection(caret('p1', 4));
				insertText(edB, h.text);
				bA.applyUpdate(bB.encodeState(), 'remote');
				const afterRemote = normCalls;

				// Local edit (1 call), then undo & redo (0 calls)
				edA.setSelection(caret('p1', 0));
				insertText(edA, 'Z');
				const afterLocal = normCalls;
				edA.undo();
				edA.redo();
				const afterHistory = normCalls;

				// suggestion origin (0 calls)
				edA.transact((tx) => tx.splice('p1', 0, 0, 'S'), 'suggestion');
				const afterSuggest = normCalls;

				ok = afterRemote === 0 && afterLocal === 1 && afterHistory === 1 && afterSuggest === 1;
				edA.destroy();
				edB.destroy();
			}
		} finally {
			console.warn = origWarn;
			console.error = origErr;
		}
		observe('guard', { ok });
	},
	check: (_h, trace, expected) =>
		differs(
			'guard',
			'normalize-guards-and-counters',
			trace[0]!.value,
			expected,
			'normalize guard or counter invariant failed'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-guard-failure',
			law: 'normalize-guards-and-counters',
			history: { constructed: 'ping-pong-capped-at-8' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ok: false }
				}))
		}
	]
});

type ChaosColHistory = {
	readonly peerAOp: 'remove-p1' | 'edit-p1';
	readonly peerBOp: 'remove-p2' | 'edit-p2';
	readonly deliverOrder: 'ab' | 'ba';
};

oracleProperty({
	id: 'normalize-crdt-concurrent-columns-convergence',
	owns: [
		'src/lib/crdt/v9/backend.ts#createCrdtBackend',
		'src/lib/plugins/columns.ts#columnsPlugin'
	],
	law: {
		statement:
			'When two CRDT peers with columnsPlugin concurrently edit or empty columns and synchronize in either order, both peers converge to identical documents with zero errors or normalize loops.',
		authority: 'Phase 2.4 CRDT concurrency contract in v9.1-implementation-plan.md',
		limits: 'Concurrent emptying across separate peers is not re-normalized on remote updates.'
	},
	histories: {
		arbitrary: fc.record({
			peerAOp: fc.constantFrom('remove-p1' as const, 'edit-p1' as const),
			peerBOp: fc.constantFrom('remove-p2' as const, 'edit-p2' as const),
			deliverOrder: fc.constantFrom('ab' as const, 'ba' as const)
		}),
		runs: 20,
		fixedSeeds: [2203],
		bases: 2,
		states: ['both-empty-columns', 'one-dissolves-one-edits'],
		constructed: [
			{
				name: 'concurrent-both-empty',
				enters: ['both-empty-columns'],
				build: (): ChaosColHistory => ({
					peerAOp: 'remove-p1',
					peerBOp: 'remove-p2',
					deliverOrder: 'ab'
				})
			},
			{
				name: 'one-dissolves-other-edits',
				enters: ['one-dissolves-one-edits'],
				build: (): ChaosColHistory => ({
					peerAOp: 'remove-p1',
					peerBOp: 'edit-p2',
					deliverOrder: 'ba'
				})
			}
		]
	},
	model: () => ({ converged: true, preserved: true, threw: false }),
	reached: (h) => {
		const s = new Set<string>();
		if (h.peerAOp === 'remove-p1' && h.peerBOp === 'remove-p2') s.add('both-empty-columns');
		if (h.peerAOp === 'remove-p1' && h.peerBOp === 'edit-p2') s.add('one-dissolves-one-edits');
		return s;
	},
	driver: (h, observe) => {
		const initial = makeColDoc(2);
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const edA = createEditor({ backend: bA, plugins: [richTextPlugin(), columnsPlugin()] });
		const edB = createEditor({ backend: bB, plugins: [richTextPlugin(), columnsPlugin()] });
		let threw = false;
		try {
			if (h.peerAOp === 'remove-p1') deleteBlocks(edA, ['p1']);
			else (edA.setSelection(caret('p1', 0)), insertText(edA, 'A'));

			if (h.peerBOp === 'remove-p2') deleteBlocks(edB, ['p2']);
			else (edB.setSelection(caret('p2', 0)), insertText(edB, 'B'));

			const sA = bA.encodeState();
			const sB = bB.encodeState();
			if (h.deliverOrder === 'ab') {
				bB.applyUpdate(sA, 'remote');
				bA.applyUpdate(sB, 'remote');
			} else {
				bA.applyUpdate(sB, 'remote');
				bB.applyUpdate(sA, 'remote');
			}
		} catch {
			threw = true;
		}
		const converged = JSON.stringify(edA.doc.toJSON()) === JSON.stringify(edB.doc.toJSON());
		const allText = edA.doc
			.order()
			.map((id) => edA.doc.textOf(id))
			.join('|');
		const preserved =
			allText.includes('intro') &&
			(h.peerAOp !== 'edit-p1' || allText.includes('Acol1')) &&
			(h.peerBOp !== 'edit-p2' || allText.includes('Bcol2'));
		observe('chaos', { converged, preserved, threw });
		edA.destroy();
		edB.destroy();
	},
	check: (_h, trace, expected) =>
		differs(
			'chaos',
			'normalize-crdt-concurrent-columns-convergence',
			trace[0]!.value,
			expected,
			'concurrent columns convergence failed'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-divergence',
			law: 'normalize-crdt-concurrent-columns-convergence',
			history: { constructed: 'concurrent-both-empty' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { converged: false, preserved: true, threw: false }
				}))
		}
	]
});

type MultiLayoutKind = 'sibling-layouts' | 'nested-layouts' | 'crdt-bare-child';

oracleProperty({
	id: 'normalize-multi-layout-and-bare-child-safety',
	owns: [
		'src/lib/plugins/columns.ts#columnsPlugin',
		'src/lib/plugins/columns.ts#normalizeColumnsInTx'
	],
	law: {
		statement:
			'Emptying columns across sibling or nested layouts in one transaction preserves exact block order and content on both local and CRDT backends (with 1-step undo), and typing in a layout containing a bare non-column child from a concurrent CRDT merge never deletes that collaborator text.',
		authority: 'Opus adversarial review P0/P1 invariants for columnsPlugin.normalize',
		limits: 'Covers sibling layouts, nested layouts, and CRDT concurrent split+delete bare child.'
	},
	histories: {
		arbitrary: fc.constantFrom<MultiLayoutKind>(
			'sibling-layouts',
			'nested-layouts',
			'crdt-bare-child'
		),
		runs: 15,
		fixedSeeds: [2204],
		bases: 2,
		states: ['sibling-layouts', 'nested-layouts', 'crdt-bare-child'],
		constructed: [
			{
				name: 'sibling-layouts-order-preserved',
				enters: ['sibling-layouts'],
				build: (): MultiLayoutKind => 'sibling-layouts'
			},
			{
				name: 'nested-layouts-content-preserved',
				enters: ['nested-layouts'],
				build: (): MultiLayoutKind => 'nested-layouts'
			},
			{
				name: 'crdt-bare-child-not-deleted-on-typing',
				enters: ['crdt-bare-child'],
				build: (): MultiLayoutKind => 'crdt-bare-child'
			}
		]
	},
	reached: (k) => new Set([k]),
	model: () => ({ ok: true }),
	driver: (kind, observe) => {
		let ok: boolean;
		if (kind === 'sibling-layouts') {
			const initial: JsonDoc = {
				children: [
					{
						id: 'L1',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'a',
								type: 'column',
								children: [
									{ id: 'p1', type: 'paragraph', runs: [{ text: 'p1' }] },
									{ id: 'p2', type: 'paragraph', runs: [{ text: 'p2' }] },
									{ id: 'p3', type: 'paragraph', runs: [{ text: 'p3' }] }
								]
							},
							{
								id: 'b',
								type: 'column',
								children: [{ id: 'x', type: 'paragraph', runs: [{ text: 'x' }] }]
							}
						]
					},
					{
						id: 'L2',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'c',
								type: 'column',
								children: [
									{ id: 'q1', type: 'paragraph', runs: [{ text: 'q1' }] },
									{ id: 'q2', type: 'paragraph', runs: [{ text: 'q2' }] }
								]
							},
							{
								id: 'd',
								type: 'column',
								children: [{ id: 'y', type: 'paragraph', runs: [{ text: 'y' }] }]
							}
						]
					},
					{ id: 'end', type: 'paragraph', runs: [{ text: 'end' }] }
				]
			};
			const check = (ed: Editor) => {
				const before = JSON.stringify(ed.doc.toJSON());
				deleteBlocks(ed, ['x', 'y']);
				const texts = ed.doc.order().map((id) => ed.doc.textOf(id));
				ed.undo();
				const restored = JSON.stringify(ed.doc.toJSON()) === before;
				ed.destroy();
				return JSON.stringify(texts) === '["p1","p2","p3","q1","q2","end"]' && restored;
			};
			ok =
				check(
					createEditor({
						backend: createLocalBackend({ initial }),
						plugins: [richTextPlugin(), columnsPlugin()]
					})
				) &&
				check(
					createEditor({
						backend: createCrdtBackend({ initial }),
						plugins: [richTextPlugin(), columnsPlugin()]
					})
				);
		} else if (kind === 'nested-layouts') {
			const initial: JsonDoc = {
				children: [
					{
						id: 'L1',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'a',
								type: 'column',
								children: [
									{
										id: 'L2',
										type: 'columns',
										data: { count: 2 },
										children: [
											{
												id: 'c',
												type: 'column',
												children: [{ id: 'q1', type: 'paragraph', runs: [{ text: 'q1' }] }]
											},
											{
												id: 'd',
												type: 'column',
												children: [{ id: 'y', type: 'paragraph', runs: [{ text: 'y' }] }]
											}
										]
									}
								]
							},
							{
								id: 'b',
								type: 'column',
								children: [{ id: 'x', type: 'paragraph', runs: [{ text: 'x' }] }]
							}
						]
					}
				]
			};
			const check = (ed: Editor) => {
				const before = JSON.stringify(ed.doc.toJSON());
				deleteBlocks(ed, ['x', 'y']);
				const texts = ed.doc.order().map((id) => ed.doc.textOf(id));
				ed.undo();
				const restored = JSON.stringify(ed.doc.toJSON()) === before;
				ed.destroy();
				return JSON.stringify(texts) === '["q1"]' && restored;
			};
			ok =
				check(
					createEditor({
						backend: createLocalBackend({ initial }),
						plugins: [richTextPlugin(), columnsPlugin()]
					})
				) &&
				check(
					createEditor({
						backend: createCrdtBackend({ initial }),
						plugins: [richTextPlugin(), columnsPlugin()]
					})
				);
		} else {
			// P0: CRDT concurrent remove of c2 + split inside p2 leaves bare paragraph under L1.
			// Subsequent local typing in p1 must NOT delete the bare paragraph!
			const initial: JsonDoc = {
				children: [
					{
						id: 'L1',
						type: 'columns',
						data: { count: 3 },
						children: [
							{
								id: 'c1',
								type: 'column',
								children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'p1' }] }]
							},
							{
								id: 'c2',
								type: 'column',
								children: [{ id: 'p2', type: 'paragraph', runs: [{ text: 'p2' }] }]
							},
							{
								id: 'c3',
								type: 'column',
								children: [{ id: 'p3', type: 'paragraph', runs: [{ text: 'p3' }] }]
							}
						]
					}
				]
			};
			const bA = createCrdtBackend({ initial });
			const bB = createCrdtBackend({ initial });
			const edA = createEditor({ backend: bA, plugins: [richTextPlugin(), columnsPlugin()] });
			const edB = createEditor({ backend: bB, plugins: [richTextPlugin(), columnsPlugin()] });
			deleteBlocks(edA, ['p2']);
			edB.transact((tx) => {
				const nid = tx.split('p2', 2);
				tx.splice(nid, 0, 0, 'IMPORTANT');
			});
			const sA = bA.encodeState();
			const sB = bB.encodeState();
			bA.applyUpdate(sB, 'remote');
			bB.applyUpdate(sA, 'remote');
			// Now peer A types one char in p1
			edA.setSelection(caret('p1', 2));
			insertText(edA, 'x');
			bB.applyUpdate(bA.encodeState(), 'remote');
			const textsA = edA.doc.order().map((id) => edA.doc.textOf(id));
			const textsB = edB.doc.order().map((id) => edB.doc.textOf(id));
			ok =
				textsA.includes('IMPORTANT') &&
				textsA.includes('p1x') &&
				JSON.stringify(textsA) === JSON.stringify(textsB);
			edA.destroy();
			edB.destroy();
		}
		observe('multi', { ok });
	},
	check: (_h, trace, expected) =>
		differs(
			'multi',
			'normalize-multi-layout-and-bare-child-safety',
			trace[0]!.value,
			expected,
			'multi-layout or bare-child safety invariant failed'
		) ?? pass,
	calibrations: [
		{
			name: 'rejects-multi-layout-failure',
			law: 'normalize-multi-layout-and-bare-child-safety',
			history: { constructed: 'crdt-bare-child-not-deleted-on-typing' },
			corrupt: (trace) => trace.map((obs) => ({ ...obs, value: { ok: false } }))
		}
	]
});
