import {
	ACTOR_PREFIX,
	CLIENT_PREFIX,
	profileOf,
	sanitizeProfile
} from '../crdt/attribution/attribution.js';
import { keySegment, type DataPatch } from '../crdt/data.js';
import { effectOf } from '../crdt/doc/plan.js';
import type { DocSuggest, SuggestionRecord } from '../crdt/doc/suggest.js';
import type { DocAnchor, Plan, PlanStep, Prepared } from '../crdt/doc/types.js';
import type { DocFacade } from '../crdt/edytor-doc.js';
import type { EngineDoc, EngineNode } from '../crdt/engine-api.js';
import type {
	BlockSpec as CrdtBlockSpec,
	ContentItem as CrdtContentItem
} from '../crdt/placement/model.js';
import { ATTRIBUTION_ROOT, SUGGEST_ROOT } from '../crdt/schema.js';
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
	/^(?:remote|seed|history|comments|review|v8-migrate|media-upload|find-reveal)$/;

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

const isPlainTextOp = (ops: readonly Op[], hasDeferredFormat: boolean): boolean => {
	if (hasDeferredFormat || ops.length !== 1) return false;
	const o = ops[0]!;
	if (o.op !== 'splice') return false;
	if (o.del === 0 && typeof o.ins === 'string' && !o.ins.includes('\n')) return true;
	if (o.del > 0 && o.ins === undefined) return true;
	return false;
};

const wouldBeRefused = (
	facade: DocFacade,
	steps: readonly PlanStep[],
	isOwnPendingBlock: (id: BlockId) => boolean
): boolean => {
	const removed = new Set(steps.flatMap((s) => (s.op === 'deleteBlock' ? s.removes : [])));
	for (const s of steps) {
		if (s.op === 'moveBlocks') return true;
		if (s.op === 'mergeBlocks') {
			if (!isOwnPendingBlock(s.from)) return true;
		} else if (s.op === 'formatRange') {
			if (!isOwnPendingBlock(s.id)) return true;
		} else if (s.op === 'patchData') {
			if (s.id === undefined || !isOwnPendingBlock(s.id)) return true;
		} else if (s.op === 'setBlockType') {
			const up = facade.positionOf(s.id)?.parent ?? null;
			const promotedChild = up !== null && removed.has(up);
			if (!promotedChild && !isOwnPendingBlock(s.id)) return true;
		}
	}
	return false;
};

