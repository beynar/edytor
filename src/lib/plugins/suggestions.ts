import { clamp0, hasKeys, nextId, portsOf, runLen, str } from '../core/local.js';
import { caret, isCollapsed, isRange, samePoint } from '../core/selection.js';
import type {
	Anchor,
	BlockId,
	Editor,
	Marks,
	Op,
	Plugin,
	Point,
	TextRun,
	Tx
} from '../core/types.js';

/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export const SUGGESTION_INSERT_MARK = 'suggestionInsert';
/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export const SUGGESTION_DELETE_MARK = 'suggestionDelete';
export const SUGGESTION_ORIGIN = 'suggestion';

export type SuggestionAuthor = {
	readonly id: string;
	readonly name: string;
	readonly color?: string;
};

export type SuggestionKind = 'insert' | 'delete' | 'replace';
export type SuggestionMode = 'local' | 'tracked';

/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export type Suggestion = {
	readonly id: string;
	readonly mode: SuggestionMode;
	readonly kind: SuggestionKind;
	readonly blockId: BlockId;
	readonly offset: number;
	readonly content: string;
	readonly deletedText?: string;
	readonly replaceLength?: number;
	readonly author?: SuggestionAuthor;
	readonly streaming?: boolean;
	readonly meta?: Record<string, unknown>;
};

export type AddSuggestionOptions = {
	id?: string;
	replaceLength?: number;
	author?: SuggestionAuthor;
	streaming?: boolean;
	meta?: Record<string, unknown>;
};

/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export type SuggestionsState = {
	readonly suggesting: boolean;
	readonly items: readonly Suggestion[];
};

/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export type SuggestionsControllerOptions = {
	suggesting?: boolean;
	author?: SuggestionAuthor;
};

/** @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0. */
export type SuggestionsController = {
	suggesting: boolean;
	readonly state: SuggestionsState;
	add(at: Point, content: string, opts?: AddSuggestionOptions): Suggestion;
	update(id: string, content: string): boolean;
	append(id: string, chunk: string): boolean;
	accept(id: string): boolean;
	reject(id: string): boolean;
	acceptAll(): boolean;
	rejectAll(): boolean;
	list(): readonly Suggestion[];
	get(id: string): Suggestion | undefined;
	subscribe(fn: (state: SuggestionsState) => void): () => void;
	destroy(): void;
};

type SuggestionBridge = {
	suggesting: boolean;
	author?: SuggestionAuthor;
};

const getBridge = (editor: Editor): SuggestionBridge =>
	(portsOf(editor.keymap).sugBridge ??= { suggesting: false }) as SuggestionBridge;

const stripSuggestionMarks = (marks?: Marks): Marks => {
	const out: Marks = { ...marks };
	delete out[SUGGESTION_INSERT_MARK];
	delete out[SUGGESTION_DELETE_MARK];
	return out;
};

type TrackedSeg = {
	readonly blockId: BlockId;
	readonly offset: number;
	readonly len: number;
	readonly kind: 'insert' | 'delete';
	readonly id: string;
	readonly text: string;
};

/** Scan a single block for runs carrying `suggestionInsert` or `suggestionDelete` marks. */
const scanBlockTracked = (editor: Editor, blockId: BlockId): TrackedSeg[] => {
	const blk = editor.doc.block(blockId);
	if (!blk) return [];
	const segs: TrackedSeg[] = [];
	let pos = 0;
	for (const run of blk.runs) {
		const len = runLen(run);
		if (!('atom' in run)) {
			const m = (run as TextRun).marks;
			const insId = str(m?.[SUGGESTION_INSERT_MARK]);
			const delId = str(m?.[SUGGESTION_DELETE_MARK]);
			if (insId)
				segs.push({ blockId, offset: pos, len, kind: 'insert', id: insId, text: run.text });
			if (delId)
				segs.push({ blockId, offset: pos, len, kind: 'delete', id: delId, text: run.text });
		}
		pos += len;
	}
	return segs;
};

