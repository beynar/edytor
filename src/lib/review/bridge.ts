import {
	ACTOR_PREFIX,
	CLIENT_PREFIX,
	profileOf,
	sanitizeProfile
} from '../crdt/attribution/attribution.js';
import { keySegment, type DataPatch } from '../crdt/data.js';
import { effectOf } from '../crdt/doc/plan.js';
import type { DocSuggest, SuggestionRecord } from '../crdt/doc/suggest.js';
import type { DocAnchor, Plan, PlanStep } from '../crdt/doc/types.js';
import type { DocFacade } from '../crdt/edytor-doc.js';
import type { EngineDoc, EngineNode } from '../crdt/engine-api.js';
import type {
	BlockSpec as CrdtBlockSpec,
	ContentItem as CrdtContentItem
} from '../crdt/placement/model.js';
import { ATTRIBUTION_ROOT, isNodeLike, SUGGEST_ROOT } from '../crdt/schema.js';
import type { CrdtBackend } from '../crdt/v9/backend.js';
import {
	canCoalesce,
	hasKeys,
	nextId,
	portsOf,
	trackableStep,
	type HistoryHook,
	type SavedSel,
	type UndoStepTrack
} from '../core/local.js';
import { caret, isCollapsed, isRange } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Marks, Op, Selection, Tx } from '../core/types.js';

export const SKIP_REVIEW_ORIGIN =
	/^(?:remote|seed|history|comments|review|v8-migrate|find-reveal)$/;

export const FORMAT_ATTR_PREFIX = 'fmt/';
export const FORMAT_SETTLED_PREFIX = 'fs/';

export type FormatSuggestionEntry = {
	readonly s: DocAnchor;
	readonly e: DocAnchor;
	readonly m: Record<string, unknown>;
};

export type BridgeAuthor = {
	readonly id: string;
	readonly name?: string;
	readonly color?: string;
};

export type ReviewBridgeContext = {
	readonly editor: Editor;
	readonly backend: CrdtBackend;
	readonly doc: EngineDoc;
	readonly facade: DocFacade;
	readonly suggest: DocSuggest;
	readonly user: BridgeAuthor;
	getMode: () => 'edit' | 'suggest';
	hasActive: () => boolean;
	ensureActive: () => SuggestionRecord;
	isOwnPendingBlock: (blockId: BlockId) => boolean;
	isOwnRecord: (rec: SuggestionRecord) => boolean;
	onRefuse?: (reason: string, ops: readonly Op[]) => void;
};

export const normalizeMarksForCrdt = (marks: Marks): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(marks)) out[k] = v === false || v === undefined ? null : v;
	return out;
};

export const captureSel = (backend: CrdtBackend, sel: Selection): SavedSel =>
	isRange(sel) ? { sel, a: backend.anchorAt(sel.anchor), f: backend.anchorAt(sel.focus) } : { sel };

/** Bind `writer` to `user` in `ATTRIBUTION_ROOT` if unbound (required for `DocumentRoom(access: 'suggest')`). */
export const ensureWriterBound = (doc: EngineDoc, writer: number, user: BridgeAuthor): void => {
	const attr = doc.get(ATTRIBUTION_ROOT);
	if (attr.getAttr(CLIENT_PREFIX + writer) !== undefined) return;
	attr.setAttr(CLIENT_PREFIX + writer, user.id);
	const next = profileOf(user);
	const stored = sanitizeProfile(attr.getAttr(ACTOR_PREFIX + user.id));
	if (stored.name !== next.name || stored.color !== next.color) {
		attr.setAttr(ACTOR_PREFIX + user.id, next);
	}
};

/** Run `fn` inside a single facade+engine transaction stamped with `writer` (sets `tr.writer` when `writer !== doc.clientID`). */
export const runAsWriter = <R>(
	facade: DocFacade,
	doc: EngineDoc,
	writer: number,
	fn: (tr: unknown) => R
): R =>
	facade.transact(() =>
		doc.transact((tr: unknown) => {
			const local = doc.clientID;
			if (writer !== local) (tr as { writer?: number }).writer = writer;
			doc.clientID = writer;
			try {
				return fn(tr);
			} finally {
				doc.clientID = local;
			}
		})
	);

