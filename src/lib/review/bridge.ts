import { newMap, newSet } from '../utils/collections.js';
import { PREVIEW, type PreviewTx } from '../core/editor.js';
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
	const set = newSet(ids);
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
	const o = ops.length === 1 ? ops[0]! : null;
	return (
		o?.op === 'splice' &&
		((o.del === 0 && typeof o.ins === 'string' && !o.ins.includes('\n')) ||
			(o.del > 0 && o.ins === undefined))
	);
};

export const clamp = (v: number, hi: number) => (v < 0 ? 0 : v > hi ? hi : v);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

export const isFormatEntry = (v: unknown): v is FormatSuggestionEntry =>
	obj(v) && obj(v.s) && obj(v.e) && obj(v.m) && !Array.isArray(v.m) && hasKeys(v.m);

export const eachPendingFormat = (
	node: EngineNode,
	fn: (fid: string, entry: FormatSuggestionEntry) => void
): void => {
	for (const key of node.attrKeys()) {
		if (!key.startsWith(FORMAT_ATTR_PREFIX)) continue;
		const fid = key.slice(4);
		const settled = node.getAttr(FORMAT_SETTLED_PREFIX + fid);
		if (settled === 1 || settled === 0) continue;
		const val = node.getAttr(key);
		if (isFormatEntry(val)) fn(fid, val);
	}
};