/** Aggregate tracked mark segments into logical `Suggestion` items in document order. */
const aggregateTracked = (segs: readonly TrackedSeg[]): Suggestion[] => {
	const byId = new Map<
		string,
		{
			id: string;
			blockId: BlockId;
			offset: number;
			ins: string;
			del: string;
			hasIns: boolean;
			hasDel: boolean;
		}
	>();

	for (const s of segs) {
		let r = byId.get(s.id);
		if (!r)
			byId.set(
				s.id,
				(r = {
					id: s.id,
					blockId: s.blockId,
					offset: s.offset,
					ins: '',
					del: '',
					hasIns: false,
					hasDel: false
				})
			);
		if (s.kind === 'insert') ((r.hasIns = true), (r.ins += s.text));
		else ((r.hasDel = true), (r.del += s.text));
	}

	return [...byId.values()].map((r) => ({
		id: r.id,
		mode: 'tracked',
		kind: r.hasIns && r.hasDel ? 'replace' : r.hasIns ? 'insert' : 'delete',
		blockId: r.blockId,
		offset: r.offset,
		content: r.ins,
		...(r.hasDel ? { deletedText: r.del } : {})
	}));
};

/** Intercept edits in `onBeforeCommit` when `suggesting` mode is active (vetoes non-tracked structural ops). */
const rewriteSuggestingTx = (editor: Editor, tx: Tx): boolean | void => {
	let hasMut = false;
	let hasIns = false;
	let hasMerge = false;
	for (const o of tx.ops) {
		if (o.op === 'splice') ((hasMut = true), (hasIns ||= o.ins !== undefined));
		else if (o.op === 'remove') hasMut = true;
		else if (o.op === 'merge') hasMerge = true;
		else if (o.op !== 'format') return false;
	}
	if (!hasMut) return hasMerge ? false : undefined;

	const { doc } = tx;
	const preSel = editor.selection;
	const rewritten: Op[] = [];
	const shiftByBlock = new Map<BlockId, number>();
	let txSharedId: string | null = null;
	const ensureTxId = () => (txSharedId ??= nextId('s'));
	let firstPureDelete: Point | null = null;

	const markRangeDeleted = (blockId: BlockId, rangeStart: number, rangeEnd: number): number => {
		const blk = doc.block(blockId);
		if (!blk || rangeEnd <= rangeStart) return 0;
		let del = 0;
		let kept = 0;
		let pos = 0;
		for (const run of blk.runs) {
			const end = pos + runLen(run);
			if (end > rangeStart && pos < rangeEnd) {
				const segStart = Math.max(pos, rangeStart);
				const segLen = Math.min(end, rangeEnd) - segStart;
				const at = segStart - del;
				if ('atom' in run || str(run.marks?.[SUGGESTION_INSERT_MARK])) {
					rewritten.push({ op: 'splice', block: blockId, offset: at, del: segLen });
					del += segLen;
				} else {
					rewritten.push({
						op: 'format',
						block: blockId,
						offset: at,
						len: segLen,
						marks: {
							[SUGGESTION_DELETE_MARK]:
								txSharedId ??
								((!hasIns && str(run.marks?.[SUGGESTION_DELETE_MARK])) || ensureTxId())
						}
					});
					kept += segLen;
				}
			}
			if ((pos = end) >= rangeEnd) break;
		}
		return kept;
	};

	for (const op of tx.ops) {
		if (op.op === 'merge') continue;
		if (op.op === 'remove') {
			const seen = new Set<BlockId>();
			const q = [...op.ids];
			for (const id of q) {
				if (seen.has(id) || !doc.block(id)) continue;
				seen.add(id);
				q.push(...doc.children(id));
				markRangeDeleted(id, 0, doc.lengthOf(id));
			}
		} else if (op.op !== 'splice') rewritten.push(op);
		else {
			let shift = shiftByBlock.get(op.block) ?? 0;
			if (op.del > 0) {
				if (!firstPureDelete && op.ins === undefined)
					firstPureDelete = { block: op.block, offset: op.offset };
				const kept = markRangeDeleted(op.block, op.offset + shift, op.offset + shift + op.del);
				if (kept > 0) shiftByBlock.set(op.block, (shift += kept));
			}
			if (op.ins !== undefined) {
				let marks: Marks | undefined;
				if (typeof op.ins === 'string') {
					marks = { ...op.marks };
					delete marks[SUGGESTION_DELETE_MARK];
					marks[SUGGESTION_INSERT_MARK] =
						txSharedId ?? (str(marks[SUGGESTION_INSERT_MARK]) || ensureTxId());
				}
				rewritten.push({
					op: 'splice',
					block: op.block,
					offset: op.offset + shift,
					del: 0,
					ins: op.ins,
					...(marks ? { marks } : {})
				});
			}
		}
	}

	if (!rewritten.length) return false;
	tx.ops.splice(0, tx.ops.length, ...rewritten);

	const sel = tx.selection;
	if (
		shiftByBlock.size &&
		sel &&
		isRange(sel) &&
		(hasIns ||
			(!!firstPureDelete &&
				isRange(preSel) &&
				isCollapsed(preSel) &&
				samePoint(preSel.anchor, firstPureDelete)))
	) {
		const sp = (p: Point) => ({
			block: p.block,
			offset: p.offset + (shiftByBlock.get(p.block) ?? 0)
		});
		if (shiftByBlock.get(sel.anchor.block) || shiftByBlock.get(sel.focus.block))
			tx.selection = { ...sel, anchor: sp(sel.anchor), focus: sp(sel.focus) };
	}
};