const toCrdtSpec = (spec: BlockSpec, created?: Set<BlockId>): CrdtBlockSpec => {
	const id = spec.id ?? nextId('b');
	created?.add(id);
	return {
		id,
		type: spec.type,
		...(spec.data ? { data: spec.data } : {}),
		...(spec.runs?.length
			? {
					content: spec.runs.map(
						(r): CrdtContentItem =>
							'atom' in r
								? {
										kind: 'inline',
										id: r.id ?? nextId('a'),
										type: r.type,
										data: r.data ?? {}
									}
								: {
										kind: 'text',
										text: r.text,
										...(r.marks ? { marks: normalizeMarksForCrdt(r.marks) } : {})
									}
					)
				}
			: {}),
		...(spec.children?.length ? { children: spec.children.map((c) => toCrdtSpec(c, created)) } : {})
	};
};

const toDataPatches = (data: Record<string, unknown>): DataPatch[] =>
	Object.entries(data).map(([k, v]) =>
		v === undefined ? { path: [keySegment(k)] } : { path: [keySegment(k)], value: v }
	);

const pruneAncestors = (facade: DocFacade, ids: readonly BlockId[]): BlockId[] => {
	const set = new Set(ids);
	return ids.filter((id) => {
		for (let p = facade.parentOf(id); p !== null; p = facade.parentOf(p)) {
			if (set.has(p)) return false;
		}
		return true;
	});
};

const collectSpecIds = (spec: BlockSpec, out: Set<BlockId>): void => {
	if (spec.id) out.add(spec.id);
	for (const c of spec.children ?? []) collectSpecIds(c, out);
};

const isPlainTextOp = (ops: readonly Op[]): boolean => {
	if (ops.length !== 1) return false;
	const o = ops[0]!;
	if (o.op !== 'splice') return false;
	if (o.del === 0 && typeof o.ins === 'string' && !o.ins.includes('\n')) return true;
	if (o.del > 0 && o.ins === undefined) return true;
	return false;
};

const applyFormatSuggestion = (
	facade: DocFacade,
	doc: EngineDoc,
	suggest: DocSuggest,
	rec: SuggestionRecord,
	user: BridgeAuthor,
	isOwnRecord: (r: SuggestionRecord) => boolean,
	block: BlockId,
	from: number,
	len: number,
	norm: Record<string, unknown>
): void => {
	const suggestRoot = doc.get(SUGGEST_ROOT);
	const normKeys = Object.keys(norm);

	// Repeated single-mark format toggle on the exact same range as an existing unsettled own
	// format proposal settles that proposal off (`fs/<fid> = 0`) instead of stacking duplicates.
	if (normKeys.length === 1) {
		const k = normKeys[0]!;
		const v = norm[k];
		const toToggle: { node: EngineNode; fid: string }[] = [];
		for (const r of suggest.records()) {
			if (!isOwnRecord(r)) continue;
			const node = suggestRoot.getAttr(r.id) as EngineNode | undefined;
			if (!node || !isNodeLike(node)) continue;
			for (const attrKey of node.attrKeys()) {
				if (!attrKey.startsWith(FORMAT_ATTR_PREFIX)) continue;
				const fid = attrKey.slice(FORMAT_ATTR_PREFIX.length);
				const settled = node.getAttr(FORMAT_SETTLED_PREFIX + fid);
				if (settled === 1 || settled === 0) continue;
				const val = node.getAttr(attrKey);
				if (!val || typeof val !== 'object') continue;
				const entry = val as Partial<FormatSuggestionEntry>;
				if (!entry.s || !entry.e || !entry.m || typeof entry.m !== 'object') continue;
				const mKeys = Object.keys(entry.m);
				if (mKeys.length !== 1 || mKeys[0] !== k || entry.m[k] !== v) continue;
				const rs = facade.resolveAnchor(entry.s as DocAnchor);
				const re = facade.resolveAnchor(entry.e as DocAnchor);
				if (
					rs &&
					re &&
					rs.blockId === block &&
					re.blockId === block &&
					rs.offset === from &&
					re.offset === from + len
				) {
					toToggle.push({ node, fid });
				}
			}
		}
		if (toToggle.length) {
			runAsWriter(facade, doc, rec.writer, () => {
				ensureWriterBound(doc, rec.writer, user);
				for (const t of toToggle) {
					t.node.setAttr(FORMAT_SETTLED_PREFIX + t.fid, 0);
				}
			});
			return;
		}
	}

	const s = facade.anchorAt(block, from, 'right');
	const e = facade.anchorAt(block, from + len, 'left');
	if (!s || !e) return;
	const recNode = suggestRoot.getAttr(rec.id) as EngineNode | undefined;
	if (!recNode) return;
	const fid = nextId('f');
	runAsWriter(facade, doc, rec.writer, () => {
		ensureWriterBound(doc, rec.writer, user);
		recNode.setAttr(FORMAT_ATTR_PREFIX + fid, { s, e, m: norm });
	});
};

