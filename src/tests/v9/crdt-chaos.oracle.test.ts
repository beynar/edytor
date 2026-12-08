/**
 * This oracle owns Edytor v9's multi-peer CRDT convergence and collaborative
 * undo isolation promises across `createCrdtBackend`, checked after chaotic
 * out-of-order/duplicated packet delivery and after local `undo()`/`redo()`
 * interleaved with concurrent remote edits. It owns
 * `src/lib/crdt/v9/backend.ts#createCrdtBackend`.
 *
 * ```ts
 * // 3 peers run concurrent splice, format, insert, remove, move, patch, split, merge
 * // incremental updates delivered out of order & duplicated via scheduleFrom(choices)
 * // → all 3 peers converge to identical toJSON() and acyclic valid trees
 *
 * peerA.commit([localEdit]); peerB.commit([remoteEdit]); sync(peerA, peerB)
 * peerA.undo(); sync(peerA, peerB)
 * // → peerB's concurrent edit survives peerA's undo; both peers converge identically
 * peerA.redo(); sync(peerA, peerB)
 * // → both edits present and both peers converge identically
 * ```
 *
 * The easy mistake in a collaborative CRDT backend is testing only two peers
 * with synchronous full-state exchange. Real rooms reorder incremental delta
 * frames, deliver duplicates on reconnect, and interleave local undo/redo with
 * remote edits on the same block or a concurrently deleted block.
 *
 * Three moving parts govern the contract: the **peer replicas** (three
 * independent `createCrdtBackend` instances seeded from the same `JsonDoc`),
 * the **delivery schedule** (`scheduleFrom(choices)` reordering per-peer
 * incremental update queues with optional duplicate frames), and the **local
 * undo scope** (`UndoManager` tracking only local origins so remote edits
 * survive local undo).
 *
 * Laws:
 * - For every triple of concurrent operation sequences across all 8 atomic
 *   operations and every out-of-order / duplicated delivery schedule, all 3
 *   `createCrdtBackend` peers return without throwing, converge to identical
 *   canonical `toJSON()` and `order()`, and maintain acyclic valid trees
 *   (`README.md`, "Dual backend, one API" / real-time sync).
 * - For every local edit by Peer A interleaved with a concurrent remote edit by
 *   Peer B (on the same block or a sibling block), calling `peerA.undo()` and
 *   `peerA.redo()` never throws, preserves Peer B's remote edit, and converges
 *   both peers identically after sync.
 *
 * Because concurrent moves/inserts at the exact same sibling slot may break
 * ties via per-replica clientIDs, the driver records deterministic relational
 * observations (`converged`, `validTrees`, `peerBPreserved`) and attaches the
 * full diverging snapshots only when a law fails.
 *
 * Limits: Models in-memory Yjs update delivery rather than WebSocket framing
 * or Durable Object admission/auth (covered by `tests/hosted/hosted.spec.ts`).
 */
import fc from 'fast-check';
import { oracleProperty, pass, scheduleFrom, violation } from '@tanstack/oracles';
import type { BlockId, DocBackend, JsonDoc } from '../../lib/core/types.js';
import { createCrdtBackend, type CrdtBackend } from '../../lib/crdt/v9/backend.js';

// ── Shared pure helpers ─────────────────────────────────────────────────────

const canonicalObj = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(canonicalObj);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = canonicalObj(val);
		}
		return out;
	}
	return v;
};

const treeValid = (b: DocBackend): boolean => {
	const seen = new Set<BlockId>();
	const walk = (parent: BlockId | null): boolean => {
		for (const id of b.children(parent)) {
			if (seen.has(id)) return false;
			seen.add(id);
			const rec = b.block(id);
			if (!rec || rec.parent !== parent) return false;
			if (!walk(id)) return false;
		}
		return true;
	};
	return walk(null) && seen.size === b.order().length;
};

const allDocText = (b: DocBackend): string =>
	b
		.order()
		.map((id) => b.textOf(id))
		.join('\n');

// ── Law 1: 3-peer chaos convergence under reordered & duplicated updates ────

type ChaosOp =
	| { kind: 'splice'; blockIdx: number; offset: number; del: number; ins: string }
	| { kind: 'format'; blockIdx: number; offset: number; len: number; bold: boolean }
	| { kind: 'insert'; parentRoot: boolean; parentIdx: number; index: number; text: string }
	| { kind: 'remove'; blockIdx: number; promote: boolean }
	| { kind: 'move'; blockIdx: number; parentRoot: boolean; parentIdx: number; index: number }
	| { kind: 'patch'; blockIdx: number; level: number }
	| { kind: 'split'; blockIdx: number; offset: number }
	| { kind: 'merge'; fromIdx: number; intoIdx: number }
	| { kind: 'undo' }
	| { kind: 'redo' };