const sugMark = (tag: string, cls: string) => ({
	tag,
	class: cls,
	attrs: (v: unknown) => ({ 'data-suggestion-id': str(v) || null })
});
const SUGGESTION_MARKS = /* @__PURE__ */ {
	[SUGGESTION_INSERT_MARK]: /* @__PURE__ */ sugMark('ins', 'v9-suggestion-insert'),
	[SUGGESTION_DELETE_MARK]: /* @__PURE__ */ sugMark('del', 'v9-suggestion-delete')
};

/**
 * Suggestions plugin: registers `suggestionInsert` (`<ins>`) and `suggestionDelete` (`<del>`)
 * marks and intercepts `splice` edits in `onBeforeCommit` whenever `controller.suggesting = true`.
 * Replicates seamlessly across peers via standard Yjs marks on the CRDT backend.
 *
 * @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0.
 */
export const suggestionsPlugin = (): Plugin => (editor) => {
	const bridge = getBridge(editor);
	return {
		marks: SUGGESTION_MARKS,
		onBeforeCommit: (tx) =>
			bridge.suggesting && tx.origin !== SUGGESTION_ORIGIN
				? rewriteSuggestingTx(editor, tx)
				: undefined,
		onDestroy: () => {
			bridge.suggesting = false;
		}
	};
};

type LocalEntry = {
	id: string;
	blockId: BlockId;
	offset: number;
	anchor: Anchor | null;
	content: string;
	replaceLength: number;
	author?: SuggestionAuthor;
	streaming: boolean;
	meta?: Record<string, unknown>;
};

/**
 * Headless suggestions controller supporting both:
 * 1. Local ephemeral AI / streaming suggestions (`add`, `update`, `append`, `accept`, `reject`), and
 * 2. Shared / CRDT tracked suggestions (`controller.suggesting = true`).
 *
 * @deprecated Use `reviewPlugin` from `edytor/review` instead. Will be removed in v10.0.0.
 */