export type ReviewBridge = {
	onBeforeCommit: (tx: Tx) => boolean | void;
	resetTrack: () => void;
};

/**
 * Create the `onBeforeCommit` bridge that translates v9 `Tx` ops into shared CRDT
 * suggestions via `src/lib/crdt/doc/suggest.ts` (plus `fmt/<fid>` format suggestions
 * on non-own blocks) whenever review mode is `'suggest'`.
 */
export const createReviewBridge = (ctx: ReviewBridgeContext): ReviewBridge => {
	const { editor, backend, doc, facade, suggest, user } = ctx;
	let lastTrack: UndoStepTrack | null = null;

	const resetTrack = () => {
		lastTrack = null;
	};

	const onBeforeCommit = (tx: Tx): boolean | void => {
		if (ctx.getMode() !== 'suggest') return undefined;
		if (!tx.ops.length) return undefined;
		if (tx.origin != null && SKIP_REVIEW_ORIGIN.test(String(tx.origin))) return undefined;

		const refuse = (reason: string): false => {
			ctx.onRefuse?.(reason, tx.ops);
			return false;
		};

		// Pre-validate before opening a suggestion record or mutating undo capture state.
		const willCreate = new Set<BlockId>();
		const hasDeleteOrRemove = tx.ops.some(
			(o) => (o.op === 'splice' && o.del > 0) || o.op === 'remove'
		);
		for (const op of tx.ops) {
			if (op.op === 'insert') {
				for (const s of op.blocks) collectSpecIds(s, willCreate);
			} else if (op.op === 'split') {
				if (
					!willCreate.has(op.block) &&
					facade.isVisibleBlock(op.block) &&
					facade.childrenIds(op.block).length > 0
				) {
					return refuse('split');
				}
				willCreate.add(op.newId);
			} else if (op.op === 'move') {
				return refuse('move');
			} else if (op.op === 'merge') {
				const ownFrom = willCreate.has(op.from) || ctx.isOwnPendingBlock(op.from);
				if (!ownFrom && !hasDeleteOrRemove) return refuse('merge');
			} else if (op.op === 'patch') {
				if (op.target === null) return refuse('patch-doc');
				if (!willCreate.has(op.target) && !ctx.isOwnPendingBlock(op.target)) {
					return refuse('patch');
				}
			}
		}

		const hasEffect = tx.ops.some((op) => {
			switch (op.op) {
				case 'splice':
					return (
						(willCreate.has(op.block) || facade.isVisibleBlock(op.block)) &&
						(op.del > 0 || (op.ins !== undefined && op.ins !== ''))
					);
				case 'format':
					return (
						op.len > 0 &&
						hasKeys(op.marks) &&
						(willCreate.has(op.block) || facade.isVisibleBlock(op.block))
					);
				case 'insert':
					return op.blocks.length > 0;
				case 'split':
					return willCreate.has(op.block) || facade.isVisibleBlock(op.block);
				case 'remove':
					return op.ids.some((id) => willCreate.has(id) || facade.isVisibleBlock(id));
				case 'merge':
					return willCreate.has(op.from) || ctx.isOwnPendingBlock(op.from);
				case 'patch':
					return op.target !== null && (op.type !== undefined || op.data !== undefined);
				default:
					return false;
			}
		});
		if (!hasEffect) {
			tx.ops.length = 0;
			return undefined;
		}

		const preSel = editor.selection;
		const singleOp = tx.ops.length === 1 ? tx.ops[0]! : null;
		const singlePureDelete =
			singleOp?.op === 'splice' &&
			singleOp.del > 0 &&
			(singleOp.ins === undefined || singleOp.ins === '')
				? { block: singleOp.block, offset: singleOp.offset }
				: null;
		const isForwardDelete =
			singlePureDelete !== null &&
			isRange(preSel) &&
			isCollapsed(preSel) &&
			preSel.anchor.block === singlePureDelete.block &&
			preSel.anchor.offset === singlePureDelete.offset;

		const plain = isPlainTextOp(tx.ops);
		if (!plain) {
			backend.stopCapturing();
			lastTrack = null;
		} else {
			const nextTrack = canCoalesce(lastTrack, tx.ops);
			if (nextTrack === null) backend.stopCapturing();
			lastTrack = nextTrack ?? trackableStep(tx.ops);
		}

		const h = portsOf(backend).hist as HistoryHook | undefined;
		if (h) {
			h.before = captureSel(backend, preSel);
			h.last = undefined;
		}

		const rec = ctx.ensureActive();
		const createdInTx = new Set<BlockId>();
		const keptSpans = new Map<BlockId, { at: number; len: number }[]>();
		const toDisplayOffset = (block: BlockId, logicalOffset: number): number => {
			const spans = keptSpans.get(block);
			if (!spans?.length) return logicalOffset;
			let d = logicalOffset;
			for (const s of spans) {
				if (d >= s.at) d += s.len;
			}
			return d;
		};
		const recordKept = (block: BlockId, at: number, len: number) => {
			if (len <= 0) return;
			let list = keptSpans.get(block);
			if (!list) keptSpans.set(block, (list = []));
			list.push({ at, len });
		};

		let resAt: { block: BlockId; offset: number } | undefined;
		let refusedReason: string | null = null;
		let hasInsert = false;
		let hasDelete = false;

		// Execute sequentially inside ONE outer transaction so each op prepares against live
		// post-prior-op state (fixing multi-line paste and mixed text+format edits) while
		// emitting a single Yjs transaction and a single UndoManager step.
		facade.transact(() => {
			for (const op of tx.ops) {
				if (refusedReason !== null) break;
				switch (op.op) {
					case 'splice': {
						if (!facade.isVisibleBlock(op.block)) break;
						const curLen = facade.displayLength(op.block);
						const dOff = Math.max(0, Math.min(toDisplayOffset(op.block, op.offset), curLen));
						const del = Math.min(Math.max(0, op.del), curLen - dOff);
						const hasIns = op.ins !== undefined && op.ins !== '';
						if (del <= 0 && !hasIns) break;

						const steps: PlanStep[] = [];
						let insLen = 0;
						if (del > 0) {
							hasDelete = true;
							steps.push({ op: 'deleteText', id: op.block, offset: dOff, length: del });
						}
						if (hasIns) {
							hasInsert = true;
							if (typeof op.ins === 'string') {
								const norm = op.marks ? normalizeMarksForCrdt(op.marks) : undefined;
								steps.push({
									op: 'insertText',
									id: op.block,
									offset: dOff,
									text: op.ins,
									...(norm && hasKeys(norm) ? { marks: norm } : {})
								});
								insLen = op.ins.length;
							} else {
								const atom = {
									kind: 'inline' as const,
									id: op.ins!.id ?? nextId('a'),
									type: op.ins!.type,
									data: op.ins!.data ?? {}
								};
								steps.push({ op: 'insertInline', id: op.block, offset: dOff, atom });
								insLen = 1;
							}
						}
						const planAt = hasIns
							? { block: op.block, offset: dOff + insLen }
							: isForwardDelete
								? { block: op.block, offset: dOff }
								: undefined;
						const plan: Plan = {
							ids: [op.block],
							writes: steps,
							effect: effectOf(steps),
							version: facade.runsView.version(),
							...(planAt ? { at: planAt } : {})
						};
						const res = suggest.apply(rec.id, plan);
						if (res.result.status === 'refused') {
							refusedReason = 'splice';
							break;
						}
						if (del > 0) {
							const afterLen = facade.displayLength(op.block);
							const kept = del - (curLen + insLen - afterLen);
							recordKept(op.block, dOff, kept);
						}
						if (hasIns || isForwardDelete) {
							resAt = res.at;
						}
						break;
					}
					case 'format': {
						if (op.len <= 0 || !hasKeys(op.marks) || !facade.isVisibleBlock(op.block)) break;
						const curLen = facade.displayLength(op.block);
						const dFrom = Math.max(0, Math.min(toDisplayOffset(op.block, op.offset), curLen));
						const dEnd = Math.max(
							dFrom,
							Math.min(toDisplayOffset(op.block, op.offset + op.len), curLen)
						);
						const dLen = dEnd - dFrom;
						if (dLen <= 0) break;
						const norm = normalizeMarksForCrdt(op.marks);
						if (!hasKeys(norm)) break;
						if (createdInTx.has(op.block) || ctx.isOwnPendingBlock(op.block)) {
							const p = facade.prepare.formatRange(op.block, dFrom, dLen, norm);
							if ('writes' in p && p.writes.length) {
								const res = suggest.apply(rec.id, p);
								if (res.result.status === 'refused') {
									refusedReason = 'format';
									break;
								}
							}
						} else {
							applyFormatSuggestion(
								facade,
								doc,
								suggest,
								rec,
								user,
								ctx.isOwnRecord,
								op.block,
								dFrom,
								dLen,
								norm
							);
						}
						break;
					}
					case 'insert': {
						if (!op.blocks.length) break;
						const addedIds = new Set<BlockId>();
						const crdtSpecs = op.blocks.map((s) => toCrdtSpec(s, addedIds));
						const p = facade.prepare.insertBlocks(
							{ parent: op.parent, index: op.index },
							crdtSpecs
						);
						if (!('writes' in p)) {
							refusedReason = 'insert';
							break;
						}
						const res = suggest.apply(rec.id, p);
						if (res.result.status === 'refused') {
							refusedReason = 'insert';
							break;
						}
						for (const id of addedIds) createdInTx.add(id);
						resAt = undefined;
						break;
					}
					case 'split': {
						if (!facade.isVisibleBlock(op.block)) break;
						const curLen = facade.displayLength(op.block);
						const dOff = Math.max(0, Math.min(toDisplayOffset(op.block, op.offset), curLen));
						const p = facade.prepare.splitBlock(
							op.block,
							dOff,
							op.newId,
							op.type ? { type: op.type } : undefined
						);
						if (!('writes' in p)) {
							refusedReason = 'split';
							break;
						}
						const res = suggest.apply(rec.id, p);
						if (res.result.status === 'refused') {
							refusedReason = 'split';
							break;
						}
						createdInTx.add(op.newId);
						resAt = undefined;
						break;
					}
					case 'remove': {
						const liveIds = [...new Set(op.ids.filter((id) => facade.isVisibleBlock(id)))];
						if (!liveIds.length) break;
						if (op.promote) {
							const p = facade.prepare.deleteBlocks(liveIds);
							if (!('writes' in p)) {
								refusedReason = 'remove';
								break;
							}
							const res = suggest.apply(rec.id, p);
							if (res.result.status === 'refused') {
								refusedReason = 'remove';
								break;
							}
						} else {
							for (const id of pruneAncestors(facade, liveIds)) {
								const p = facade.prepare.deleteBlock(id, { keepChildren: false });
								if (!('writes' in p)) {
									refusedReason = 'remove';
									break;
								}
								const res = suggest.apply(rec.id, p);
								if (res.result.status === 'refused') {
									refusedReason = 'remove';
									break;
								}
							}
						}
						resAt = undefined;
						break;
					}
					case 'merge': {
						if (!createdInTx.has(op.from) && !ctx.isOwnPendingBlock(op.from)) {
							// Cross-block range delete / type-over / select-all: skip merge on non-own block
							// while preserving the proposed text deletes and block removes.
							break;
						}
						const p = facade.prepare.mergeBlocks(op.from, op.into);
						if (!('writes' in p)) {
							refusedReason = 'merge';
							break;
						}
						const res = suggest.apply(rec.id, p);
						if (res.result.status === 'refused') {
							refusedReason = 'merge';
							break;
						}
						resAt = undefined;
						break;
					}
					case 'patch': {
						if (op.target === null) {
							refusedReason = 'patch-doc';
							break;
						}
						if (!createdInTx.has(op.target) && !ctx.isOwnPendingBlock(op.target)) {
							refusedReason = 'patch';
							break;
						}
						if (op.type !== undefined) {
							const p = facade.prepare.setBlockType(op.target, op.type);
							if (!('writes' in p)) {
								refusedReason = 'patch';
								break;
							}
							const res = suggest.apply(rec.id, p);
							if (res.result.status === 'refused') {
								refusedReason = 'patch';
								break;
							}
						}
						if (op.data !== undefined) {
							const p = facade.prepare.patchData(op.target, toDataPatches(op.data));
							if (!('writes' in p)) {
								refusedReason = 'patch';
								break;
							}
							if (p.writes.length) {
								const res = suggest.apply(rec.id, p);
								if (res.result.status === 'refused') {
									refusedReason = 'patch';
									break;
								}
							}
						}
						break;
					}
				}
			}
		});

		if (refusedReason !== null) {
			backend.stopCapturing();
			lastTrack = null;
			return refuse(refusedReason);
		}

		if (!plain) {
			backend.stopCapturing();
			lastTrack = null;
		}

		if (resAt) {
			const carryMarks =
				tx.selection && isRange(tx.selection) && tx.selection.marks !== undefined
					? tx.selection.marks
					: undefined;
			editor.setSelection(caret(resAt.block, resAt.offset, carryMarks));
		} else if (tx.selection !== undefined) {
			editor.setSelection(tx.selection);
		} else if (hasDelete && !hasInsert && singlePureDelete) {
			editor.setSelection(caret(singlePureDelete.block, singlePureDelete.offset));
		}

		if (h?.last) h.last.after = captureSel(backend, editor.selection);

		// Clear ops and selection so editor.ts returns the command result without committing raw ops.
		tx.ops.length = 0;
		tx.selection = undefined;
		return undefined;
	};

	return { onBeforeCommit, resetTrack };
};