type ThreePeerChaosHistory = {
	initialTexts: readonly string[];
	ops0: readonly ChaosOp[];
	ops1: readonly ChaosOp[];
	ops2: readonly ChaosOp[];
	scheduleChoices: readonly number[];
	duplicateUpdates: boolean;
};

const chaosOpArb: fc.Arbitrary<ChaosOp> = fc.oneof(
	fc.record({
		kind: fc.constant('splice' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 10 }),
		del: fc.integer({ min: 0, max: 3 }),
		ins: fc.string({ minLength: 0, maxLength: 4 })
	}),
	fc.record({
		kind: fc.constant('format' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 6 }),
		len: fc.integer({ min: 1, max: 4 }),
		bold: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('insert' as const),
		parentRoot: fc.boolean(),
		parentIdx: fc.integer({ min: 0, max: 4 }),
		index: fc.integer({ min: 0, max: 5 }),
		text: fc.string({ minLength: 0, maxLength: 5 })
	}),
	fc.record({
		kind: fc.constant('remove' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		promote: fc.boolean()
	}),
	fc.record({
		kind: fc.constant('move' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		parentRoot: fc.boolean(),
		parentIdx: fc.integer({ min: 0, max: 4 }),
		index: fc.integer({ min: 0, max: 5 })
	}),
	fc.record({
		kind: fc.constant('patch' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		level: fc.integer({ min: 1, max: 3 })
	}),
	fc.record({
		kind: fc.constant('split' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 8 })
	}),
	fc.record({
		kind: fc.constant('merge' as const),
		fromIdx: fc.integer({ min: 0, max: 4 }),
		intoIdx: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const threePeerChaosArb: fc.Arbitrary<ThreePeerChaosHistory> = fc.record({
	initialTexts: fc.array(fc.string({ minLength: 1, maxLength: 12 }), {
		minLength: 3,
		maxLength: 4
	}),
	ops0: fc.array(chaosOpArb, { minLength: 1, maxLength: 4 }),
	ops1: fc.array(chaosOpArb, { minLength: 1, maxLength: 4 }),
	ops2: fc.array(chaosOpArb, { minLength: 1, maxLength: 4 }),
	scheduleChoices: fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 2, maxLength: 16 }),
	duplicateUpdates: fc.boolean()
});

const applyChaosOp = (peer: CrdtBackend, prefix: string, seq: number, op: ChaosOp): void => {
	const ord = peer.order();
	const pick = (i: number): BlockId | null => (ord.length ? ord[Math.abs(i) % ord.length]! : null);
	switch (op.kind) {
		case 'splice': {
			const id = pick(op.blockIdx);
			if (!id) return;
			const len = peer.lengthOf(id);
			peer.commit([
				{
					op: 'splice',
					block: id,
					offset: Math.min(op.offset, len),
					del: op.del,
					ins: op.ins
				}
			]);
			break;
		}
		case 'format': {
			const id = pick(op.blockIdx);
			if (!id) return;
			peer.commit([
				{
					op: 'format',
					block: id,
					offset: op.offset,
					len: op.len,
					marks: { bold: op.bold }
				}
			]);
			break;
		}
		case 'insert': {
			const parent = op.parentRoot ? null : pick(op.parentIdx);
			peer.commit([
				{
					op: 'insert',
					parent,
					index: op.index,
					blocks: [{ id: `${prefix}_i${seq}`, type: 'paragraph', runs: [{ text: op.text }] }]
				}
			]);
			break;
		}
		case 'remove': {
			const id = pick(op.blockIdx);
			if (!id) return;
			peer.commit([{ op: 'remove', ids: [id], promote: op.promote }]);
			break;
		}
		case 'move': {
			const id = pick(op.blockIdx);
			if (!id) return;
			const parent = op.parentRoot ? null : pick(op.parentIdx);
			peer.commit([{ op: 'move', ids: [id], parent, index: op.index }]);
			break;
		}
		case 'patch': {
			const id = pick(op.blockIdx);
			if (!id) return;
			peer.commit([{ op: 'patch', target: id, data: { level: op.level } }]);
			break;
		}
		case 'split': {
			const id = pick(op.blockIdx);
			if (!id) return;
			const len = peer.lengthOf(id);
			peer.commit([
				{
					op: 'split',
					block: id,
					offset: Math.min(op.offset, len),
					newId: `${prefix}_s${seq}`
				}
			]);
			break;
		}
		case 'merge': {
			const from = pick(op.fromIdx);
			const into = pick(op.intoIdx);
			if (!from || !into || from === into) return;
			peer.commit([{ op: 'merge', from, into }]);
			break;
		}
		case 'undo':
			peer.undo();
			break;
		case 'redo':
			peer.redo();
			break;
	}
};

oracleProperty({
	id: 'crdt-three-peer-chaos-convergence',
	owns: ['src/lib/crdt/v9/backend.ts#createCrdtBackend'],
	law: {
		statement:
			'For every triple of concurrent 8-op sequences on three createCrdtBackend peers with incremental updates delivered out of order and optionally duplicated via scheduleFrom, all three peers return without throwing, converge to identical canonical toJSON() and order(), and maintain acyclic valid trees.',
		authority: 'README.md ("Dual backend, one API" / real-time sync with Yjs v14 CRDT backend).',
		limits:
			'Tests 3 peers in-process with deterministic scheduled delivery of incremental Yjs updates.'
	},
	histories: {
		arbitrary: threePeerChaosArb,
		runs: 50,
		fixedSeeds: [1337],
		bases: 3,
		states: ['concurrent-merge-remove-split', 'duplicated-out-of-order-delivery'],
		constructed: [
			{
				name: 'concurrent-merge-remove-split-3-peers',
				enters: ['concurrent-merge-remove-split'],
				build: (base): ThreePeerChaosHistory => ({
					...base,
					initialTexts: ['hello world', 'second line', 'third line'],
					ops0: [
						{ kind: 'splice', blockIdx: 0, offset: 0, del: 0, ins: 'A:' },
						{ kind: 'move', blockIdx: 2, parentRoot: false, parentIdx: 0, index: 0 }
					],
					ops1: [
						{ kind: 'split', blockIdx: 0, offset: 5 },
						{ kind: 'remove', blockIdx: 1, promote: false }
					],
					ops2: [
						{ kind: 'merge', fromIdx: 2, intoIdx: 1 },
						{ kind: 'format', blockIdx: 0, offset: 0, len: 4, bold: true }
					],
					duplicateUpdates: true
				})
			},
			{
				name: 'duplicated-reordered-frames',
				enters: ['duplicated-out-of-order-delivery'],
				build: (base): ThreePeerChaosHistory => ({
					...base,
					duplicateUpdates: true,
					scheduleChoices: [2, 1, 0, 2, 0, 1]
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		const all = [...plan.ops0, ...plan.ops1, ...plan.ops2].map((o) => o.kind);
		if (all.includes('merge') && all.includes('remove') && all.includes('split')) {
			tags.add('concurrent-merge-remove-split');
		}
		if (plan.duplicateUpdates && plan.scheduleChoices.length >= 2) {
			tags.add('duplicated-out-of-order-delivery');
		}
		return tags;
	},
	driver: async (plan, observe) => {
		const initial: JsonDoc = {
			children: plan.initialTexts.map((t, i) => ({
				id: `b_${i}`,
				type: 'paragraph',
				runs: [{ text: t }]
			}))
		};
		const peers: CrdtBackend[] = [
			createCrdtBackend({ initial }),
			createCrdtBackend({ initial }),
			createCrdtBackend({ initial })
		];
		const outboxes: { from: number; u: Uint8Array }[][] = [[], [], []];
		for (let i = 0; i < 3; i++) {
			const peer = peers[i]!;
			peer.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
				if (origin !== 'remote' && origin !== 'seed') {
					outboxes[i]!.push({ from: i, u: new Uint8Array(u) });
				}
			});
		}

		let err: string | null = null;
		try {
			const opLists = [plan.ops0, plan.ops1, plan.ops2];
			for (let i = 0; i < 3; i++) {
				let seq = 0;
				for (const op of opLists[i]!) applyChaosOp(peers[i]!, `p${i}`, ++seq, op);
			}

			const sched = scheduleFrom(plan.scheduleChoices);
			const deliveries: Promise<void>[] = [];
			for (let from = 0; from < 3; from++) {
				for (let k = 0; k < outboxes[from]!.length; k++) {
					const pkt = outboxes[from]![k]!;
					for (let to = 0; to < 3; to++) {
						if (to === from) continue;
						const deliver = () => {
							peers[to]!.applyUpdate(pkt.u, 'remote');
						};
						deliveries.push(
							sched.schedule(undefined, `p${from}->p${to}#${k}`, `q${from}_${to}`).then(deliver)
						);
						if (plan.duplicateUpdates) {
							deliveries.push(
								sched
									.schedule(undefined, `dup_p${from}->p${to}#${k}`, `dup${from}_${to}`)
									.then(deliver)
							);
						}
					}
				}
			}
			await sched.waitIdle();
			await Promise.all(deliveries);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		}

		const docs = peers.map((p) => canonicalObj(p.toJSON()));
		const orders = peers.map((p) => [...p.order()]);
		const validTrees = peers.every(treeValid);
		const j0 = JSON.stringify(docs[0]);
		const j1 = JSON.stringify(docs[1]);
		const j2 = JSON.stringify(docs[2]);
		const converged =
			j0 === j1 &&
			j1 === j2 &&
			JSON.stringify(orders[0]) === JSON.stringify(orders[1]) &&
			JSON.stringify(orders[1]) === JSON.stringify(orders[2]);

		for (const p of peers) p.destroy();

		observe('three-peer-converged', {
			err,
			converged,
			validTrees,
			...(converged ? {} : { docs, orders })
		});
	},
	check: (_plan, observations) => {
		const obs = observations[0];
		if (!obs)
			return violation(
				'three-peer-converged',
				'missing observation',
				'crdt-three-peer-chaos-convergence'
			);
		const val = obs.value as {
			err: string | null;
			converged: boolean;
			validTrees: boolean;
			docs?: unknown[];
		};
		if (val.err) {
			return violation(
				'three-peer-converged',
				`3-peer chaos sync threw: ${val.err}`,
				'crdt-three-peer-chaos-convergence'
			);
		}
		if (!val.validTrees) {
			return violation(
				'three-peer-converged',
				'converged peer has cyclic or inconsistent tree',
				'crdt-three-peer-chaos-convergence'
			);
		}
		if (!val.converged) {
			return violation(
				'three-peer-converged',
				'3 peers failed to converge under scheduled chaos',
				'crdt-three-peer-chaos-convergence',
				{
					actual: val.docs?.[0],
					expected: val.docs?.[1]
				}
			);
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-3-peer-divergence',
			law: 'crdt-three-peer-chaos-convergence',
			history: { constructed: 'concurrent-merge-remove-split-3-peers' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						converged: false,
						docs: [{ children: [{ id: 'a' }] }, { children: [] }, { children: [] }]
					}
				}))
		}
	]
});

// ── Law 2: Collaborative undo/redo isolation under concurrent remote edits ──

type LocalEditKind =
	| 'insert-prefix'
	| 'delete-prefix'
	| 'format-bold'
	| 'insert-block'
	| 'remove-b1'
	| 'split-b0'
	| 'patch-b0';

type RemoteEditKind = 'same-block-suffix' | 'sibling-block-edit' | 'insert-remote-block';

type CollabUndoHistory = {
	baseText0: string;
	baseText1: string;
	localEdit: LocalEditKind;
	remoteEdit: RemoteEditKind;
};

const collabUndoArb: fc.Arbitrary<CollabUndoHistory> = fc.record({
	baseText0: fc.stringMatching(/^[a-z]{4,10}$/),
	baseText1: fc.stringMatching(/^[a-z]{4,10}$/),
	localEdit: fc.constantFrom(
		'insert-prefix' as const,
		'delete-prefix' as const,
		'format-bold' as const,
		'insert-block' as const,
		'remove-b1' as const,
		'split-b0' as const,
		'patch-b0' as const
	),
	remoteEdit: fc.constantFrom(
		'same-block-suffix' as const,
		'sibling-block-edit' as const,
		'insert-remote-block' as const
	)
});

const REMOTE_MARKER = 'REMOTE_B';

oracleProperty({
	id: 'crdt-collab-undo-isolation',
	owns: ['src/lib/crdt/v9/backend.ts#createCrdtBackend'],
	law: {
		statement:
			'For every local edit by Peer A interleaved with a concurrent remote edit by Peer B, calling peerA.undo() and peerA.redo() never throws, preserves Peer B remote edits on non-deleted blocks, and converges both peers to identical valid trees after sync.',
		authority:
			'README.md ("Dual backend, one API") and src/lib/crdt/v9/backend.ts (local-scoped UndoManager).',
		limits: 'Tests 2 peers with sealed local capture and concurrent non-overlapping remote edits.'
	},
	histories: {
		arbitrary: collabUndoArb,
		runs: 60,
		fixedSeeds: [2026],
		bases: 3,
		states: ['same-block-undo', 'remove-block-undo', 'split-block-undo'],
		constructed: [
			{
				name: 'same-block-concurrent-undo',
				enters: ['same-block-undo'],
				build: (): CollabUndoHistory => ({
					baseText0: 'abcdef',
					baseText1: 'uvwxyz',
					localEdit: 'insert-prefix',
					remoteEdit: 'same-block-suffix'
				})
			},
			{
				name: 'concurrent-remove-and-edit-undo',
				enters: ['remove-block-undo'],
				build: (): CollabUndoHistory => ({
					baseText0: 'abcdef',
					baseText1: 'uvwxyz',
					localEdit: 'remove-b1',
					remoteEdit: 'sibling-block-edit'
				})
			},
			{
				name: 'concurrent-split-and-suffix-undo',
				enters: ['split-block-undo'],
				build: (): CollabUndoHistory => ({
					baseText0: 'abcdef',
					baseText1: 'uvwxyz',
					localEdit: 'split-b0',
					remoteEdit: 'same-block-suffix'
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		if (plan.remoteEdit === 'same-block-suffix' && plan.localEdit === 'insert-prefix')
			tags.add('same-block-undo');
		if (plan.localEdit === 'remove-b1' && plan.remoteEdit === 'sibling-block-edit')
			tags.add('remove-block-undo');
		if (plan.localEdit === 'split-b0' && plan.remoteEdit === 'same-block-suffix')
			tags.add('split-block-undo');
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: [
				{ id: 'b0', type: 'paragraph', runs: [{ text: plan.baseText0 }] },
				{ id: 'b1', type: 'paragraph', runs: [{ text: plan.baseText1 }] }
			]
		};
		const peerA = createCrdtBackend({ initial });
		const peerB = createCrdtBackend({ initial });
		const sync = () => {
			const uA = peerA.encodeState();
			const uB = peerB.encodeState();
			peerA.applyUpdate(uB, 'remote');
			peerB.applyUpdate(uA, 'remote');
		};
		let err: string | null = null;
		let convergedAfterUndo = false;
		let convergedAfterRedo = false;
		let validAfterUndo = false;
		let validAfterRedo = false;
		let remotePreservedAfterUndo = false;
		let remotePreservedAfterRedo = false;
		let debugDiff: unknown = null;

		try {
			// Peer A local edit (sealed)
			peerA.stopCapturing();
			switch (plan.localEdit) {
				case 'insert-prefix':
					peerA.commit([{ op: 'splice', block: 'b0', offset: 0, del: 0, ins: 'LOCAL_A:' }]);
					break;
				case 'delete-prefix':
					peerA.commit([{ op: 'splice', block: 'b0', offset: 0, del: 2 }]);
					break;
				case 'format-bold':
					peerA.commit([{ op: 'format', block: 'b0', offset: 0, len: 3, marks: { bold: true } }]);
					break;
				case 'insert-block':
					peerA.commit([
						{
							op: 'insert',
							parent: null,
							index: 1,
							blocks: [{ id: 'a_new', type: 'paragraph', runs: [{ text: 'LOCAL_NEW' }] }]
						}
					]);
					break;
				case 'remove-b1':
					peerA.commit([{ op: 'remove', ids: ['b1'], promote: false }]);
					break;
				case 'split-b0':
					peerA.commit([{ op: 'split', block: 'b0', offset: 2, newId: 'a_split' }]);
					break;
				case 'patch-b0':
					peerA.commit([{ op: 'patch', target: 'b0', type: 'heading', data: { level: 2 } }]);
					break;
			}
			peerA.stopCapturing();

			// Peer B concurrent remote edit
			switch (plan.remoteEdit) {
				case 'same-block-suffix':
					peerB.commit([
						{
							op: 'splice',
							block: 'b0',
							offset: peerB.lengthOf('b0'),
							del: 0,
							ins: `_${REMOTE_MARKER}`
						}
					]);
					break;
				case 'sibling-block-edit':
					peerB.commit([
						{ op: 'splice', block: 'b1', offset: 0, del: 0, ins: `${REMOTE_MARKER}_` }
					]);
					break;
				case 'insert-remote-block':
					peerB.commit([
						{
							op: 'insert',
							parent: null,
							index: 2,
							blocks: [{ id: 'b_new', type: 'paragraph', runs: [{ text: REMOTE_MARKER }] }]
						}
					]);
					break;
			}

			// Exchange concurrent edits
			sync();

			// Peer A undoes its own local edit
			peerA.undo();
			sync();
			const uAJson = canonicalObj(peerA.toJSON());
			const uBJson = canonicalObj(peerB.toJSON());
			convergedAfterUndo = JSON.stringify(uAJson) === JSON.stringify(uBJson);
			validAfterUndo = treeValid(peerA) && treeValid(peerB);
			remotePreservedAfterUndo = allDocText(peerA).includes(REMOTE_MARKER);
			if (!convergedAfterUndo || !remotePreservedAfterUndo) {
				debugDiff = { phase: 'undo', uAJson, uBJson, textA: allDocText(peerA) };
			}

			// Peer A redoes its own local edit
			peerA.redo();
			sync();
			const rAJson = canonicalObj(peerA.toJSON());
			const rBJson = canonicalObj(peerB.toJSON());
			convergedAfterRedo = JSON.stringify(rAJson) === JSON.stringify(rBJson);
			validAfterRedo = treeValid(peerA) && treeValid(peerB);
			// When localEdit is remove-b1 and remoteEdit edited b1, redo hides b1 again (expected).
			const expectRemoteHiddenOnRedo =
				plan.localEdit === 'remove-b1' && plan.remoteEdit === 'sibling-block-edit';
			remotePreservedAfterRedo = expectRemoteHiddenOnRedo
				? true
				: allDocText(peerA).includes(REMOTE_MARKER);
			if (!debugDiff && (!convergedAfterRedo || !remotePreservedAfterRedo)) {
				debugDiff = { phase: 'redo', rAJson, rBJson, textA: allDocText(peerA) };
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			peerA.destroy();
			peerB.destroy();
		}

		observe('collab-undo', {
			err,
			convergedAfterUndo,
			convergedAfterRedo,
			validAfterUndo,
			validAfterRedo,
			remotePreservedAfterUndo,
			remotePreservedAfterRedo,
			...(debugDiff ? { debugDiff } : {})
		});
	},
	check: (_plan, observations) => {
		const obs = observations[0];
		if (!obs) return violation('collab-undo', 'missing observation', 'crdt-collab-undo-isolation');
		const val = obs.value as {
			err: string | null;
			convergedAfterUndo: boolean;
			convergedAfterRedo: boolean;
			validAfterUndo: boolean;
			validAfterRedo: boolean;
			remotePreservedAfterUndo: boolean;
			remotePreservedAfterRedo: boolean;
			debugDiff?: unknown;
		};
		if (val.err)
			return violation(
				'collab-undo',
				`collab undo/redo threw: ${val.err}`,
				'crdt-collab-undo-isolation'
			);
		if (!val.validAfterUndo || !val.validAfterRedo) {
			return violation(
				'collab-undo',
				'invalid tree structure after collab undo/redo',
				'crdt-collab-undo-isolation'
			);
		}
		if (!val.convergedAfterUndo) {
			return violation(
				'collab-undo',
				'peers diverged after local undo',
				'crdt-collab-undo-isolation',
				{
					actual: val.debugDiff,
					expected: 'converged'
				}
			);
		}
		if (!val.remotePreservedAfterUndo) {
			return violation(
				'collab-undo',
				'local undo wiped concurrent remote edit from Peer B',
				'crdt-collab-undo-isolation',
				{
					actual: val.debugDiff,
					expected: REMOTE_MARKER
				}
			);
		}
		if (!val.convergedAfterRedo) {
			return violation(
				'collab-undo',
				'peers diverged after local redo',
				'crdt-collab-undo-isolation',
				{
					actual: val.debugDiff,
					expected: 'converged'
				}
			);
		}
		if (!val.remotePreservedAfterRedo) {
			return violation(
				'collab-undo',
				'local redo wiped concurrent remote edit from Peer B',
				'crdt-collab-undo-isolation',
				{
					actual: val.debugDiff,
					expected: REMOTE_MARKER
				}
			);
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-wiped-remote-edit',
			law: 'crdt-collab-undo-isolation',
			history: { constructed: 'same-block-concurrent-undo' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						remotePreservedAfterUndo: false
					}
				}))
		}
	]
});