export const createSuggestionsController = (
	editor: Editor,
	opts: SuggestionsControllerOptions = {}
): SuggestionsController => {
	// Ensure suggestion mark descriptors exist even if controller is used standalone.
	for (const [k, v] of Object.entries(SUGGESTION_MARKS))
		if (!editor.marks.has(k)) editor.marks.set(k, v);

	const bridge = getBridge(editor);
	if (opts.suggesting !== undefined) bridge.suggesting = opts.suggesting;
	if (opts.author !== undefined) bridge.author = opts.author;

	const localMap = new Map<string, LocalEntry>();
	const listeners = new Set<(state: SuggestionsState) => void>();

	const resolvePt = (entry: LocalEntry): Point =>
		(entry.anchor ? editor.backend.resolveAnchor(entry.anchor) : null) ?? {
			block: entry.blockId,
			offset: entry.offset
		};

	const resolveEntry = (entry: LocalEntry): Suggestion => {
		const { block: blockId, offset } = resolvePt(entry);
		return {
			id: entry.id,
			mode: 'local',
			kind: entry.replaceLength > 0 ? (entry.content ? 'replace' : 'delete') : 'insert',
			blockId,
			offset,
			content: entry.content,
			...(entry.replaceLength ? { replaceLength: entry.replaceLength } : {}),
			...(entry.author ? { author: entry.author } : {}),
			...(entry.streaming ? { streaming: true } : {}),
			...(entry.meta ? { meta: entry.meta } : {})
		};
	};

	// Per-block incremental cache of tracked suggestion segments — O(|dirty| + |removed|) per edit.
	const trackedByBlock = new Map<BlockId, TrackedSeg[]>();
	let cachedVersion = editor.doc.version;
	const rebuildTrackedCache = () => {
		trackedByBlock.clear();
		for (const id of editor.doc.order()) {
			const segs = scanBlockTracked(editor, id);
			if (segs.length) trackedByBlock.set(id, segs);
		}
		cachedVersion = editor.doc.version;
	};
	rebuildTrackedCache();

	const orderedTracked = (filterId?: string): TrackedSeg[] => {
		if (cachedVersion !== editor.doc.version) rebuildTrackedCache();
		if (!trackedByBlock.size) return [];
		return [...trackedByBlock.keys()]
			.sort((a, b) => editor.doc.indexOf(a) - editor.doc.indexOf(b))
			.flatMap((id) => {
				const arr = trackedByBlock.get(id)!;
				return filterId ? arr.filter((s) => s.id === filterId) : arr;
			});
	};

	const list = (): readonly Suggestion[] => {
		const locals: Suggestion[] = [];
		for (const entry of localMap.values())
			if (editor.doc.block(resolvePt(entry).block)) locals.push(resolveEntry(entry));
		const segs = orderedTracked();
		return segs.length ? [...locals, ...aggregateTracked(segs)] : locals;
	};

	const snapshot = (): SuggestionsState => ({
		suggesting: bridge.suggesting,
		items: list()
	});

	const emit = () => {
		const s = snapshot();
		for (const fn of listeners) fn(s);
	};

	const offChange = editor.onChange((change) => {
		let touched = false;
		if (cachedVersion !== editor.doc.version) {
			for (const id of change.removed) if (trackedByBlock.delete(id)) touched = true;
			for (const id of change.dirty) {
				const next = scanBlockTracked(editor, id);
				if (next.length) (trackedByBlock.set(id, next), (touched = true));
				else if (trackedByBlock.delete(id)) touched = true;
			}
			cachedVersion = editor.doc.version;
		}
		if (touched || localMap.size || trackedByBlock.size) emit();
	});

	const commitTracked = (action: 'accept' | 'reject', filterId?: string): boolean => {
		if (editor.readonly) return false;
		rebuildTrackedCache();
		const segs = orderedTracked(filterId);
		if (!segs.length) return false;

		const isAccept = action === 'accept';
		const stripKind = isAccept ? 'insert' : 'delete';
		const stripMark = isAccept ? SUGGESTION_INSERT_MARK : SUGGESTION_DELETE_MARK;
		const delByBlock = new Map<BlockId, TrackedSeg[]>();

		editor.transact((tx) => {
			for (const seg of segs) {
				if (seg.kind === stripKind)
					tx.format(seg.blockId, seg.offset, seg.len, { [stripMark]: null });
				else {
					let arr = delByBlock.get(seg.blockId);
					if (!arr) delByBlock.set(seg.blockId, (arr = []));
					arr.push(seg);
				}
			}
			for (const [blockId, listForBlock] of delByBlock) {
				listForBlock.sort((a, b) => b.offset - a.offset);
				for (const seg of listForBlock) tx.splice(blockId, seg.offset, seg.len);
			}
		}, SUGGESTION_ORIGIN);

		return true;
	};

	const acceptLocalEntry = (entry: LocalEntry): boolean => {
		if (editor.readonly) return false;
		const target = resolvePt(entry);
		localMap.delete(entry.id);
		if (!editor.doc.block(target.block)) return false;
		const maxLen = editor.doc.lengthOf(target.block);
		const at = clamp0(target.offset, maxLen);
		const del = clamp0(entry.replaceLength, maxLen - at);
		const baseMarks = stripSuggestionMarks(editor.doc.marksAt({ block: target.block, offset: at }));

		editor.transact((tx) => {
			tx.splice(
				target.block,
				at,
				del,
				entry.content || undefined,
				hasKeys(baseMarks) ? baseMarks : undefined
			);
			tx.select(caret(target.block, at + entry.content.length));
		}, SUGGESTION_ORIGIN);
		return true;
	};

	const add = (at: Point, content: string, addOpts: AddSuggestionOptions = {}): Suggestion => {
		const id = addOpts.id ?? nextId('ai');
		const entry: LocalEntry = {
			id,
			blockId: at.block,
			offset: at.offset,
			anchor: editor.backend.anchorAt(at),
			content,
			replaceLength: addOpts.replaceLength ?? 0,
			author: addOpts.author ?? bridge.author,
			streaming: addOpts.streaming ?? false,
			meta: addOpts.meta
		};
		localMap.set(id, entry);
		const sug = resolveEntry(entry);
		emit();
		return sug;
	};

	const mutateLocal = (id: string, fn: (e: LocalEntry) => boolean) => {
		const entry = localMap.get(id);
		return !!entry && (fn(entry) && emit(), true);
	};

	return {
		get suggesting() {
			return bridge.suggesting;
		},
		set suggesting(value: boolean) {
			if (bridge.suggesting === value) return;
			bridge.suggesting = value;
			const sel = editor.selection;
			if (!value && isRange(sel) && isCollapsed(sel)) {
				const p = sel.anchor;
				const curMarks = sel.marks ?? editor.doc.marksAt(p);
				if (SUGGESTION_INSERT_MARK in curMarks || SUGGESTION_DELETE_MARK in curMarks)
					editor.setSelection(caret(p.block, p.offset, stripSuggestionMarks(curMarks)));
			}
			emit();
		},
		get state() {
			return snapshot();
		},
		add,
		update: (id, content) =>
			mutateLocal(id, (e) => e.content !== content && ((e.content = content), true)),
		append: (id, chunk) => mutateLocal(id, (e) => !!chunk && ((e.content += chunk), true)),
		accept: (id) => {
			const local = localMap.get(id);
			return local ? acceptLocalEntry(local) && (emit(), true) : commitTracked('accept', id);
		},
		reject: (id) => (localMap.delete(id) ? (emit(), true) : commitTracked('reject', id)),
		acceptAll: () => {
			if (editor.readonly) return false;
			let changed = false;
			const locals = [...localMap.values()]
				.map((entry) => ({ entry, resolved: resolveEntry(entry) }))
				.sort(
					(a, b) =>
						editor.doc.indexOf(b.resolved.blockId) - editor.doc.indexOf(a.resolved.blockId) ||
						b.resolved.offset - a.resolved.offset
				);
			for (const { entry } of locals) changed = acceptLocalEntry(entry) || changed;
			if (commitTracked('accept')) changed = true;
			if (changed) emit();
			return changed;
		},
		rejectAll: () => {
			let changed = localMap.size > 0;
			if (changed) localMap.clear();
			if (commitTracked('reject')) changed = true;
			if (changed) emit();
			return changed;
		},
		list,
		get: (id) => list().find((s) => s.id === id),
		subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		destroy: () => (offChange(), localMap.clear(), listeners.clear())
	};
};
