/**
 * This oracle owns Edytor v9.4's collaborative CRDT review (`reviewPlugin`),
 * suggest-mode undo/redo isolation, room access enforcement (`applyRoomAccess`),
 * and live CRDT comments (`createCommentsController` + `createMemoryCommentsClient`)
 * promises, checked across headless editors and multi-peer Yjs replicas. It owns
 * `src/lib/review/index.ts`, `src/lib/review/bridge.ts`,
 * `src/lib/crdt/v9/sync.ts#applyRoomAccess`, and
 * `src/lib/plugins/comments.ts#createCommentsController`.
 *
 * ```ts
 * // 2–3 peers edit, suggest text/blocks/splits/formats, undo/redo, settle, and sync out-of-order
 * // → all peers converge on toJSON(), baseJSON(), changes(), and list() ids
 * // → baseJSON() equals rejecting every pending suggestion (and equals toJSON() when changes() is empty)
 * // → every collectBlockDecos inline range satisfies 0 <= from <= to <= textOf(block).length
 *
 * review.newSuggestion() // → opens a suggestion record without creating a phantom undo step
 * editor.undo(); editor.redo() // → valid repaired selection; rejected/undone format never alters marks
 *
 * applyRoomAccess(editor, sync)
 * // → 'suggest' without reviewPlugin fails closed (editor.readonly === true)
 * // → 'suggest' with reviewPlugin unlocks and sets review.mode = 'suggest'
 * // → 'comment' locks editor.readonly === true and sets comments.canComment === true
 * // → 'read' locks editor.readonly === true and sets comments.canComment === false
 *
 * commentsA.addThread(...); commentsB.reply(...); commentsA.removeThread(id)
 * // → peers converge on threads, replies, resolved state; deleted thread clears comment:<id> marks
 * ```
 *
 * The obvious failure modes in collaborative review are subtle: settling a
 * suggestion out of order across peers can leave divergent `changes()` or
 * out-of-bounds pull decorations; `newSuggestion()` writing to `SUGGEST_ROOT`
 * can leak a phantom undo entry; rejecting a format suggestion can accidentally
 * mutate or leave behind document marks; and granting `'suggest'` room access
 * without `reviewPlugin` mounted would silently allow direct writes unless it
 * fails closed.
 *
 * Four moving parts govern the contract: the **shared suggestion records**
 * (`SUGGEST_ROOT` + minted per-session writers bridged by `onBeforeCommit`),
 * the **base projection** (`baseJSON()`, equivalent to rejecting every pending
 * suggestion), the **room access gate** (`applyRoomAccess` coordinating
 * `editor.readonly`, `review.mode`, and `comments.canComment`), and the **live
 * comment feed** (`createCommentsController` over `createMemoryCommentsClient`
 * anchored by per-thread `comment:<id>` marks).
 *
 * Laws:
 * - For every 2–3 peer history of edit/suggest text, block, split, format,
 *   self-reject, decision, and undo/redo operations delivered out of order and
 *   optionally duplicated via `scheduleFrom`, all peers converge to identical
 *   `toJSON()`, `baseJSON()`, `changes()`, and `list()` ids; `baseJSON()` equals
 *   rejecting every pending suggestion; every pull decoration from
 *   `collectBlockDecos` stays within `[0, textOf(block).length]`; and after
 *   `acceptAll()` or `rejectAll()` + sync, `changes()` is empty and `toJSON()`
 *   equals `baseJSON()`.
 * - For every single-peer or 2-peer sequence mixing edit-mode writes,
 *   suggest-mode writes, format suggestions, `newSuggestion()`, `undo()`, and
 *   `redo()`, `newSuggestion()` never creates a phantom undo step, every
 *   `undo()`/`redo()` preserves a valid repaired selection without throwing,
 *   rejecting or undoing a format suggestion never alters document marks, and
 *   accepting a format suggestion applies the proposed marks and settles it.
 * - For every sequence of room access transitions (`write`, `suggest`,
 *   `comment`, `read`) with or without `reviewPlugin`, `comments`, and
 *   `readonly: true`, `applyRoomAccess` matches the access state-machine table
 *   (failing closed on `'suggest'` without `reviewPlugin`) and stops updating
 *   after unsubscribe.
 * - For every 2-peer sequence of live comment operations (`addThread`, `reply`,
 *   `resolve`, `reopen`, `removeThread`) and access changes over a shared
 *   `createMemoryCommentsClient`, both peers converge on threads, replies, and
 *   resolved states matching the independent thread model, refuse mutations in
 *   `'read'` access, and clear `comment:<id>` marks when a thread is deleted.
 *
 * Because CRDT tie-breaking and minted IDs depend on per-replica clientIDs and
 * counters, the CRDT review drivers observe deterministic relational properties
 * (`converged`, `baseMatchesRejectAll`, `decosValid`, `selectionValid`,
 * `formatMarksClean`) and attach diverging snapshots only on failure; the room
 * access and live comments laws compare directly against pure independent
 * reference models.
 *
 * Limits: Models in-memory Yjs update delivery and `createMemoryCommentsClient`
 * rather than WebSocket framing or Durable Object admission (covered by
 * `tests/do/v9-review-spike.test.ts` and `tests/hosted/`).
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, scheduleFrom, violation } from '@tanstack/oracles';
import { createMemoryCommentsClient } from '../../lib/collaboration/comments/client.js';
import { deleteBlocks, insertBlocks } from '../../lib/commands/blocks.js';
import {
	deleteBackward,
	deleteForward,
	insertText,
	splitBlock,
	toggleMark
} from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { portsOf } from '../../lib/core/local.js';
import { caret, point, rangeSelection } from '../../lib/core/selection.js';
import type { BlockDecorator, BlockId, DocView, Editor, JsonDoc } from '../../lib/core/types.js';
import { createCrdtBackend, type CrdtBackend } from '../../lib/crdt/v9/backend.js';
import { applyRoomAccess, type RoomAccess } from '../../lib/crdt/v9/sync.js';
import {
	commentsPlugin,
	createCommentsController,
	type CommentsController
} from '../../lib/plugins/comments.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import {
	getReviewController,
	reviewPlugin,
	type ReviewAuthor,
	type ReviewChange,
	type ReviewController
} from '../../lib/review/index.js';
import { collectBlockDecos } from '../../lib/view/decorations.js';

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

const canonicalChanges = (changes: readonly ReviewChange[]) =>
	changes.map((c) => ({
		suggestion: c.suggestion,
		kind: c.kind,
		block: c.block,
		offset: c.offset,
		length: c.length,
		text: c.text,
		marks: c.marks ? canonicalObj(c.marks) : null,
		formatId: c.formatId ?? null,
		authorId: c.author?.id ?? null
	}));

const canonicalItems = (review: ReviewController) =>
	review.list().map((it) => ({
		id: it.id,
		kind: it.kind,
		blockId: it.blockId,
		offset: it.offset,
		content: it.content,
		deletedText: it.deletedText ?? null,
		authorId: it.author?.id ?? null,
		label: it.label ?? null,
		via: it.via ?? null,
		changeCount: it.changes.length
	}));

const checkDecoBounds = (ed: Editor, review?: ReviewController): string | null => {
	const decos = portsOf(ed).decos as ReadonlySet<BlockDecorator> | undefined;
	for (const id of ed.doc.order()) {
		const blk = ed.doc.block(id);
		if (!blk) continue;
		const max = ed.doc.textOf(id).length;
		const collected = collectBlockDecos(blk, decos);
		const pending = review?.changesIn(id) ?? [];
		const expectedInline = pending.filter(
			(c) => (c.kind === 'insert' || c.kind === 'delete' || c.kind === 'format') && c.length > 0
		);
		const expectedBlock = pending.filter(
			(c) => c.kind === 'block' || c.kind === 'split' || c.kind === 'remove'
		);
		if ((expectedInline.length > 0 || expectedBlock.length > 0) && !collected) {
			return `block ${id} has pending changes but collectBlockDecos returned null`;
		}
		if (!collected) continue;
		if (review && collected[0].length < expectedInline.length) {
			return `block ${id} expected >= ${expectedInline.length} inline decos, got ${collected[0].length}`;
		}
		for (const d of collected[0]) {
			if (
				!Number.isFinite(d.from) ||
				!Number.isFinite(d.to) ||
				d.from < 0 ||
				d.from > d.to ||
				d.to > max
			) {
				return `block ${id} deco [${d.from}, ${d.to}] outside [0, ${max}]`;
			}
			if (review && (!d.attrs?.['data-review-id'] || !d.attrs?.['data-review-kind'])) {
				return `block ${id} inline deco missing data-review-id or data-review-kind`;
			}
		}
		if (review && expectedBlock.length > 0) {
			if (!collected[1]?.['data-review-block'] || !collected[1]?.['data-review-id']) {
				return `block ${id} block deco missing data-review-block or data-review-id`;
			}
		}
	}
	return null;
};

const checkSelectionValid = (ed: Editor): string | null => {
	const sel = ed.selection;
	if (sel === null) return null;
	if (sel.kind === 'blocks') {
		for (const id of sel.ids) {
			if (!ed.doc.block(id)) return `blocks selection contains dead block ${id}`;
		}
		return null;
	}
	for (const pt of [sel.anchor, sel.focus]) {
		if (!ed.doc.block(pt.block)) return `range point references dead block ${pt.block}`;
		const len = ed.doc.lengthOf(pt.block);
		if (pt.offset < 0 || pt.offset > len) {
			return `range point offset ${pt.offset} outside [0, ${len}] on block ${pt.block}`;
		}
	}
	return null;
};

const marksSnapshot = (doc: DocView): string =>
	JSON.stringify(
		doc.order().map((id) => ({
			id,
			runs: (doc.block(id)?.runs ?? []).map((r) =>
				'atom' in r
					? { atom: r.type }
					: { text: r.text, marks: r.marks ? canonicalObj(r.marks) : null }
			)
		}))
	);

const hasMarkOnRange = (
	doc: DocView,
	blockId: BlockId,
	from: number,
	to: number,
	mark: string
): boolean => {
	const blk = doc.block(blockId);
	if (!blk || to <= from) return false;
	let pos = 0;
	let covered = 0;
	for (const r of blk.runs) {
		const len = 'atom' in r ? 1 : r.text.length;
		const end = pos + len;
		const ovStart = Math.max(pos, from);
		const ovEnd = Math.min(end, to);
		if (ovEnd > ovStart) {
			if ('atom' in r || !r.marks?.[mark]) return false;
			covered += ovEnd - ovStart;
		}
		pos = end;
	}
	return covered === to - from;
};

const collectCommentMarks = (doc: DocView): string[] => {
	const ids = new Set<string>();
	for (const id of doc.order()) {
		const blk = doc.block(id);
		if (!blk) continue;
		for (const r of blk.runs) {
			if ('atom' in r || !r.marks) continue;
			for (const [k, v] of Object.entries(r.marks)) {
				if (k.startsWith('comment:') && v) ids.add(k.slice('comment:'.length));
			}
		}
	}
	return [...ids].sort();
};

const verifyBaseMatchesRejectAll = (
	backend: CrdtBackend,
	review: ReviewController
): { ok: boolean; detail?: unknown } => {
	const base = canonicalObj(review.baseJSON());
	const changesCount = review.changes().length;
	if (changesCount === 0) {
		const docJson = canonicalObj(backend.toJSON());
		if (JSON.stringify(base) !== JSON.stringify(docJson)) {
			return { ok: false, detail: { reason: 'changes-empty-but-base-differs', base, docJson } };
		}
		return { ok: true };
	}
	const cloneBackend = createCrdtBackend();
	const cloneEd = createEditor({
		backend: cloneBackend,
		plugins: [
			richTextPlugin(),
			reviewPlugin({ backend: cloneBackend, user: { id: 'verifier', name: 'Verifier' } })
		]
	});
	try {
		cloneBackend.applyUpdate(backend.encodeState(), 'remote');
		const cloneReview = getReviewController(cloneEd)!;
		cloneReview.rejectAll();
		const afterReject = canonicalObj(cloneEd.doc.toJSON());
		const ok = JSON.stringify(base) === JSON.stringify(afterReject);
		return ok
			? { ok: true }
			: {
					ok: false,
					detail: {
						reason: 'base-differs-from-reject-all',
						base,
						afterReject,
						remainingOnClone: canonicalChanges(cloneReview.changes())
					}
				};
	} finally {
		cloneEd.destroy();
		cloneBackend.destroy();
	}
};

const flushMicrotasks = async (turns = 8): Promise<void> => {
	for (let i = 0; i < turns; i++) await Promise.resolve();
};

const USERS: readonly ReviewAuthor[] = [
	{ id: 'ada', name: 'Ada', color: '#e11d48' },
	{ id: 'sam', name: 'Sam', color: '#2563eb' },
	{ id: 'kai', name: 'Kai', color: '#16a34a' }
];

type PeerHandle = {
	readonly user: ReviewAuthor;
	readonly backend: CrdtBackend;
	readonly editor: Editor;
	readonly review: ReviewController;
};

const createReviewPeer = (initial: JsonDoc, user: ReviewAuthor): PeerHandle => {
	const backend = createCrdtBackend({ initial });
	const editor = createEditor({
		backend,
		plugins: [richTextPlugin(), reviewPlugin({ backend, user })]
	});
	const review = getReviewController(editor)!;
	return { user, backend, editor, review };
};

const flushOutboxesScheduled = async (
	peers: readonly PeerHandle[],
	outboxes: { from: number; u: Uint8Array }[][],
	choices: readonly number[],
	duplicateUpdates: boolean
): Promise<void> => {
	const sched = scheduleFrom(choices);
	const deliveries: Promise<void>[] = [];
	const snapshot = outboxes.map((q) => {
		const copy = [...q];
		q.length = 0;
		return copy;
	});
	for (let from = 0; from < peers.length; from++) {
		const pkts = snapshot[from]!;
		for (let k = 0; k < pkts.length; k++) {
			const pkt = pkts[k]!;
			for (let to = 0; to < peers.length; to++) {
				if (to === from) continue;
				const deliver = () => {
					peers[to]!.backend.applyUpdate(pkt.u, 'remote');
				};
				deliveries.push(
					sched.schedule(undefined, `p${from}->p${to}#${k}`, `q${from}_${to}`).then(deliver)
				);
				if (duplicateUpdates) {
					deliveries.push(
						sched.schedule(undefined, `dup_p${from}->p${to}#${k}`, `dup${from}_${to}`).then(deliver)
					);
				}
			}
		}
	}
	await sched.waitIdle();
	await Promise.all(deliveries);
};

// ── Law 1: Multi-peer CRDT review convergence, baseJSON() & decoration bounds ─

type ReviewOp =
	| { kind: 'type'; suggest: boolean; blockIdx: number; offset: number; text: string }
	| { kind: 'delete'; suggest: boolean; blockIdx: number; offset: number; count: number }
	| {
			kind: 'replace';
			suggest: boolean;
			blockIdx: number;
			offset: number;
			count: number;
			text: string;
	  }
	| { kind: 'split'; suggest: boolean; blockIdx: number; offset: number }
	| { kind: 'insert-block'; suggest: boolean; index: number; text: string }
	| { kind: 'remove-block'; suggest: boolean; blockIdx: number }
	| {
			kind: 'format-toggle';
			blockIdx: number;
			offset: number;
			len: number;
			mark: 'bold' | 'italic';
	  }
	| {
			kind: 'propose-format';
			blockIdx: number;
			offset: number;
			len: number;
			mark: 'bold' | 'italic';
	  }
	| { kind: 'new-suggestion' }
	| { kind: 'self-reject' }
	| { kind: 'undo' }
	| { kind: 'redo' };

type DecisionOp =
	| { kind: 'accept'; peerIdx: number; itemIdx: number }
	| { kind: 'reject'; peerIdx: number; itemIdx: number }
	| { kind: 'accept-change'; peerIdx: number; changeIdx: number }
	| { kind: 'reject-change'; peerIdx: number; changeIdx: number }
	| { kind: 'self-reject'; peerIdx: number }
	| { kind: 'self-reject-change'; peerIdx: number };

type ReviewCollabHistory = {
	readonly peerCount: 2 | 3;
	readonly sameAuthorTabs: boolean;
	readonly initialTexts: readonly string[];
	readonly ops0: readonly ReviewOp[];
	readonly ops1: readonly ReviewOp[];
	readonly ops2: readonly ReviewOp[];
	readonly schedule1: readonly number[];
	readonly duplicateUpdates: boolean;
	readonly decisions: readonly DecisionOp[];
	readonly schedule2: readonly number[];
	readonly finalSettle: 'acceptAll' | 'rejectAll';
};

const shortTextArb = fc.constantFrom('a', 'hi', 'new ', 'xy', 'ok');
const markArb = fc.constantFrom('bold' as const, 'italic' as const);

const reviewOpArb: fc.Arbitrary<ReviewOp> = fc.oneof(
	fc.record({
		kind: fc.constant('type' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 14 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('delete' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 12 }),
		count: fc.integer({ min: 1, max: 3 })
	}),
	fc.record({
		kind: fc.constant('replace' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 10 }),
		count: fc.integer({ min: 1, max: 3 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('split' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 1, max: 10 })
	}),
	fc.record({
		kind: fc.constant('insert-block' as const),
		suggest: fc.boolean(),
		index: fc.integer({ min: 0, max: 4 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('remove-block' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({
		kind: fc.constant('format-toggle' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 8 }),
		len: fc.integer({ min: 1, max: 4 }),
		mark: markArb
	}),
	fc.record({
		kind: fc.constant('propose-format' as const),
		blockIdx: fc.integer({ min: 0, max: 4 }),
		offset: fc.integer({ min: 0, max: 8 }),
		len: fc.integer({ min: 1, max: 4 }),
		mark: markArb
	}),
	fc.record({ kind: fc.constant('new-suggestion' as const) }),
	fc.record({ kind: fc.constant('self-reject' as const) }),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const decisionOpArb: fc.Arbitrary<DecisionOp> = fc.oneof(
	fc.record({
		kind: fc.constant('accept' as const),
		peerIdx: fc.integer({ min: 0, max: 2 }),
		itemIdx: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({
		kind: fc.constant('reject' as const),
		peerIdx: fc.integer({ min: 0, max: 2 }),
		itemIdx: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({
		kind: fc.constant('accept-change' as const),
		peerIdx: fc.integer({ min: 0, max: 2 }),
		changeIdx: fc.integer({ min: 0, max: 6 })
	}),
	fc.record({
		kind: fc.constant('reject-change' as const),
		peerIdx: fc.integer({ min: 0, max: 2 }),
		changeIdx: fc.integer({ min: 0, max: 6 })
	}),
	fc.record({
		kind: fc.constant('self-reject' as const),
		peerIdx: fc.integer({ min: 0, max: 2 })
	}),
	fc.record({
		kind: fc.constant('self-reject-change' as const),
		peerIdx: fc.integer({ min: 0, max: 2 })
	})
);

const reviewCollabArb: fc.Arbitrary<ReviewCollabHistory> = fc.record({
	peerCount: fc.constantFrom(2 as const, 3 as const),
	sameAuthorTabs: fc.boolean(),
	initialTexts: fc.array(
		fc.constantFrom('hello world', 'quick brown fox', 'alpha beta gamma', 'draft notes'),
		{ minLength: 2, maxLength: 3 }
	),
	ops0: fc.array(reviewOpArb, { minLength: 1, maxLength: 5 }),
	ops1: fc.array(reviewOpArb, { minLength: 1, maxLength: 5 }),
	ops2: fc.array(reviewOpArb, { minLength: 1, maxLength: 4 }),
	schedule1: fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 2, maxLength: 14 }),
	duplicateUpdates: fc.boolean(),
	decisions: fc.array(decisionOpArb, { minLength: 1, maxLength: 4 }),
	schedule2: fc.array(fc.integer({ min: 0, max: 11 }), { minLength: 2, maxLength: 12 }),
	finalSettle: fc.constantFrom('acceptAll' as const, 'rejectAll' as const)
});

const applyReviewOp = (peer: PeerHandle, op: ReviewOp): void => {
	const { editor, review, backend, user } = peer;
	const ord = editor.doc.order();
	const pickBlock = (idx: number): BlockId | null =>
		ord.length ? ord[Math.abs(idx) % ord.length]! : null;

	switch (op.kind) {
		case 'type': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			review.setMode(op.suggest ? 'suggest' : 'edit');
			const len = editor.doc.lengthOf(id);
			editor.setSelection(caret(id, Math.min(op.offset, len)));
			insertText(editor, op.text);
			backend.stopCapturing();
			break;
		}
		case 'delete': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			const len = editor.doc.lengthOf(id);
			if (len === 0) return;
			review.setMode(op.suggest ? 'suggest' : 'edit');
			const from = Math.min(op.offset, len - 1);
			const to = Math.min(from + op.count, len);
			if (to - from === 1 && from + 1 === len) {
				editor.setSelection(caret(id, len));
				deleteBackward(editor);
			} else if (to - from === 1 && from === 0) {
				editor.setSelection(caret(id, 0));
				deleteForward(editor);
			} else {
				editor.setSelection(rangeSelection(point(id, from), point(id, to)));
				deleteBackward(editor);
			}
			backend.stopCapturing();
			break;
		}
		case 'replace': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			const len = editor.doc.lengthOf(id);
			if (len === 0) return;
			review.setMode(op.suggest ? 'suggest' : 'edit');
			const from = Math.min(op.offset, len - 1);
			const to = Math.min(from + op.count, len);
			editor.setSelection(rangeSelection(point(id, from), point(id, to)));
			insertText(editor, op.text);
			backend.stopCapturing();
			break;
		}
		case 'split': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			const len = editor.doc.lengthOf(id);
			review.setMode(op.suggest ? 'suggest' : 'edit');
			editor.setSelection(caret(id, Math.min(op.offset, len)));
			splitBlock(editor);
			backend.stopCapturing();
			break;
		}
		case 'insert-block': {
			review.setMode(op.suggest ? 'suggest' : 'edit');
			const rootKids = editor.doc.children(null).length;
			insertBlocks(editor, null, Math.min(op.index, rootKids), [
				{ type: 'paragraph', runs: [{ text: op.text }] }
			]);
			backend.stopCapturing();
			break;
		}
		case 'remove-block': {
			if (ord.length <= 1) return;
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			review.setMode(op.suggest ? 'suggest' : 'edit');
			deleteBlocks(editor, [id]);
			backend.stopCapturing();
			break;
		}
		case 'format-toggle': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			const len = editor.doc.lengthOf(id);
			if (len === 0) return;
			review.setMode('suggest');
			const from = Math.min(op.offset, len - 1);
			const to = Math.min(from + op.len, len);
			if (to <= from) return;
			editor.setSelection(rangeSelection(point(id, from), point(id, to)));
			toggleMark(editor, op.mark);
			backend.stopCapturing();
			break;
		}
		case 'propose-format': {
			const id = pickBlock(op.blockIdx);
			if (!id) return;
			const len = editor.doc.lengthOf(id);
			if (len === 0) return;
			const from = Math.min(op.offset, len - 1);
			const span = Math.min(op.len, len - from);
			if (span <= 0) return;
			review.proposeFormat(id, from, span, { [op.mark]: true });
			break;
		}
		case 'new-suggestion': {
			review.newSuggestion({ label: 'round', via: 'oracle' });
			break;
		}
		case 'self-reject': {
			const own = review.list().find((it) => it.author?.id === user.id);
			if (own) review.reject(own.id);
			break;
		}
		case 'undo': {
			editor.undo();
			break;
		}
		case 'redo': {
			editor.redo();
			break;
		}
	}
};

const applyDecisionOp = (peers: readonly PeerHandle[], op: DecisionOp): void => {
	const peer = peers[op.peerIdx % peers.length]!;
	const { review, user } = peer;
	switch (op.kind) {
		case 'accept': {
			const items = review.list();
			if (items.length) review.accept(items[op.itemIdx % items.length]!.id);
			break;
		}
		case 'reject': {
			const items = review.list();
			if (items.length) review.reject(items[op.itemIdx % items.length]!.id);
			break;
		}
		case 'accept-change': {
			const ch = review.changes();
			if (ch.length) review.acceptChange(ch[op.changeIdx % ch.length]!);
			break;
		}
		case 'reject-change': {
			const ch = review.changes();
			if (ch.length) review.rejectChange(ch[op.changeIdx % ch.length]!);
			break;
		}
		case 'self-reject': {
			const own = review.list().find((it) => it.author?.id === user.id);
			if (own) review.reject(own.id);
			break;
		}
		case 'self-reject-change': {
			const own = review.changes().find((c) => c.author?.id === user.id);
			if (own) review.rejectChange(own);
			break;
		}
	}
};

const checkPeersConverged = (
	peers: readonly PeerHandle[],
	phase: string
): { ok: boolean; detail?: unknown } => {
	const jsons = peers.map((p) => JSON.stringify(canonicalObj(p.editor.doc.toJSON())));
	const bases = peers.map((p) => JSON.stringify(canonicalObj(p.review.baseJSON())));
	const changes = peers.map((p) => JSON.stringify(canonicalChanges(p.review.changes())));
	const items = peers.map((p) => JSON.stringify(canonicalItems(p.review)));
	for (let i = 1; i < peers.length; i++) {
		if (jsons[i] !== jsons[0]) {
			return { ok: false, detail: { phase, field: 'toJSON', p0: jsons[0], pi: jsons[i], i } };
		}
		if (bases[i] !== bases[0]) {
			return { ok: false, detail: { phase, field: 'baseJSON', p0: bases[0], pi: bases[i], i } };
		}
		if (changes[i] !== changes[0]) {
			return {
				ok: false,
				detail: { phase, field: 'changes', p0: changes[0], pi: changes[i], i }
			};
		}
		if (items[i] !== items[0]) {
			return { ok: false, detail: { phase, field: 'items', p0: items[0], pi: items[i], i } };
		}
	}
	return { ok: true };
};

oracleProperty({
	id: 'review-multi-peer-convergence',
	owns: ['src/lib/review/index.ts', 'src/lib/review/bridge.ts'],
	law: {
		statement:
			'For every 2–3 peer CRDT review history with out-of-order and duplicated Yjs update delivery, all peers converge on toJSON(), baseJSON(), changes(), and list() ids; baseJSON() equals rejecting all pending suggestions; every pull decoration stays within [0, textOf(block).length]; and acceptAll()/rejectAll() leaves zero pending changes with toJSON() equal to baseJSON().',
		authority: 'Phase 3 v9.4.0 CRDT Review & Suggesting Mode contract (`src/lib/review/index.ts`).',
		limits:
			'Models in-memory Yjs update delivery via scheduleFrom; Durable Object admission is verified in tests/do/v9-review-spike.test.ts.'
	},
	histories: {
		arbitrary: reviewCollabArb,
		runs: 35,
		fixedSeeds: [9401],
		bases: 2,
		states: [
			'three-peer-mixed-suggest-and-format',
			'author-self-reject-and-change-settle',
			'concurrent-same-offset-tiebreak',
			'same-author-two-tabs',
			'split-inside-format',
			'reject-all-settles-to-base',
			'accept-all-settles-to-doc'
		],
		constructed: [
			{
				name: 'same-author-two-tabs-seq',
				enters: ['same-author-two-tabs'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 2,
					sameAuthorTabs: true,
					initialTexts: ['hello world', 'quick brown fox'],
					ops0: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 11, text: 'new ' },
						{ kind: 'format-toggle', blockIdx: 1, offset: 0, len: 4, mark: 'bold' }
					],
					ops1: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 11, text: 'ok' },
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 11, text: 'xy' }
					],
					duplicateUpdates: true,
					decisions: [{ kind: 'self-reject', peerIdx: 0 }],
					finalSettle: 'acceptAll'
				})
			},
			{
				name: 'split-inside-format-seq',
				enters: ['split-inside-format'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 2,
					sameAuthorTabs: false,
					initialTexts: ['hello world', 'quick brown fox'],
					ops0: [{ kind: 'format-toggle', blockIdx: 0, offset: 3, len: 4, mark: 'bold' }],
					ops1: [{ kind: 'split', suggest: false, blockIdx: 0, offset: 5 }],
					duplicateUpdates: true,
					decisions: [{ kind: 'accept-change', peerIdx: 1, changeIdx: 0 }],
					finalSettle: 'rejectAll'
				})
			},
			{
				name: 'concurrent-same-offset-tiebreak-seq',
				enters: ['concurrent-same-offset-tiebreak'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 3,
					initialTexts: ['hello world', 'quick brown fox'],
					ops0: [{ kind: 'remove-block', suggest: true, blockIdx: 0 }],
					ops1: [
						{ kind: 'remove-block', suggest: true, blockIdx: 0 },
						{ kind: 'format-toggle', blockIdx: 1, offset: 2, len: 3, mark: 'bold' }
					],
					ops2: [{ kind: 'format-toggle', blockIdx: 1, offset: 2, len: 3, mark: 'bold' }],
					duplicateUpdates: false,
					decisions: [{ kind: 'reject-change', peerIdx: 0, changeIdx: 0 }],
					finalSettle: 'acceptAll'
				})
			},
			{
				name: 'three-peer-mixed-suggest-and-format-seq',
				enters: ['three-peer-mixed-suggest-and-format'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 3,
					initialTexts: ['hello world', 'quick brown fox', 'alpha beta gamma'],
					ops0: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 5, text: 'new ' },
						{ kind: 'format-toggle', blockIdx: 1, offset: 0, len: 4, mark: 'bold' },
						{ kind: 'split', suggest: true, blockIdx: 2, offset: 5 }
					],
					ops1: [
						{ kind: 'delete', suggest: true, blockIdx: 0, offset: 0, count: 2 },
						{ kind: 'propose-format', blockIdx: 1, offset: 2, len: 4, mark: 'italic' },
						{ kind: 'insert-block', suggest: true, index: 1, text: 'hi' }
					],
					ops2: [
						{ kind: 'replace', suggest: true, blockIdx: 1, offset: 0, count: 3, text: 'ok' },
						{ kind: 'remove-block', suggest: true, blockIdx: 2 },
						{ kind: 'new-suggestion' },
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 0, text: 'a' }
					],
					duplicateUpdates: true,
					decisions: [
						{ kind: 'accept-change', peerIdx: 0, changeIdx: 0 },
						{ kind: 'reject-change', peerIdx: 1, changeIdx: 0 }
					],
					finalSettle: 'acceptAll'
				})
			},
			{
				name: 'author-self-reject-and-change-settle-seq',
				enters: ['author-self-reject-and-change-settle'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 2,
					initialTexts: ['hello world', 'quick brown fox'],
					ops0: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 0, text: 'hi' },
						{ kind: 'propose-format', blockIdx: 0, offset: 0, len: 4, mark: 'bold' },
						{ kind: 'new-suggestion' },
						{ kind: 'delete', suggest: true, blockIdx: 1, offset: 0, count: 3 }
					],
					ops1: [
						{ kind: 'replace', suggest: true, blockIdx: 1, offset: 4, count: 3, text: 'xy' },
						{ kind: 'self-reject' },
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 5, text: 'ok' }
					],
					decisions: [
						{ kind: 'self-reject-change', peerIdx: 0 },
						{ kind: 'self-reject', peerIdx: 0 },
						{ kind: 'accept', peerIdx: 1, itemIdx: 0 }
					],
					finalSettle: 'rejectAll'
				})
			},
			{
				name: 'reject-all-settles-to-base-seq',
				enters: ['reject-all-settles-to-base'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 2,
					initialTexts: ['hello world', 'draft notes'],
					ops0: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 2, text: 'xy' },
						{ kind: 'split', suggest: true, blockIdx: 0, offset: 4 },
						{ kind: 'propose-format', blockIdx: 1, offset: 0, len: 4, mark: 'bold' }
					],
					ops1: [
						{ kind: 'insert-block', suggest: true, index: 2, text: 'new ' },
						{ kind: 'remove-block', suggest: true, blockIdx: 1 }
					],
					decisions: [{ kind: 'reject-change', peerIdx: 1, changeIdx: 0 }],
					finalSettle: 'rejectAll'
				})
			},
			{
				name: 'accept-all-settles-to-doc-seq',
				enters: ['accept-all-settles-to-doc'],
				build: (base): ReviewCollabHistory => ({
					...base,
					peerCount: 3,
					initialTexts: ['hello world', 'draft notes'],
					ops0: [
						{ kind: 'type', suggest: true, blockIdx: 0, offset: 0, text: 'hi' },
						{ kind: 'format-toggle', blockIdx: 0, offset: 0, len: 4, mark: 'italic' }
					],
					ops1: [
						{ kind: 'delete', suggest: true, blockIdx: 1, offset: 0, count: 2 },
						{ kind: 'insert-block', suggest: true, index: 1, text: 'ok' }
					],
					ops2: [{ kind: 'split', suggest: true, blockIdx: 1, offset: 3 }],
					decisions: [{ kind: 'accept', peerIdx: 0, itemIdx: 0 }],
					finalSettle: 'acceptAll'
				})
			}
		]
	},
	model: () => true,
	reached: (h) => {
		const tags = new Set<string>();
		const allOps = [...h.ops0, ...h.ops1, ...(h.peerCount === 3 ? h.ops2 : [])];
		const kinds = new Set(allOps.map((o) => o.kind));
		if (
			h.peerCount === 3 &&
			h.duplicateUpdates &&
			(kinds.has('format-toggle') || kinds.has('propose-format')) &&
			kinds.has('split')
		) {
			tags.add('three-peer-mixed-suggest-and-format');
		}
		if (
			h.decisions.some((d) => d.kind === 'self-reject' || d.kind === 'self-reject-change') &&
			h.decisions.some((d) => d.kind === 'accept' || d.kind === 'accept-change')
		) {
			tags.add('author-self-reject-and-change-settle');
		}
		if (
			h.ops1.some((o) => o.kind === 'format-toggle') &&
			h.ops2.some((o) => o.kind === 'format-toggle') &&
			h.peerCount === 3
		) {
			tags.add('concurrent-same-offset-tiebreak');
		}
		if (h.sameAuthorTabs) tags.add('same-author-two-tabs');
		if (
			(h.ops0.some((o) => o.kind === 'format-toggle' || o.kind === 'propose-format') &&
				h.ops1.some((o) => o.kind === 'split')) ||
			(h.ops1.some((o) => o.kind === 'format-toggle' || o.kind === 'propose-format') &&
				h.ops0.some((o) => o.kind === 'split'))
		) {
			tags.add('split-inside-format');
		}
		if (h.finalSettle === 'rejectAll') tags.add('reject-all-settles-to-base');
		if (h.finalSettle === 'acceptAll') tags.add('accept-all-settles-to-doc');
		return tags;
	},
	driver: async (h, observe) => {
		const initial: JsonDoc = {
			children: h.initialTexts.map((t, i) => ({
				id: `p${i}`,
				type: 'paragraph',
				runs: [{ text: t }]
			}))
		};
		const peers: PeerHandle[] = [];
		const outboxes: { from: number; u: Uint8Array }[][] = [];
		for (let i = 0; i < h.peerCount; i++) {
			const peerUser = h.sameAuthorTabs && i === 1 ? USERS[0]! : USERS[i]!;
			const peer = createReviewPeer(initial, peerUser);
			const box: { from: number; u: Uint8Array }[] = [];
			peer.backend.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
				if (origin !== 'remote' && origin !== 'seed') {
					box.push({ from: i, u: new Uint8Array(u) });
				}
			});
			peers.push(peer);
			outboxes.push(box);
		}

		let err: string | null = null;
		let phase1Converged = false;
		let phase2Converged = false;
		let finalConverged = false;
		let baseMatchesRejectAll = false;
		let decosValid = false;
		let settledEmptyAndMatchesBase = false;
		let detail: unknown = null;

		try {
			const opLists = [h.ops0, h.ops1, h.ops2];
			for (let i = 0; i < h.peerCount; i++) {
				for (const op of opLists[i]!) applyReviewOp(peers[i]!, op);
			}
			await flushOutboxesScheduled(peers, outboxes, h.schedule1, h.duplicateUpdates);

			const c1 = checkPeersConverged(peers, 'phase1');
			phase1Converged = c1.ok;
			if (!c1.ok && !detail) detail = c1.detail;

			let decoErr: string | null = null;
			for (const p of peers) {
				decoErr ??= checkDecoBounds(p.editor, p.review);
			}
			const b1 = verifyBaseMatchesRejectAll(peers[0]!.backend, peers[0]!.review);
			if (!b1.ok && !detail) detail = { phase: 'phase1', ...b1 };

			// Phase 2: per-peer review decisions on converged pending suggestions
			for (const d of h.decisions) applyDecisionOp(peers, d);
			await flushOutboxesScheduled(peers, outboxes, h.schedule2, h.duplicateUpdates);

			const c2 = checkPeersConverged(peers, 'phase2');
			phase2Converged = c2.ok;
			if (!c2.ok && !detail) detail = c2.detail;

			for (const p of peers) {
				decoErr ??= checkDecoBounds(p.editor, p.review);
			}
			const b2 = verifyBaseMatchesRejectAll(peers[0]!.backend, peers[0]!.review);
			if (!b2.ok && !detail) detail = { phase: 'phase2', ...b2 };
			baseMatchesRejectAll = b1.ok && b2.ok;

			// Phase 3: final acceptAll / rejectAll + sync
			if (h.finalSettle === 'acceptAll') peers[0]!.review.acceptAll();
			else peers[0]!.review.rejectAll();
			await flushOutboxesScheduled(peers, outboxes, h.schedule2, false);

			const c3 = checkPeersConverged(peers, 'final');
			finalConverged = c3.ok;
			if (!c3.ok && !detail) detail = c3.detail;

			for (const p of peers) {
				decoErr ??= checkDecoBounds(p.editor, p.review);
			}
			decosValid = decoErr === null;
			if (decoErr && !detail) detail = { decoErr };

			const allEmpty = peers.every(
				(p) => p.review.changes().length === 0 && p.review.list().length === 0
			);
			const allMatchBase = peers.every(
				(p) =>
					JSON.stringify(canonicalObj(p.editor.doc.toJSON())) ===
					JSON.stringify(canonicalObj(p.review.baseJSON()))
			);
			settledEmptyAndMatchesBase = allEmpty && allMatchBase;
			if (!settledEmptyAndMatchesBase && !detail) {
				detail = {
					phase: 'final',
					allEmpty,
					allMatchBase,
					remaining: peers.map((p) => canonicalChanges(p.review.changes())),
					docs: peers.map((p) => canonicalObj(p.editor.doc.toJSON())),
					bases: peers.map((p) => canonicalObj(p.review.baseJSON()))
				};
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			for (const p of peers) {
				p.editor.destroy();
				p.backend.destroy();
			}
		}

		const allOk =
			!err &&
			phase1Converged &&
			phase2Converged &&
			finalConverged &&
			baseMatchesRejectAll &&
			decosValid &&
			settledEmptyAndMatchesBase;

		observe('review-collab', {
			err,
			phase1Converged,
			phase2Converged,
			finalConverged,
			baseMatchesRejectAll,
			decosValid,
			settledEmptyAndMatchesBase,
			...(allOk ? {} : { detail })
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, unknown> | undefined;
		if (
			o &&
			!o.err &&
			o.phase1Converged &&
			o.phase2Converged &&
			o.finalConverged &&
			o.baseMatchesRejectAll &&
			o.decosValid &&
			o.settledEmptyAndMatchesBase
		) {
			return pass;
		}
		return violation(
			'review-collab',
			`Multi-peer CRDT review invariant failed: ${JSON.stringify(o)}`,
			'review-multi-peer-convergence'
		);
	},
	calibrations: [
		{
			name: 'rejects-base-json-drift',
			law: 'review-multi-peer-convergence',
			history: { constructed: 'reject-all-settles-to-base-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), baseMatchesRejectAll: false }
				}))
		},
		{
			name: 'rejects-out-of-bounds-deco',
			law: 'review-multi-peer-convergence',
			history: { constructed: 'three-peer-mixed-suggest-and-format-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), decosValid: false }
				}))
		}
	]
});

// ── Law 2: Suggest-mode undo/redo isolation & selection safety ───────────────

type UndoStepOp =
	| { kind: 'edit-insert'; blockIdx: number; offset: number; text: string }
	| { kind: 'suggest-insert'; blockIdx: number; offset: number; text: string }
	| { kind: 'suggest-delete'; blockIdx: number; offset: number; count: number }
	| { kind: 'suggest-replace'; blockIdx: number; offset: number; count: number; text: string }
	| { kind: 'suggest-split'; blockIdx: number; offset: number }
	| { kind: 'suggest-insert-block'; index: number; text: string }
	| { kind: 'suggest-remove-block'; blockIdx: number }
	| {
			kind: 'suggest-format-toggle';
			blockIdx: number;
			offset: number;
			len: number;
			mark: 'bold' | 'italic';
	  }
	| {
			kind: 'propose-format';
			blockIdx: number;
			offset: number;
			len: number;
			mark: 'bold' | 'italic';
	  }
	| { kind: 'new-suggestion' }
	| { kind: 'undo' }
	| { kind: 'redo' }
	| { kind: 'remote-write'; suggest: boolean; blockIdx: number; text: string };

type UndoIsolationHistory = {
	readonly twoPeer: boolean;
	readonly initialTexts: readonly string[];
	readonly steps: readonly UndoStepOp[];
	readonly formatResolution: 'reject' | 'undo' | 'accept';
	readonly formatMark: 'bold' | 'italic';
};

const undoStepOpArb: fc.Arbitrary<UndoStepOp> = fc.oneof(
	fc.record({
		kind: fc.constant('edit-insert' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 12 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('suggest-insert' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 12 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('suggest-delete' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 10 }),
		count: fc.integer({ min: 1, max: 3 })
	}),
	fc.record({
		kind: fc.constant('suggest-replace' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 10 }),
		count: fc.integer({ min: 1, max: 3 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('suggest-split' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 1, max: 8 })
	}),
	fc.record({
		kind: fc.constant('suggest-insert-block' as const),
		index: fc.integer({ min: 0, max: 3 }),
		text: shortTextArb
	}),
	fc.record({
		kind: fc.constant('suggest-remove-block' as const),
		blockIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('suggest-format-toggle' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 6 }),
		len: fc.integer({ min: 1, max: 4 }),
		mark: markArb
	}),
	fc.record({
		kind: fc.constant('propose-format' as const),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		offset: fc.integer({ min: 0, max: 6 }),
		len: fc.integer({ min: 1, max: 4 }),
		mark: markArb
	}),
	fc.record({ kind: fc.constant('new-suggestion' as const) }),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) }),
	fc.record({
		kind: fc.constant('remote-write' as const),
		suggest: fc.boolean(),
		blockIdx: fc.integer({ min: 0, max: 3 }),
		text: shortTextArb
	})
);

const undoIsolationArb: fc.Arbitrary<UndoIsolationHistory> = fc.record({
	twoPeer: fc.boolean(),
	initialTexts: fc.array(fc.constantFrom('hello world', 'quick brown fox', 'alpha beta'), {
		minLength: 2,
		maxLength: 3
	}),
	steps: fc.array(undoStepOpArb, { minLength: 2, maxLength: 10 }),
	formatResolution: fc.constantFrom('reject' as const, 'undo' as const, 'accept' as const),
	formatMark: markArb
});

oracleProperty({
	id: 'review-suggest-undo-isolation',
	owns: ['src/lib/review/index.ts', 'src/lib/review/bridge.ts'],
	law: {
		statement:
			'For every single-peer or 2-peer sequence mixing edit-mode writes, suggest-mode writes, format suggestions, newSuggestion(), undo(), and redo(), newSuggestion() never creates a phantom undo step, every undo()/redo() leaves a valid repaired selection without throwing, rejecting or undoing a format suggestion never alters document marks, and accepting a format suggestion applies the proposed marks and settles the format change.',
		authority:
			'Phase 3 v9.4.0 CRDT Review undo/redo isolation & format suggestion contract (`src/lib/review/bridge.ts`, `src/lib/review/index.ts`).',
		limits: 'Tests single-peer and 2-peer sequences with sealed undo capture boundaries.'
	},
	histories: {
		arbitrary: undoIsolationArb,
		runs: 40,
		fixedSeeds: [9402, -207623706],
		bases: 2,
		states: [
			'phantom-undo-guard',
			'format-reject-preserves-marks',
			'format-undo-preserves-marks',
			'format-accept-applies-marks',
			'two-peer-undo-convergence',
			'same-text-replace-format-sync'
		],
		constructed: [
			{
				name: 'phantom-undo-guard-seq',
				enters: ['phantom-undo-guard', 'format-reject-preserves-marks'],
				build: (): UndoIsolationHistory => ({
					twoPeer: false,
					initialTexts: ['hello world', 'quick brown fox'],
					steps: [
						{ kind: 'new-suggestion' },
						{ kind: 'suggest-insert', blockIdx: 0, offset: 0, text: 'hi' },
						{ kind: 'new-suggestion' },
						{ kind: 'undo' },
						{ kind: 'redo' }
					],
					formatResolution: 'reject',
					formatMark: 'bold'
				})
			},
			{
				name: 'format-undo-preserves-marks-seq',
				enters: ['format-undo-preserves-marks'],
				build: (): UndoIsolationHistory => ({
					twoPeer: false,
					initialTexts: ['hello world', 'quick brown fox'],
					steps: [
						{ kind: 'suggest-format-toggle', blockIdx: 0, offset: 0, len: 4, mark: 'bold' },
						{ kind: 'undo' },
						{ kind: 'propose-format', blockIdx: 1, offset: 0, len: 4, mark: 'italic' },
						{ kind: 'undo' },
						{ kind: 'redo' }
					],
					formatResolution: 'undo',
					formatMark: 'italic'
				})
			},
			{
				name: 'format-accept-applies-marks-seq',
				enters: ['format-accept-applies-marks', 'two-peer-undo-convergence'],
				build: (): UndoIsolationHistory => ({
					twoPeer: true,
					initialTexts: ['hello world', 'quick brown fox'],
					steps: [
						{ kind: 'edit-insert', blockIdx: 0, offset: 0, text: 'a' },
						{ kind: 'suggest-insert', blockIdx: 0, offset: 2, text: 'hi' },
						{ kind: 'remote-write', suggest: true, blockIdx: 1, text: 'xy' },
						{ kind: 'suggest-split', blockIdx: 1, offset: 3 },
						{ kind: 'undo' },
						{ kind: 'undo' },
						{ kind: 'redo' }
					],
					formatResolution: 'accept',
					formatMark: 'bold'
				})
			},
			{
				name: 'same-text-replace-format-sync-seq',
				enters: ['same-text-replace-format-sync'],
				build: (): UndoIsolationHistory => ({
					twoPeer: true,
					initialTexts: ['hello world', 'quick brown fox'],
					steps: [
						{ kind: 'suggest-insert-block', index: 0, text: 'a' },
						{ kind: 'propose-format', blockIdx: 0, offset: 0, len: 1, mark: 'bold' },
						{ kind: 'suggest-delete', blockIdx: 1, offset: 0, count: 1 },
						{ kind: 'suggest-replace', blockIdx: 0, offset: 0, count: 1, text: 'a' }
					],
					formatResolution: 'reject',
					formatMark: 'bold'
				})
			}
		]
	},
	model: () => true,
	reached: (h) => {
		const tags = new Set<string>();
		if (h.steps.some((s) => s.kind === 'new-suggestion')) tags.add('phantom-undo-guard');
		if (h.formatResolution === 'reject') tags.add('format-reject-preserves-marks');
		if (h.formatResolution === 'undo') tags.add('format-undo-preserves-marks');
		if (h.formatResolution === 'accept') tags.add('format-accept-applies-marks');
		if (h.twoPeer && h.steps.some((s) => s.kind === 'undo')) tags.add('two-peer-undo-convergence');
		if (
			h.twoPeer &&
			h.steps.some((s) => s.kind === 'suggest-insert-block') &&
			h.steps.some((s) => s.kind === 'propose-format') &&
			h.steps.some((s) => s.kind === 'suggest-replace')
		) {
			tags.add('same-text-replace-format-sync');
		}
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: h.initialTexts.map((t, i) => ({
				id: `u${i}`,
				type: 'paragraph',
				runs: [{ text: t }]
			}))
		};
		const peerA = createReviewPeer(initial, USERS[0]!);
		const peerB = h.twoPeer ? createReviewPeer(initial, USERS[1]!) : null;
		const sync = () => {
			if (!peerB) return;
			const uA = peerA.backend.encodeState();
			const uB = peerB.backend.encodeState();
			peerA.backend.applyUpdate(uB, 'remote');
			peerB.backend.applyUpdate(uA, 'remote');
		};

		let err: string | null = null;
		let noPhantomUndo = true;
		let selectionValid = true;
		let formatInvariantOk = true;
		let converged = true;
		let detail: unknown = null;

		try {
			// Invariant check 1: fresh newSuggestion() never creates a phantom undo step
			const beforeFresh = peerA.backend.canUndo();
			peerA.review.newSuggestion({ label: 'fresh' });
			if (beforeFresh !== peerA.backend.canUndo() || peerA.backend.canUndo()) {
				noPhantomUndo = false;
				detail = { reason: 'fresh-newSuggestion-created-undo', canUndo: peerA.backend.canUndo() };
			}

			// Invariant check 2: dedicated format suggestion lifecycle on seed block u0 [0, 4)
			const marksBeforeFmt = marksSnapshot(peerA.editor.doc);
			const fid = peerA.review.proposeFormat('u0', 0, 4, { [h.formatMark]: true });
			const marksWhilePending = marksSnapshot(peerA.editor.doc);
			if (!fid || marksBeforeFmt !== marksWhilePending) {
				formatInvariantOk = false;
				detail = { reason: 'format-propose-mutated-marks-while-pending', fid };
			} else {
				const pendingFmt = peerA.review.changes().find((c) => c.formatId === fid);
				if (!pendingFmt) {
					formatInvariantOk = false;
					detail = { reason: 'format-change-missing-after-propose', fid };
				} else if (h.formatResolution === 'reject') {
					peerA.review.rejectChange(pendingFmt);
					const afterMarks = marksSnapshot(peerA.editor.doc);
					const stillPending = peerA.review.changes().some((c) => c.formatId === fid);
					if (afterMarks !== marksBeforeFmt || stillPending) {
						formatInvariantOk = false;
						detail = { reason: 'format-reject-failed', stillPending };
					}
				} else if (h.formatResolution === 'undo') {
					peerA.editor.undo();
					const afterMarks = marksSnapshot(peerA.editor.doc);
					const stillPending = peerA.review.changes().some((c) => c.formatId === fid);
					if (afterMarks !== marksBeforeFmt || stillPending) {
						formatInvariantOk = false;
						detail = { reason: 'format-undo-failed', stillPending };
					}
				} else {
					peerA.review.acceptChange(pendingFmt);
					const stillPending = peerA.review.changes().some((c) => c.formatId === fid);
					const applied = hasMarkOnRange(peerA.editor.doc, 'u0', 0, 4, h.formatMark);
					if (stillPending || !applied) {
						formatInvariantOk = false;
						detail = { reason: 'format-accept-failed', stillPending, applied };
					}
				}
			}

			// Run generated mixed edit/suggest/format/undo/redo steps
			for (const step of h.steps) {
				const ord = peerA.editor.doc.order();
				const pick = (idx: number): BlockId | null =>
					ord.length ? ord[Math.abs(idx) % ord.length]! : null;

				switch (step.kind) {
					case 'edit-insert':
						applyReviewOp(peerA, {
							kind: 'type',
							suggest: false,
							blockIdx: step.blockIdx,
							offset: step.offset,
							text: step.text
						});
						break;
					case 'suggest-insert':
						applyReviewOp(peerA, {
							kind: 'type',
							suggest: true,
							blockIdx: step.blockIdx,
							offset: step.offset,
							text: step.text
						});
						break;
					case 'suggest-delete':
						applyReviewOp(peerA, {
							kind: 'delete',
							suggest: true,
							blockIdx: step.blockIdx,
							offset: step.offset,
							count: step.count
						});
						break;
					case 'suggest-replace':
						applyReviewOp(peerA, {
							kind: 'replace',
							suggest: true,
							blockIdx: step.blockIdx,
							offset: step.offset,
							count: step.count,
							text: step.text
						});
						break;
					case 'suggest-split':
						applyReviewOp(peerA, {
							kind: 'split',
							suggest: true,
							blockIdx: step.blockIdx,
							offset: step.offset
						});
						break;
					case 'suggest-insert-block':
						applyReviewOp(peerA, {
							kind: 'insert-block',
							suggest: true,
							index: step.index,
							text: step.text
						});
						break;
					case 'suggest-remove-block':
						applyReviewOp(peerA, {
							kind: 'remove-block',
							suggest: true,
							blockIdx: step.blockIdx
						});
						break;
					case 'suggest-format-toggle': {
						const id = pick(step.blockIdx);
						const len = id ? peerA.editor.doc.lengthOf(id) : 0;
						if (
							id &&
							len > 0 &&
							!peerA.review.changesIn(id).some((c) => c.kind === 'block' || c.kind === 'split')
						) {
							const before = marksSnapshot(peerA.editor.doc);
							const fmtCountBefore = peerA.review
								.changes()
								.filter((c) => c.kind === 'format').length;
							applyReviewOp(peerA, {
								kind: 'format-toggle',
								blockIdx: step.blockIdx,
								offset: step.offset,
								len: step.len,
								mark: step.mark
							});
							const fmtCountAfter = peerA.review
								.changes()
								.filter((c) => c.kind === 'format').length;
							if (marksSnapshot(peerA.editor.doc) !== before || fmtCountAfter === fmtCountBefore) {
								formatInvariantOk = false;
								detail ??= {
									reason: 'suggest-format-toggle-invariant-failed',
									id,
									fmtCountBefore,
									fmtCountAfter
								};
							}
						}
						break;
					}
					case 'propose-format': {
						const before = marksSnapshot(peerA.editor.doc);
						applyReviewOp(peerA, step);
						if (marksSnapshot(peerA.editor.doc) !== before) {
							formatInvariantOk = false;
							detail ??= { reason: 'propose-format-mutated-doc-marks' };
						}
						break;
					}
					case 'new-suggestion': {
						const hadUndo = peerA.backend.canUndo();
						peerA.review.newSuggestion({ label: 'step' });
						if (!hadUndo && peerA.backend.canUndo()) {
							noPhantomUndo = false;
							detail ??= { reason: 'mid-history-newSuggestion-created-undo' };
						}
						break;
					}
					case 'undo': {
						peerA.editor.undo();
						break;
					}
					case 'redo': {
						peerA.editor.redo();
						break;
					}
					case 'remote-write': {
						if (peerB) {
							sync();
							applyReviewOp(peerB, {
								kind: 'type',
								suggest: step.suggest,
								blockIdx: step.blockIdx,
								offset: 0,
								text: step.text
							});
							sync();
						}
						break;
					}
				}

				const selErrA = checkSelectionValid(peerA.editor);
				if (selErrA) {
					selectionValid = false;
					detail ??= { reason: 'selection-invalid-peerA', step: step.kind, selErrA };
				}
				if (peerB) {
					const selErrB = checkSelectionValid(peerB.editor);
					if (selErrB) {
						selectionValid = false;
						detail ??= { reason: 'selection-invalid-peerB', step: step.kind, selErrB };
					}
				}
			}

			if (peerB) {
				sync();
				const c = checkPeersConverged([peerA, peerB], 'undo-final');
				converged = c.ok;
				if (!c.ok && !detail) detail = c.detail;
			}
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			peerA.editor.destroy();
			peerA.backend.destroy();
			if (peerB) {
				peerB.editor.destroy();
				peerB.backend.destroy();
			}
		}

		const ok = !err && noPhantomUndo && selectionValid && formatInvariantOk && converged;
		observe('undo-isolation', {
			err,
			noPhantomUndo,
			selectionValid,
			formatInvariantOk,
			converged,
			...(ok ? {} : { detail })
		});
	},
	check: (_h, observations) => {
		const o = observations[0]?.value as Record<string, unknown> | undefined;
		if (o && !o.err && o.noPhantomUndo && o.selectionValid && o.formatInvariantOk && o.converged) {
			return pass;
		}
		return violation(
			'undo-isolation',
			`Suggest-mode undo/redo invariant failed: ${JSON.stringify(o)}`,
			'review-suggest-undo-isolation'
		);
	},
	calibrations: [
		{
			name: 'rejects-phantom-undo-step',
			law: 'review-suggest-undo-isolation',
			history: { constructed: 'phantom-undo-guard-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), noPhantomUndo: false }
				}))
		},
		{
			name: 'rejects-format-mark-leak',
			law: 'review-suggest-undo-isolation',
			history: { constructed: 'format-undo-preserves-marks-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), formatInvariantOk: false }
				}))
		}
	]
});

// ── Law 3a: Room access state machine (`applyRoomAccess`) ────────────────────

const roomAccessArb: fc.Arbitrary<RoomAccess> = fc.constantFrom(
	'write' as const,
	'suggest' as const,
	'comment' as const,
	'read' as const
);

type AccessHistory = {
	readonly hasReview: boolean;
	readonly passExplicitReviewNull: boolean;
	readonly hasComments: boolean;
	readonly forceReadonly: boolean;
	readonly initialAccess: RoomAccess;
	readonly transitions: readonly RoomAccess[];
	readonly postUnsubAccess: RoomAccess;
};

const accessHistoryArb: fc.Arbitrary<AccessHistory> = fc.record({
	hasReview: fc.boolean(),
	passExplicitReviewNull: fc.boolean(),
	hasComments: fc.boolean(),
	forceReadonly: fc.boolean(),
	initialAccess: roomAccessArb,
	transitions: fc.array(roomAccessArb, { minLength: 1, maxLength: 6 }),
	postUnsubAccess: roomAccessArb
});

type AccessStepSnap = {
	readonly readonly: boolean;
	readonly reviewMode: 'edit' | 'suggest' | null;
	readonly canComment: boolean | null;
};

type AccessModelResult = {
	readonly err: string | null;
	readonly steps: readonly AccessStepSnap[];
	readonly onAccessCalls: readonly RoomAccess[];
	readonly afterUnsub: AccessStepSnap;
	readonly warnCount: number;
};

const runAccessModel = (h: AccessHistory): AccessModelResult => {
	const effectiveReview = h.hasReview && !h.passExplicitReviewNull;
	let reviewMode: 'edit' | 'suggest' | null = h.hasReview ? 'edit' : null;
	let readonly = false;
	let canComment: boolean | null = h.hasComments ? true : null;
	let warned = false;

	const steps: AccessStepSnap[] = [];
	const onAccessCalls: RoomAccess[] = [];
	const apply = (a: RoomAccess) => {
		if (h.forceReadonly) {
			readonly = true;
		} else if (a === 'write') {
			readonly = false;
			if (effectiveReview) reviewMode = 'edit';
		} else if (a === 'suggest') {
			if (effectiveReview) {
				readonly = false;
				reviewMode = 'suggest';
			} else {
				readonly = true;
				warned = true;
			}
		} else {
			readonly = true;
		}
		if (h.hasComments) canComment = a !== 'read';
		onAccessCalls.push(a);
		steps.push({ readonly, reviewMode, canComment });
	};

	apply(h.initialAccess);
	for (const t of h.transitions) apply(t);
	return {
		err: null,
		steps,
		onAccessCalls,
		afterUnsub: { readonly, reviewMode, canComment },
		warnCount: warned ? 1 : 0
	};
};

const makeMockSync = (initial: RoomAccess) => {
	let cur = initial;
	const listeners = new Set<(a: RoomAccess) => void>();
	return {
		get access() {
			return cur;
		},
		onAccess(fn: (a: RoomAccess) => void) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		emit(next: RoomAccess) {
			cur = next;
			for (const fn of [...listeners]) fn(next);
		}
	};
};

oracleProperty({
	id: 'review-room-access-state-machine',
	owns: ['src/lib/crdt/v9/sync.ts#applyRoomAccess'],
	law: {
		statement:
			'For every sequence of room access transitions (write, suggest, comment, read) with or without reviewPlugin, comments controller, and readonly override, applyRoomAccess fails closed on suggest without reviewPlugin, unlocks and enters suggest mode when reviewPlugin is present, locks editor.readonly on comment and read while setting comments.canComment to true on comment and false on read, and stops updating after unsubscribe.',
		authority: 'Phase 3 v9.4.0 room access enforcement contract (`src/lib/crdt/v9/sync.ts`).',
		limits: 'Drives applyRoomAccess with an in-memory SyncHandle access emitter.'
	},
	histories: {
		arbitrary: accessHistoryArb,
		runs: 60,
		fixedSeeds: [9403],
		bases: 2,
		states: [
			'suggest-fails-closed-without-review',
			'suggest-unlocks-with-review',
			'comment-locks-editor-allows-comment',
			'read-locks-editor-denies-comment',
			'force-readonly-overrides-all'
		],
		constructed: [
			{
				name: 'suggest-fails-closed-without-review-seq',
				enters: ['suggest-fails-closed-without-review'],
				build: (): AccessHistory => ({
					hasReview: false,
					passExplicitReviewNull: false,
					hasComments: true,
					forceReadonly: false,
					initialAccess: 'write',
					transitions: ['suggest', 'comment', 'read', 'write'],
					postUnsubAccess: 'read'
				})
			},
			{
				name: 'suggest-unlocks-with-review-seq',
				enters: [
					'suggest-unlocks-with-review',
					'comment-locks-editor-allows-comment',
					'read-locks-editor-denies-comment'
				],
				build: (): AccessHistory => ({
					hasReview: true,
					passExplicitReviewNull: false,
					hasComments: true,
					forceReadonly: false,
					initialAccess: 'read',
					transitions: ['comment', 'suggest', 'write', 'suggest', 'read'],
					postUnsubAccess: 'write'
				})
			},
			{
				name: 'force-readonly-overrides-all-seq',
				enters: ['force-readonly-overrides-all'],
				build: (): AccessHistory => ({
					hasReview: true,
					passExplicitReviewNull: false,
					hasComments: true,
					forceReadonly: true,
					initialAccess: 'write',
					transitions: ['suggest', 'comment', 'read'],
					postUnsubAccess: 'write'
				})
			},
			{
				name: 'explicit-null-review-fails-closed-seq',
				enters: ['suggest-fails-closed-without-review'],
				build: (): AccessHistory => ({
					hasReview: true,
					passExplicitReviewNull: true,
					hasComments: true,
					forceReadonly: false,
					initialAccess: 'suggest',
					transitions: ['write', 'suggest'],
					postUnsubAccess: 'read'
				})
			}
		]
	},
	model: (h) => runAccessModel(h),
	reached: (h) => {
		const tags = new Set<string>();
		const all = [h.initialAccess, ...h.transitions];
		const effReview = h.hasReview && !h.passExplicitReviewNull;
		if (!h.forceReadonly && !effReview && all.includes('suggest'))
			tags.add('suggest-fails-closed-without-review');
		if (!h.forceReadonly && effReview && all.includes('suggest'))
			tags.add('suggest-unlocks-with-review');
		if (h.hasComments && all.includes('comment')) tags.add('comment-locks-editor-allows-comment');
		if (h.hasComments && all.includes('read')) tags.add('read-locks-editor-denies-comment');
		if (h.forceReadonly && (all.includes('write') || all.includes('suggest')))
			tags.add('force-readonly-overrides-all');
		return tags;
	},
	driver: (h, observe) => {
		const initial: JsonDoc = {
			children: [{ id: 'a0', type: 'paragraph', runs: [{ text: 'access test' }] }]
		};
		const backend = createCrdtBackend({ initial });
		const plugins = [
			richTextPlugin(),
			commentsPlugin(),
			...(h.hasReview ? [reviewPlugin({ backend, user: USERS[0]! })] : [])
		];
		const editor = createEditor({ backend, plugins });
		const review = getReviewController(editor);
		const client = h.hasComments
			? createMemoryCommentsClient({ user: 'ada', now: () => 1000 })
			: undefined;
		const comments: CommentsController | undefined = h.hasComments
			? createCommentsController(editor, { client, me: { id: 'ada', name: 'Ada' } })
			: undefined;
		const sync = makeMockSync(h.initialAccess);
		const onAccessCalls: RoomAccess[] = [];
		const steps: AccessStepSnap[] = [];
		const snap = (): AccessStepSnap => ({
			readonly: editor.readonly,
			reviewMode: review ? review.mode : null,
			canComment: comments ? comments.canComment : null
		});

		const origWarn = console.warn;
		let warnCount = 0;
		let err: string | null = null;
		let afterUnsub: AccessStepSnap = snap();
		console.warn = () => {
			warnCount++;
		};
		try {
			const unsub = applyRoomAccess(editor, sync, {
				...(h.passExplicitReviewNull ? { review: null } : {}),
				...(h.forceReadonly ? { readonly: true } : {}),
				onAccess: (a) => onAccessCalls.push(a)
			});
			steps.push(snap());
			for (const t of h.transitions) {
				sync.emit(t);
				steps.push(snap());
			}
			unsub();
			sync.emit(h.postUnsubAccess);
			afterUnsub = snap();
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			console.warn = origWarn;
			comments?.destroy();
			editor.destroy();
			backend.destroy();
		}
		observe('access-trace', { err, steps, onAccessCalls, afterUnsub, warnCount });
	},
	check: (h, observations) => {
		const expected = runAccessModel(h);
		const actual = observations[0]?.value;
		return differs('access-trace', 'review-room-access-state-machine', actual, expected) ?? pass;
	},
	calibrations: [
		{
			name: 'rejects-suggest-unlocked-without-review',
			law: 'review-room-access-state-machine',
			history: { constructed: 'suggest-fails-closed-without-review-seq' },
			corrupt: (trace) =>
				trace.map((obs) => {
					const val = obs.value as AccessModelResult;
					return {
						...obs,
						value: {
							...val,
							steps: val.steps.map((s, idx) => (idx === 1 ? { ...s, readonly: false } : s))
						}
					};
				})
		}
	]
});

// ── Law 3b: Live CRDT comments convergence & mark cleanup ────────────────────

type CommentOp =
	| { kind: 'add'; peer: 0 | 1; from: number; len: number; body: string }
	| { kind: 'reply'; peer: 0 | 1; threadIdx: number; body: string }
	| { kind: 'resolve'; peer: 0 | 1; threadIdx: number }
	| { kind: 'reopen'; peer: 0 | 1; threadIdx: number }
	| { kind: 'remove'; peer: 0 | 1; threadIdx: number }
	| { kind: 'set-access'; peer: 0 | 1; access: RoomAccess };

type LiveCommentsHistory = {
	readonly initialText: string;
	readonly ops: readonly CommentOp[];
};

const commentBodyArb = fc.constantFrom('looks good', 'fix typo', 'please check', 'done');

const commentOpArb: fc.Arbitrary<CommentOp> = fc.oneof(
	fc.record({
		kind: fc.constant('add' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		from: fc.integer({ min: 0, max: 14 }),
		len: fc.integer({ min: 1, max: 5 }),
		body: commentBodyArb
	}),
	fc.record({
		kind: fc.constant('reply' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		threadIdx: fc.integer({ min: 0, max: 3 }),
		body: commentBodyArb
	}),
	fc.record({
		kind: fc.constant('resolve' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		threadIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('reopen' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		threadIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('remove' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		threadIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({
		kind: fc.constant('set-access' as const),
		peer: fc.constantFrom(0 as const, 1 as const),
		access: roomAccessArb
	})
);

const liveCommentsArb: fc.Arbitrary<LiveCommentsHistory> = fc.record({
	initialText: fc.constantFrom('hello world quick brown fox', 'the quick brown fox jumps over'),
	ops: fc.array(commentOpArb, { minLength: 2, maxLength: 10 })
});

type ModelThread = {
	readonly id: string;
	readonly quote: string;
	readonly authorId: string;
	resolved: boolean;
	readonly replies: { readonly authorId: string; readonly body: string }[];
};

type CanonicalThread = {
	readonly id: string;
	readonly quote: string;
	readonly authorId: string;
	readonly resolved: boolean;
	readonly replies: readonly { readonly authorId: string; readonly body: string }[];
};

const canonicalThreads = (ctrl: CommentsController): CanonicalThread[] =>
	ctrl
		.threads()
		.map((t) => ({
			id: t.id,
			quote: t.quote,
			authorId: t.createdBy,
			resolved: t.resolved !== null,
			replies: t.comments.map((m) => ({ authorId: m.author, body: m.body }))
		}))
		.sort((a, b) => a.id.localeCompare(b.id));

const runCommentsModel = (
	h: LiveCommentsHistory
): {
	readonly threads: readonly CanonicalThread[];
	readonly expectedMarks: readonly string[];
	readonly deletedIds: readonly string[];
} => {
	const access: [RoomAccess, RoomAccess] = ['write', 'write'];
	const threads = new Map<string, ModelThread>();
	const markedIds = new Set<string>();
	const deletedIds = new Set<string>();
	const idsInOrder: string[] = [];
	const peerIds: readonly [string, string] = ['ada', 'sam'];
	let nextSeq = 0;

	const liveList = () => idsInOrder.filter((id) => threads.has(id));

	for (const op of h.ops) {
		if (op.kind === 'set-access') {
			access[op.peer] = op.access;
			continue;
		}
		if (access[op.peer] === 'read') continue;
		const actor = peerIds[op.peer];
		switch (op.kind) {
			case 'add': {
				const max = h.initialText.length;
				const from = Math.min(op.from, max - 1);
				const to = Math.min(from + op.len, max);
				if (to <= from) break;
				const quote = h.initialText.slice(from, to).replace(/\s+/gu, ' ').trim();
				if (!quote) break;
				const id = `th_${++nextSeq}`;
				idsInOrder.push(id);
				threads.set(id, {
					id,
					quote,
					authorId: actor,
					resolved: false,
					replies: [{ authorId: actor, body: op.body }]
				});
				if (access[op.peer] === 'write') markedIds.add(id);
				break;
			}
			case 'reply': {
				const list = liveList();
				if (!list.length) break;
				const t = threads.get(list[op.threadIdx % list.length]!)!;
				t.replies.push({ authorId: actor, body: op.body });
				break;
			}
			case 'resolve': {
				const list = liveList();
				if (!list.length) break;
				const t = threads.get(list[op.threadIdx % list.length]!)!;
				t.resolved = true;
				break;
			}
			case 'reopen': {
				const list = liveList();
				if (!list.length) break;
				const t = threads.get(list[op.threadIdx % list.length]!)!;
				t.resolved = false;
				break;
			}
			case 'remove': {
				const list = liveList();
				if (!list.length) break;
				const id = list[op.threadIdx % list.length]!;
				threads.delete(id);
				deletedIds.add(id);
				// In memory client, removeAnchors runs on the last attached doc (peer 1) when writable.
				if (access[1] === 'write') markedIds.delete(id);
				break;
			}
		}
	}

	const canonical: CanonicalThread[] = [...threads.values()]
		.map((t) => ({
			id: t.id,
			quote: t.quote,
			authorId: t.authorId,
			resolved: t.resolved,
			replies: [...t.replies]
		}))
		.sort((a, b) => a.id.localeCompare(b.id));

	return {
		threads: canonical,
		expectedMarks: [...markedIds].sort(),
		deletedIds: [...deletedIds].sort()
	};
};

oracleProperty({
	id: 'comments-live-crdt-convergence',
	owns: ['src/lib/plugins/comments.ts#createCommentsController'],
	law: {
		statement:
			'For every 2-peer sequence of live comment operations (addThread, reply, resolve, reopen, removeThread) and room access changes over a shared createMemoryCommentsClient, both peers converge on threads, replies, and resolved states matching the independent model, reject mutations in read access, and remove comment:<id> marks from the synced CRDT document when a thread is deleted.',
		authority:
			'Phase 3 v9.4.0 live CRDT comments & room access contract (`src/lib/plugins/comments.ts`).',
		limits:
			'Uses createMemoryCommentsClient with a deterministic virtual clock and synchronous CRDT state sync between two peers.'
	},
	histories: {
		arbitrary: liveCommentsArb,
		runs: 40,
		fixedSeeds: [9404],
		bases: 2,
		states: [
			'two-peer-reply-resolve-reopen',
			'delete-clears-comment-marks',
			'read-access-blocks-mutations'
		],
		constructed: [
			{
				name: 'two-peer-reply-resolve-reopen-seq',
				enters: ['two-peer-reply-resolve-reopen'],
				build: (): LiveCommentsHistory => ({
					initialText: 'hello world quick brown fox',
					ops: [
						{ kind: 'add', peer: 0, from: 0, len: 5, body: 'looks good' },
						{ kind: 'reply', peer: 1, threadIdx: 0, body: 'please check' },
						{ kind: 'resolve', peer: 1, threadIdx: 0 },
						{ kind: 'reopen', peer: 0, threadIdx: 0 },
						{ kind: 'reply', peer: 0, threadIdx: 0, body: 'done' }
					]
				})
			},
			{
				name: 'delete-clears-comment-marks-seq',
				enters: ['delete-clears-comment-marks'],
				build: (): LiveCommentsHistory => ({
					initialText: 'hello world quick brown fox',
					ops: [
						{ kind: 'add', peer: 0, from: 0, len: 5, body: 'looks good' },
						{ kind: 'add', peer: 1, from: 6, len: 5, body: 'fix typo' },
						{ kind: 'remove', peer: 0, threadIdx: 0 }
					]
				})
			},
			{
				name: 'read-access-blocks-mutations-seq',
				enters: ['read-access-blocks-mutations'],
				build: (): LiveCommentsHistory => ({
					initialText: 'hello world quick brown fox',
					ops: [
						{ kind: 'add', peer: 0, from: 0, len: 5, body: 'looks good' },
						{ kind: 'set-access', peer: 1, access: 'read' },
						{ kind: 'add', peer: 1, from: 6, len: 5, body: 'fix typo' },
						{ kind: 'reply', peer: 1, threadIdx: 0, body: 'please check' },
						{ kind: 'resolve', peer: 1, threadIdx: 0 },
						{ kind: 'remove', peer: 1, threadIdx: 0 },
						{ kind: 'set-access', peer: 1, access: 'comment' },
						{ kind: 'reply', peer: 1, threadIdx: 0, body: 'done' }
					]
				})
			}
		]
	},
	model: (h) => runCommentsModel(h),
	reached: (h) => {
		const tags = new Set<string>();
		const kinds = new Set(h.ops.map((o) => o.kind));
		if (kinds.has('add') && kinds.has('reply') && kinds.has('resolve') && kinds.has('reopen')) {
			tags.add('two-peer-reply-resolve-reopen');
		}
		if (kinds.has('add') && kinds.has('remove')) tags.add('delete-clears-comment-marks');
		if (h.ops.some((o) => o.kind === 'set-access' && o.access === 'read')) {
			tags.add('read-access-blocks-mutations');
		}
		return tags;
	},
	driver: async (h, observe) => {
		const initial: JsonDoc = {
			children: [{ id: 'c0', type: 'paragraph', runs: [{ text: h.initialText }] }]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), commentsPlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), commentsPlugin()] });
		const clientA = createMemoryCommentsClient({
			user: 'ada',
			moderator: true,
			now: () => 1000
		});
		const clientB = clientA.as('sam', { moderator: true });
		const cA = createCommentsController(eA, {
			client: clientA,
			me: { id: 'ada', name: 'Ada' },
			displayName: (id) => (id === 'ada' ? 'Ada' : 'Sam')
		});
		const cB = createCommentsController(eB, {
			client: clientB,
			me: { id: 'sam', name: 'Sam' },
			displayName: (id) => (id === 'ada' ? 'Ada' : 'Sam')
		});
		const syncA = makeMockSync('write');
		const syncB = makeMockSync('write');
		const origWarn = console.warn;
		console.warn = () => {};
		const unsubA = applyRoomAccess(eA, syncA);
		const unsubB = applyRoomAccess(eB, syncB);

		const syncDocs = () => {
			const uA = bA.encodeState();
			const uB = bB.encodeState();
			bA.applyUpdate(uB, 'remote');
			bB.applyUpdate(uA, 'remote');
		};

		const editors = [eA, eB] as const;
		const ctrls = [cA, cB] as const;
		const syncs = [syncA, syncB] as const;
		const idsInOrder: string[] = [];
		let nextSeq = 0;
		let readGuardFailed = false;

		let err: string | null = null;
		let threadsA: CanonicalThread[] = [];
		let threadsB: CanonicalThread[] = [];
		let marksA: string[] = [];
		let marksB: string[] = [];

		try {
			await flushMicrotasks();
			for (const op of h.ops) {
				if (op.kind === 'set-access') {
					syncs[op.peer].emit(op.access);
					continue;
				}
				const ctrl = ctrls[op.peer];
				const ed = editors[op.peer];
				const isRead = syncs[op.peer].access === 'read';
				const liveIds = idsInOrder.filter((id) => ctrl.getThread(id) !== undefined);

				switch (op.kind) {
					case 'add': {
						const max = ed.doc.lengthOf('c0');
						const from = Math.min(op.from, max - 1);
						const to = Math.min(from + op.len, max);
						if (to <= from) break;
						const quote = ed.doc.textOf('c0').slice(from, to).replace(/\s+/gu, ' ').trim();
						if (!quote) break;
						const sel = rangeSelection(point('c0', from), point('c0', to));
						const id = isRead ? `denied_${nextSeq + 1}` : `th_${++nextSeq}`;
						const added = ctrl.addThread(op.body, { id, selection: sel });
						if (isRead) {
							if (added !== null) readGuardFailed = true;
						} else if (added) {
							idsInOrder.push(id);
						}
						break;
					}
					case 'reply': {
						if (!liveIds.length) break;
						const tid = liveIds[op.threadIdx % liveIds.length]!;
						const res = ctrl.reply(tid, op.body);
						if (isRead && res !== null) readGuardFailed = true;
						break;
					}
					case 'resolve': {
						if (!liveIds.length) break;
						const tid = liveIds[op.threadIdx % liveIds.length]!;
						const res = ctrl.resolve(tid, true);
						if (isRead && res) readGuardFailed = true;
						break;
					}
					case 'reopen': {
						if (!liveIds.length) break;
						const tid = liveIds[op.threadIdx % liveIds.length]!;
						const res = ctrl.resolve(tid, false);
						if (isRead && res) readGuardFailed = true;
						break;
					}
					case 'remove': {
						if (!liveIds.length) break;
						const tid = liveIds[op.threadIdx % liveIds.length]!;
						const res = ctrl.removeThread(tid);
						if (isRead && res) readGuardFailed = true;
						break;
					}
				}
				await flushMicrotasks();
				syncDocs();
			}
			await flushMicrotasks();
			syncDocs();

			threadsA = canonicalThreads(cA);
			threadsB = canonicalThreads(cB);
			marksA = collectCommentMarks(eA.doc);
			marksB = collectCommentMarks(eB.doc);
		} catch (e) {
			err = e instanceof Error ? e.message : String(e);
		} finally {
			console.warn = origWarn;
			unsubA();
			unsubB();
			cA.destroy();
			cB.destroy();
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}

		observe('comments-result', {
			err,
			readGuardFailed,
			threadsA,
			threadsB,
			marksA,
			marksB
		});
	},
	check: (h, observations) => {
		const expected = runCommentsModel(h);
		const actual = observations[0]?.value as
			| {
					err: string | null;
					readGuardFailed: boolean;
					threadsA: CanonicalThread[];
					threadsB: CanonicalThread[];
					marksA: string[];
					marksB: string[];
			  }
			| undefined;
		if (!actual) {
			return violation('comments-result', 'missing observation', 'comments-live-crdt-convergence');
		}
		if (actual.err) {
			return violation(
				'comments-result',
				`live comments threw: ${actual.err}`,
				'comments-live-crdt-convergence'
			);
		}
		if (actual.readGuardFailed) {
			return violation(
				'comments-result',
				'comment mutation succeeded under read access',
				'comments-live-crdt-convergence'
			);
		}
		const peerDiff = differs(
			'comments-result',
			'comments-live-crdt-convergence',
			actual.threadsA,
			actual.threadsB
		);
		if (peerDiff) return peerDiff;
		const normQuotes = (list: readonly CanonicalThread[]) =>
			list.map((t) => ({ ...t, quote: t.quote.replace(/\s+/gu, ' ').trim() }));
		const modelDiff = differs(
			'comments-result',
			'comments-live-crdt-convergence',
			normQuotes(actual.threadsA),
			expected.threads
		);
		if (modelDiff) return modelDiff;
		const markPeerDiff = differs(
			'comments-result',
			'comments-live-crdt-convergence',
			actual.marksA,
			actual.marksB
		);
		if (markPeerDiff) return markPeerDiff;
		const markModelDiff = differs(
			'comments-result',
			'comments-live-crdt-convergence',
			actual.marksA,
			expected.expectedMarks
		);
		if (markModelDiff) return markModelDiff;
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-stale-comment-mark-after-delete',
			law: 'comments-live-crdt-convergence',
			history: { constructed: 'delete-clears-comment-marks-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						marksA: ['th_1', 'th_2'],
						marksB: ['th_1', 'th_2']
					}
				}))
		},
		{
			name: 'rejects-read-access-mutation',
			law: 'comments-live-crdt-convergence',
			history: { constructed: 'read-access-blocks-mutations-seq' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: { ...(obs.value as Record<string, unknown>), readGuardFailed: true }
				}))
		}
	]
});