const writeFormatAttrs = (
	facade: DocFacade,
	doc: EngineDoc,
	rec: SuggestionRecord,
	user: BridgeAuthor,
	formats: readonly { block: BlockId; offset: number; len: number; marks: Marks }[]
): string[] => {
	const entries: { fid: string; payload: FormatSuggestionEntry }[] = [];
	for (const op of formats) {
		if (!facade.isVisibleBlock(op.block)) continue;
		const total = facade.displayLength(op.block);
		const from = Math.max(0, Math.min(op.offset, total));
		const len = Math.min(Math.max(0, op.len), total - from);
		if (len <= 0) continue;
		const norm = normalizeMarksForCrdt(op.marks);
		if (!hasKeys(norm)) continue;
		const s = facade.anchorAt(op.block, from, 'right');
		const e = facade.anchorAt(op.block, from + len, 'left');
		if (!s || !e) continue;
		entries.push({ fid: nextId('f'), payload: { s, e, m: norm } });
	}
	if (!entries.length) return [];
	const recNode = doc.get(SUGGEST_ROOT).getAttr(rec.id) as EngineNode | undefined;
	if (!recNode) return [];
	runAsWriter(facade, doc, rec.writer, () => {
		ensureWriterBound(doc, rec.writer, user);
		for (const { fid, payload } of entries) {
			recNode.setAttr(FORMAT_ATTR_PREFIX + fid, payload);
		}
	});
	return entries.map((x) => x.fid);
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

		// Pure format transaction: direct formatRange if every block is author's own pending block,
		// otherwise store format suggestions (`fmt/<fid>`) on the active suggestion record.
		const allFormat = tx.ops.every((o) => o.op === 'format');
		if (allFormat) {
			const fmtOps = (tx.ops as Extract<Op, { op: 'format' }>[]).filter(
				(o) => o.len > 0 && hasKeys(o.marks) && facade.isVisibleBlock(o.block)
			);
			if (!fmtOps.length) {
				tx.ops.length = 0;
				return undefined;
			}
			const allOwn = fmtOps.every((o) => ctx.isOwnPendingBlock(o.block));
			if (!allOwn) {
				backend.stopCapturing();
				lastTrack = null;
				const h = portsOf(backend).hist as HistoryHook | undefined;
				if (h) {
					h.before = captureSel(backend, editor.selection);
					h.last = undefined;
				}
				const rec = ctx.ensureActive();
				writeFormatAttrs(facade, doc, rec, user, fmtOps);
				backend.stopCapturing();
				if (tx.selection !== undefined) editor.setSelection(tx.selection);
				if (h?.last) h.last.after = captureSel(backend, editor.selection);
				tx.ops.length = 0;
				tx.selection = undefined;
				return undefined;
			}
		}

		// Convert v9 ops into CRDT facade PlanSteps in order.
		const steps: PlanStep[] = [];
		const ids: BlockId[] = [];
		const createdInTx = new Set<BlockId>();
		const lenDelta = new Map<BlockId, number>();
		const deferredFormats: Extract<Op, { op: 'format' }>[] = [];
		let hasInsert = false;
		let hasDelete = false;
		let lastInsertEnd: { block: BlockId; offset: number } | null = null;
		let singlePureDelete: { block: BlockId; offset: number } | null = null;

		const appendPrepared = (p: Prepared): boolean => {
			if (!('writes' in p)) return false;
			steps.push(...p.writes);
			ids.push(...p.ids);
			return true;
		};

		for (const op of tx.ops) {
			switch (op.op) {
				case 'splice': {
					const isNew = createdInTx.has(op.block);
					if (!isNew && !facade.isVisibleBlock(op.block)) continue;
					const curLen =
						(isNew ? 0 : facade.displayLength(op.block)) + (lenDelta.get(op.block) ?? 0);
					const off = Math.max(0, Math.min(op.offset, curLen));
					const del = Math.min(Math.max(0, op.del), curLen - off);
					const hasIns = op.ins !== undefined && op.ins !== '';
					if (del <= 0 && !hasIns) continue;
					if (del > 0) {
						hasDelete = true;
						if (tx.ops.length === 1 && !hasIns) {
							singlePureDelete = { block: op.block, offset: off };
						}
						steps.push({ op: 'deleteText', id: op.block, offset: off, length: del });
						ids.push(op.block);
						lenDelta.set(op.block, (lenDelta.get(op.block) ?? 0) - del);
					}
					if (hasIns) {
						hasInsert = true;
						if (typeof op.ins === 'string') {
							const norm = op.marks ? normalizeMarksForCrdt(op.marks) : undefined;
							steps.push({
								op: 'insertText',
								id: op.block,
								offset: off,
								text: op.ins,
								...(norm && hasKeys(norm) ? { marks: norm } : {})
							});
							lenDelta.set(op.block, (lenDelta.get(op.block) ?? 0) + op.ins.length);
							lastInsertEnd = { block: op.block, offset: off + op.ins.length };
						} else {
							const atom = {
								kind: 'inline' as const,
								id: op.ins!.id ?? nextId('a'),
								type: op.ins!.type,
								data: op.ins!.data ?? {}
							};
							steps.push({ op: 'insertInline', id: op.block, offset: off, atom });
							lenDelta.set(op.block, (lenDelta.get(op.block) ?? 0) + 1);
							lastInsertEnd = { block: op.block, offset: off + 1 };
						}
						ids.push(op.block);
					}
					break;
				}
				case 'format': {
					if (op.len <= 0 || !hasKeys(op.marks) || !facade.isVisibleBlock(op.block)) continue;
					if (ctx.isOwnPendingBlock(op.block)) {
						if (
							!appendPrepared(
								facade.prepare.formatRange(
									op.block,
									op.offset,
									op.len,
									normalizeMarksForCrdt(op.marks)
								)
							)
						)
							return false;
					} else {
						deferredFormats.push(op);
					}
					break;
				}
				case 'insert': {
					if (!op.blocks.length) continue;
					const crdtSpecs = op.blocks.map((s) => toCrdtSpec(s, createdInTx));
					if (
						!appendPrepared(
							facade.prepare.insertBlocks({ parent: op.parent, index: op.index }, crdtSpecs)
						)
					)
						return false;
					break;
				}
				case 'split': {
					const p = facade.prepare.splitBlock(
						op.block,
						op.offset,
						op.newId,
						op.type ? { type: op.type } : undefined
					);
					if (!appendPrepared(p)) return false;
					createdInTx.add(op.newId);
					break;
				}
				case 'remove': {
					const liveIds = [...new Set(op.ids.filter((id) => facade.isVisibleBlock(id)))];
					if (!liveIds.length) continue;
					if (op.promote) {
						if (!appendPrepared(facade.prepare.deleteBlocks(liveIds))) return false;
					} else {
						for (const id of pruneAncestors(facade, liveIds)) {
							if (!appendPrepared(facade.prepare.deleteBlock(id, { keepChildren: false })))
								return false;
						}
					}
					break;
				}
				case 'move': {
					const p = facade.prepare.moveBlocks(op.ids, { parent: op.parent, index: op.index });
					if (!appendPrepared(p)) return false;
					break;
				}
				case 'merge': {
					const p = facade.prepare.mergeBlocks(op.from, op.into);
					if (!appendPrepared(p)) return false;
					break;
				}
				case 'patch': {
					if (op.target === null) {
						if (op.data) {
							if (!appendPrepared(facade.prepare.patchData(null, toDataPatches(op.data))))
								return false;
						}
					} else {
						if (op.type !== undefined) {
							if (!appendPrepared(facade.prepare.setBlockType(op.target, op.type))) return false;
						}
						if (op.data !== undefined) {
							if (!appendPrepared(facade.prepare.patchData(op.target, toDataPatches(op.data))))
								return false;
						}
					}
					break;
				}
			}
		}

		if (!steps.length && !deferredFormats.length) {
			tx.ops.length = 0;
			return undefined;
		}

		// Pre-check refusal before opening a new suggestion record or mutating undo capture state.
		if (steps.length && wouldBeRefused(facade, steps, ctx.isOwnPendingBlock)) {
			return false;
		}

		const preSel = editor.selection;
		const isForwardDelete =
			singlePureDelete !== null &&
			isRange(preSel) &&
			isCollapsed(preSel) &&
			preSel.anchor.block === singlePureDelete.block &&
			preSel.anchor.offset === singlePureDelete.offset;

		let planAt: { block: BlockId; offset: number } | undefined;
		if (hasInsert || isForwardDelete) {
			if (tx.selection && isRange(tx.selection) && isCollapsed(tx.selection)) {
				planAt = tx.selection.anchor;
			} else if (hasInsert && lastInsertEnd) {
				planAt = lastInsertEnd;
			} else if (singlePureDelete) {
				planAt = singlePureDelete;
			}
		}

		const plan: Plan = {
			ids,
			writes: steps,
			effect: effectOf(steps),
			version: facade.runsView.version(),
			...(planAt ? { at: planAt } : {})
		};

		const plain = isPlainTextOp(tx.ops, deferredFormats.length > 0);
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
		let resAt: { block: BlockId; offset: number } | undefined;

		if (steps.length) {
			const res = suggest.apply(rec.id, plan);
			if (res.result.status === 'refused') {
				lastTrack = null;
				return false;
			}
			resAt = res.at;
		}

		if (deferredFormats.length) {
			writeFormatAttrs(facade, doc, rec, user, deferredFormats);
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