export const withHistorySel = (
	backend: CrdtBackend,
	editor: Editor,
	reset: () => void,
	fn: () => void
): void => {
	backend.stopCapturing();
	reset();
	const h = portsOf(backend).hist as HistoryHook | undefined;
	if (h) {
		h.before = captureSel(backend, editor.selection);
		h.last = undefined;
	}
	try {
		fn();
	} finally {
		backend.stopCapturing();
		reset();
	}
	if (h?.last) h.last.after = captureSel(backend, editor.selection);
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
			eachPendingFormat(node, (fid, entry) => {
				const mKeys = Object.keys(entry.m);
				if (mKeys.length !== 1 || mKeys[0] !== k || entry.m[k] !== v) return;
				const rs = facade.resolveAnchor(entry.s);
				const re = facade.resolveAnchor(entry.e);
				if (
					rs?.blockId === block &&
					re?.blockId === block &&
					rs.offset === from &&
					re.offset === from + len
				) {
					toToggle.push({ node, fid });
				}
			});
		}
		if (toToggle.length) {
			runAsWriter(facade, doc, rec.writer, () => {
				ensureWriterBound(doc, rec.writer, user);
				for (const t of toToggle) t.node.setAttr(FORMAT_SETTLED_PREFIX + t.fid, 0);
			});
			return;
		}
	}

	const s = facade.anchorAt(block, from, 'right');
	const e = facade.anchorAt(block, from + len, 'left');
	const recNode = s && e ? (suggestRoot.getAttr(rec.id) as EngineNode | undefined) : undefined;
	if (!recNode) return;
	runAsWriter(facade, doc, rec.writer, () => {
		ensureWriterBound(doc, rec.writer, user);
		recNode.setAttr(FORMAT_ATTR_PREFIX + nextId('f'), { s, e, m: norm });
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

	const isSplitBorn = (id: BlockId) => {
		const s = facade.part.view().own.streamOf(id);
		return !!s && s.home !== id;
	};
	const isOwnCreatedBlock = (id: BlockId) => ctx.isOwnPendingBlock(id) && !isSplitBorn(id);
	const sourceOf = (id: BlockId): BlockId | null | undefined => {
		const { own } = facade.part.view();
		const s = own.streamOf(id);
		if (!s || s.home === id) return undefined;
		const streams = own.streamsIn(s.home);
		for (let i = streams.findIndex((x) => x.block === id) - 1; i >= 0; i--) {
			const owner = own.ownerOf(streams[i]!.block);
			if (typeof owner === 'string' && owner !== id && facade.isVisibleBlock(owner)) return owner;
		}
		return null;
	};

	const onBeforeCommit = (tx: Tx): boolean | void => {
		if (ctx.getMode() !== 'suggest') return undefined;
		// The bridge writes immediately. Only the confirmed input may create a proposal.
		if ((tx as PreviewTx)[PREVIEW]) return false;
		if (!tx.ops.length) return undefined;
		if (tx.origin != null && SKIP_REVIEW_ORIGIN.test(String(tx.origin))) return undefined;

		const refuse = (reason: string): false => {
			ctx.onRefuse?.(reason, tx.ops);
			return false;
		};

		// Pre-validate before opening a suggestion record or mutating undo capture state.
		const willCreateFresh = newSet<BlockId>();
		const willSplit = newMap<BlockId, BlockId>();
		const willExist = (id: BlockId): boolean => willCreateFresh.has(id) || willSplit.has(id);
		const isOwnSplitSource = (from: BlockId, into: BlockId) =>
			ctx.isOwnPendingBlock(from) && isSplitBorn(from) && into === sourceOf(from);
		const canMergePlanned = (from: BlockId, into: BlockId): boolean =>
			willCreateFresh.has(from) ||
			isOwnCreatedBlock(from) ||
			willSplit.get(from) === into ||
			isOwnSplitSource(from, into);
		const hasDeleteOrRemove = tx.ops.some(
			(o) => (o.op === 'splice' && o.del > 0) || o.op === 'remove'
		);
		for (const op of tx.ops) {
			if (op.op === 'insert') {
				for (const s of op.blocks) collectSpecIds(s, willCreateFresh);
			} else if (op.op === 'split') {
				if (
					!willExist(op.block) &&
					facade.isVisibleBlock(op.block) &&
					facade.childrenIds(op.block).length > 0
				)
					return refuse('split');
				willSplit.set(op.newId, op.block);
			} else if (op.op === 'move') return refuse('move');
			else if (op.op === 'merge') {
				if (!canMergePlanned(op.from, op.into) && !hasDeleteOrRemove) return refuse('merge');
			} else if (op.op === 'patch') {
				if (op.target === null) return refuse('patch-doc');
				if (!willExist(op.target) && !ctx.isOwnPendingBlock(op.target)) return refuse('patch');
			}
		}

		const hasEffect = tx.ops.some((op) => {
			if (op.op === 'insert') return op.blocks.length > 0;
			if (op.op === 'remove')
				return op.ids.some((id) => willExist(id) || facade.isVisibleBlock(id));
			if (op.op === 'merge') return canMergePlanned(op.from, op.into);
			if (op.op === 'patch')
				return op.target !== null && (op.type !== undefined || op.data !== undefined);
			if (op.op === 'move') return false;
			if (!willExist(op.block) && !facade.isVisibleBlock(op.block)) return false;
			return op.op === 'split'
				? true
				: op.op === 'format'
					? op.len > 0 && hasKeys(op.marks)
					: op.del > 0 || (op.ins !== undefined && op.ins !== '');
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
		const createdFreshInTx = newSet<BlockId>();
		const splitInTx = newSet<BlockId>();
		type Span = [number, number];
		const keptSpans = newMap<BlockId, Span[]>();
		const virtualTail = newMap<BlockId, { block: BlockId; start: number }[]>();
		const logicalLen = (b: BlockId) =>
			Math.max(0, facade.displayLength(b) - (keptSpans.get(b)?.reduce((a, s) => a + s[1], 0) ?? 0));
		const resolveVirtual = (block: BlockId, offset: number) => {
			const segs = virtualTail.get(block);
			if (segs)
				for (let i = segs.length - 1; i >= 0; i--)
					if (offset > segs[i]!.start)
						return { block: segs[i]!.block, offset: offset - segs[i]!.start };
			return { block, offset };
		};
		const toDisplay = (b: BlockId, off: number, end = false) => {
			let d = off;
			for (const [st, ln] of keptSpans.get(b) ?? []) {
				if (end ? d > st : d >= st) d += ln;
				else break;
			}
			return d;
		};
		const setSpans = (b: BlockId, raw: Span[]) => {
			raw.sort((x, y) => x[0] - y[0]);
			const out: Span[] = [];
			for (const [st, ln] of raw) {
				if (ln <= 0) continue;
				const p = out.at(-1);
				if (p && p[0] + p[1] >= st) p[1] = Math.max(p[0] + p[1], st + ln) - p[0];
				else out.push([st, ln]);
			}
			if (out.length) keptSpans.set(b, out);
			else keptSpans.delete(b);
		};
		const updateKept = (
			b: BlockId,
			dOff: number,
			del: number,
			actDel: number,
			kept: number,
			ins: number
		) => {
			const spans = keptSpans.get(b);
			if (!spans?.length && kept <= 0) return;
			const delEnd = dOff + del;
			const delta = ins - actDel;
			const next: Span[] = [];
			for (const s of spans ?? []) {
				const [st, ln] = s;
				const sEnd = st + ln;
				if (!del) {
					if (st >= dOff) next.push([st + ins, ln]);
					else if (sEnd > dOff) next.push([st, dOff - st], [dOff + ins, sEnd - dOff]);
					else next.push(s);
				} else if (sEnd <= dOff) next.push(s);
				else if (st >= delEnd) next.push([st + delta, ln]);
				else {
					if (st < dOff) next.push([st, dOff - st]);
					if (sEnd > delEnd) next.push([delEnd + delta, sEnd - delEnd]);
				}
			}
			if (kept > 0) next.push([dOff, kept]);
			setSpans(b, next);
		};
		const splitKept = (from: BlockId, dOff: number, into: BlockId) => {
			const spans = keptSpans.get(from);
			if (!spans?.length) return;
			const l: Span[] = [];
			const r: Span[] = [];
			for (const s of spans) {
				const [st, ln] = s;
				const sEnd = st + ln;
				if (sEnd <= dOff) l.push(s);
				else if (st >= dOff) r.push([st - dOff, ln]);
				else (l.push([st, dOff - st]), r.push([0, sEnd - dOff]));
			}
			setSpans(from, l);
			setSpans(into, r);
		};

		let resAt: { block: BlockId; offset: number } | undefined;
		let refusedReason: string | null = null;
		let hasInsert = false;
		let hasDelete = false;
		const runPlan = (p: Prepared, reason: string, allowEmpty = false): boolean => {
			if (!('writes' in p)) {
				refusedReason = reason;
				return false;
			}
			if (allowEmpty && !p.writes.length) return true;
			if (suggest.apply(rec.id, p).result.status === 'refused') {
				refusedReason = reason;
				return false;
			}
			return true;
		};

		// Execute sequentially inside ONE outer transaction so each op prepares against live
		// post-prior-op state (fixing multi-line paste and mixed text+format edits) while
		// emitting a single Yjs transaction and a single UndoManager step.
		facade.transact(() => {
			for (const op of tx.ops) {
				if (refusedReason !== null) break;
				switch (op.op) {
					case 'splice': {
						const v = resolveVirtual(op.block, op.offset);
						const blk = v.block;
						if (!facade.isVisibleBlock(blk)) break;
						const curLen = facade.displayLength(blk);
						const dOff = clamp(toDisplay(blk, v.offset), curLen);
						const dEnd =
							op.del > 0
								? Math.max(dOff, clamp(toDisplay(blk, v.offset + op.del, true), curLen))
								: dOff;
						const del = dEnd - dOff;
						const hasIns = op.ins !== undefined && op.ins !== '';
						if (del <= 0 && !hasIns) break;

						const steps: PlanStep[] = [];
						let insLen = 0;
						if (del > 0) {
							hasDelete = true;
							steps.push({ op: 'deleteText', id: blk, offset: dOff, length: del });
						}
						if (hasIns) {
							hasInsert = true;
							if (typeof op.ins === 'string') {
								const norm = op.marks ? normalizeMarksForCrdt(op.marks) : undefined;
								steps.push({
									op: 'insertText',
									id: blk,
									offset: dOff,
									text: op.ins,
									...(norm && hasKeys(norm) ? { marks: norm } : {})
								});
								insLen = op.ins.length;
							} else {
								steps.push({
									op: 'insertInline',
									id: blk,
									offset: dOff,
									atom: {
										id: op.ins!.id ?? nextId('a'),
										type: op.ins!.type,
										data: op.ins!.data ?? {}
									}
								});
								insLen = 1;
							}
						}
						const planAt = hasIns
							? { block: blk, offset: dOff + insLen }
							: isForwardDelete
								? { block: blk, offset: dOff }
								: undefined;
						const res = suggest.apply(rec.id, {
							ids: [blk],
							writes: steps,
							effect: effectOf(steps),
							version: facade.runsView.version(),
							...(planAt ? { at: planAt } : {})
						} as Plan);
						if (res.result.status === 'refused') {
							refusedReason = 'splice';
							break;
						}
						const actualDel = Math.max(0, curLen + insLen - facade.displayLength(blk));
						updateKept(blk, dOff, del, actualDel, Math.max(0, del - actualDel), insLen);
						if (blk === op.block && insLen !== op.del) {
							for (const seg of virtualTail.get(op.block) ?? [])
								seg.start = Math.max(0, seg.start + insLen - op.del);
						}
						if (hasIns || isForwardDelete) resAt = res.at;
						break;
					}
					case 'format': {
						const v = resolveVirtual(op.block, op.offset);
						const blk = v.block;
						if (op.len <= 0 || !hasKeys(op.marks) || !facade.isVisibleBlock(blk)) break;
						const curLen = facade.displayLength(blk);
						const dFrom = clamp(toDisplay(blk, v.offset), curLen);
						const dLen =
							Math.max(dFrom, clamp(toDisplay(blk, v.offset + op.len, true), curLen)) - dFrom;
						if (dLen <= 0) break;
						const norm = normalizeMarksForCrdt(op.marks);
						if (!hasKeys(norm)) break;
						let formattedDirectly = false;
						if (createdFreshInTx.has(blk) || isOwnCreatedBlock(blk)) {
							const p = facade.prepare.formatRange(blk, dFrom, dLen, norm);
							formattedDirectly =
								'writes' in p &&
								(!p.writes.length || suggest.apply(rec.id, p).result.status !== 'refused');
						}
						if (!formattedDirectly) {
							applyFormatSuggestion(
								facade,
								doc,
								suggest,
								rec,
								user,
								ctx.isOwnRecord,
								blk,
								dFrom,
								dLen,
								norm
							);
						}
						break;
					}
					case 'insert': {
						if (!op.blocks.length) break;
						const addedIds = newSet<BlockId>();
						const p = facade.prepare.insertBlocks(
							{ parent: op.parent, index: op.index },
							op.blocks.map((s) => toCrdtSpec(s, addedIds))
						);
						if (!runPlan(p, 'insert')) break;
						for (const id of addedIds) createdFreshInTx.add(id);
						resAt = undefined;
						break;
					}
					case 'split': {
						const v = resolveVirtual(op.block, op.offset);
						const blk = v.block;
						if (!facade.isVisibleBlock(blk)) break;
						const dOff = clamp(toDisplay(blk, v.offset), facade.displayLength(blk));
						const p = facade.prepare.splitBlock(
							blk,
							dOff,
							op.newId,
							op.type ? { type: op.type } : undefined
						);
						if (!runPlan(p, 'split')) break;
						splitInTx.add(op.newId);
						splitKept(blk, dOff, op.newId);
						resAt = undefined;
						break;
					}
					case 'remove': {
						const liveIds = [...newSet(op.ids.filter((id) => facade.isVisibleBlock(id)))];
						if (!liveIds.length) break;
						if (op.promote) {
							runPlan(facade.prepare.deleteBlocks(liveIds), 'remove');
						} else {
							for (const id of pruneAncestors(facade, liveIds)) {
								if (!runPlan(facade.prepare.deleteBlock(id, { keepChildren: false }), 'remove'))
									break;
							}
						}
						resAt = undefined;
						break;
					}
					case 'merge': {
						if (
							!createdFreshInTx.has(op.from) &&
							!isOwnCreatedBlock(op.from) &&
							!isOwnSplitSource(op.from, op.into)
						) {
							if (facade.isVisibleBlock(op.from) && facade.isVisibleBlock(op.into)) {
								const existing = virtualTail.get(op.into) ?? [];
								const last = existing.at(-1);
								const tailBase = last ? last.start + logicalLen(last.block) : logicalLen(op.into);
								existing.push({ block: op.from, start: tailBase });
								for (const seg of virtualTail.get(op.from) ?? [])
									existing.push({ block: seg.block, start: tailBase + seg.start });
								virtualTail.delete(op.from);
								virtualTail.set(op.into, existing);
							}
							break;
						}
						const intoLenBefore = facade.isVisibleBlock(op.into)
							? facade.displayLength(op.into)
							: 0;
						const fromSpans = keptSpans.get(op.from);
						if (!runPlan(facade.prepare.mergeBlocks(op.from, op.into), 'merge')) break;
						keptSpans.delete(op.from);
						if (fromSpans?.length) {
							setSpans(op.into, [
								...(keptSpans.get(op.into) ?? []),
								...fromSpans.map(([st, ln]): Span => [st + intoLenBefore, ln])
							]);
						}
						resAt = undefined;
						break;
					}
					case 'patch': {
						if (op.target === null) {
							refusedReason = 'patch-doc';
							break;
						}
						if (
							!createdFreshInTx.has(op.target) &&
							!splitInTx.has(op.target) &&
							!ctx.isOwnPendingBlock(op.target)
						) {
							refusedReason = 'patch';
							break;
						}
						if (
							op.type !== undefined &&
							!runPlan(facade.prepare.setBlockType(op.target, op.type), 'patch')
						)
							break;
						if (
							op.data !== undefined &&
							!runPlan(facade.prepare.patchData(op.target, toDataPatches(op.data)), 'patch', true)
						)
							break;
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
