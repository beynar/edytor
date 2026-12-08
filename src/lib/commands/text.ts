import { isEditableDef } from '../core/editor.js';
import { hasKeys, portsOf, sameMarks, sliceRuns } from '../core/local.js';
import {
	blocksInRange,
	blocksSelection,
	caret,
	isCollapsed,
	orderedRange,
	unhangRange
} from '../core/selection.js';
import type {
	AtomSpec,
	BlockId,
	BlockRecord,
	DocView,
	Editor,
	Marks,
	Point,
	Tx
} from '../core/types.js';

export type DeleteUnit = 'char' | 'word' | 'line' | 'block';

export const findAncestor = (
	doc: DocView,
	id: BlockId,
	pred: (id: BlockId, b: BlockRecord | undefined) => boolean
): BlockId | null => {
	for (let cur = doc.parentOf(id); cur !== null; cur = doc.parentOf(cur))
		if (pred(cur, doc.block(cur))) return cur;
	return null;
};

export const isDescendantOf = (doc: DocView, id: BlockId, ancestor: BlockId): boolean =>
	findAncestor(doc, id, (cur) => cur === ancestor) !== null;

export const roleOfBlock = (editor: Editor, id: BlockId | null, doc: DocView = editor.doc) =>
	id ? editor.roleOf(doc.block(id)?.type ?? '') : undefined;

const isContainer = (editor: Editor, doc: DocView, id: BlockId | null): boolean =>
	!!roleOfBlock(editor, id, doc)?.container;

const isNonEditable = (editor: Editor, doc: DocView, id: BlockId | null): boolean =>
	!id || !isEditableDef(editor.blocks.get(doc.block(id)?.type ?? ''));

/** Outdent `id` inside `tx`: moves following siblings under `id` (preserving document order), then lifts `id` after its parent. */
export const outdentInTx = (editor: Editor, tx: Tx, id: BlockId): boolean => {
	const d = tx.doc;
	const parent = d.parentOf(id);
	const pPos = parent ? d.positionOf(parent) : null;
	if (!pPos || !editor.canPlace([id], pPos.parent)) return false;
	const sibs = d.children(parent!);
	const idx = sibs.indexOf(id);
	const following = idx >= 0 ? sibs.slice(idx + 1) : [];
	if (following.length && editor.canPlace(following, id))
		tx.move(following, id, d.children(id).length);
	tx.move([id], pPos.parent, pPos.index + 1);
	return true;
};

export const isHiddenInToggle = (doc: DocView, id: BlockId): boolean =>
	findAncestor(doc, id, (_, b) => b?.type === 'toggle' && !b.data.open) !== null;

export const skipNonStops = (
	editor: Editor,
	ord: readonly BlockId[],
	from: number,
	dir: -1 | 1,
	doc: DocView = editor.doc
): number => {
	let i = from;
	while (
		i >= 0 &&
		i < ord.length &&
		(isContainer(editor, doc, ord[i]!) || isHiddenInToggle(doc, ord[i]!))
	)
		i += dir;
	return i;
};

export const unhangEditorRange = (
	editor: Editor,
	r: { start: Point; end: Point },
	doc: DocView = editor.doc
): { start: Point; end: Point } =>
	unhangRange(doc, r, (id) => !isContainer(editor, doc, id) && !isHiddenInToggle(doc, id));

type ColNormFn = (tx: Tx, layoutId: BlockId | null) => readonly BlockId[] | null;
export const registerColumnsNormalizer = (editor: Editor, fn: ColNormFn): void => {
	portsOf(editor).colNorm = fn;
};

export type ShellDeletePort = {
	edgeShell(
		editor: Editor,
		doc: DocView,
		id: BlockId,
		otherId: BlockId,
		atEdge: boolean,
		dir: -1 | 1
	): BlockId | null;
	midAction(
		editor: Editor,
		doc: DocView,
		id: BlockId,
		lastId: BlockId,
		removed: ReadonlySet<BlockId>,
		ancLast: boolean
	): 'clear' | 'skip' | null;
	crossTable(
		editor: Editor,
		doc: DocView,
		curId: BlockId,
		adjId: BlockId
	): { curTable: BlockId | null; cross: boolean };
};
export const registerShellDelete = (editor: Editor, port: ShellDeletePort): void => {
	portsOf(editor).shellDel = port;
};

/** Delete an arbitrary single- or multi-block range inside a transaction, returning the landing point. */
export const deleteRangeInTx = (tx: Tx, start: Point, end: Point, editor?: Editor): Point => {
	const d = tx.doc;
	const editable = (id: BlockId) => !editor || !isNonEditable(editor, d, id);
	if (start.block === end.block) {
		const del = end.offset - start.offset;
		if (del > 0 && editable(start.block)) tx.splice(start.block, start.offset, del);
		return start;
	}
	const spanned = blocksInRange(d, start, end);
	if (!spanned.length) return start;
	const [firstId, lastId] = [spanned[0]!, spanned.at(-1)!];
	const firstRole = editor && roleOfBlock(editor, firstId, d);
	const lastRole = editor && roleOfBlock(editor, lastId, d);
	const firstLen = d.lengthOf(firstId);
	const shell = editor ? (portsOf(editor).shellDel as ShellDeletePort | undefined) : undefined;
	const leadingShell = shell?.edgeShell(editor!, d, firstId, lastId, !start.offset, -1) ?? null;
	const trailingShell =
		shell?.edgeShell(editor!, d, lastId, firstId, end.offset >= d.lengthOf(lastId), 1) ?? null;
	if (!leadingShell && editable(firstId) && start.offset < firstLen)
		tx.splice(firstId, start.offset, firstLen - start.offset);
	if (!trailingShell && editable(lastId) && end.offset > 0) tx.splice(lastId, 0, end.offset);

	const toRemove: BlockId[] = [];
	const removed = new Set<BlockId>();
	const inRemoved = (id: BlockId) =>
		removed.has(id) || findAncestor(d, id, (p) => removed.has(p)) !== null;
	const scheduleRemove = (id: BlockId) => {
		if (!inRemoved(id)) (removed.add(id), toRemove.push(id));
	};
	const clearText = (id: BlockId) => {
		const len = d.lengthOf(id);
		if (len > 0) tx.splice(id, 0, len);
	};

	if (leadingShell) scheduleRemove(leadingShell);
	if (trailingShell) scheduleRemove(trailingShell);
	const lastType = d.block(lastId)?.type;
	const removeLastIsland =
		!trailingShell &&
		(!!lastRole?.island || !!lastRole?.void) &&
		lastType !== 'tableCell' &&
		end.offset >= d.lengthOf(lastId);
	if (removeLastIsland) scheduleRemove(lastId);

	for (const id of spanned.slice(1, -1)) {
		if (inRemoved(id) || isDescendantOf(d, firstId, id)) continue;
		const ancLast = isDescendantOf(d, lastId, id);
		if (ancLast && !trailingShell) {
			clearText(id);
			continue;
		}
		const act = shell?.midAction(editor!, d, id, lastId, removed, ancLast);
		if (act === 'clear') clearText(id);
		else if (act !== 'skip') scheduleRemove(id);
	}

	if (toRemove.length) tx.remove(toRemove, false);
	if (!leadingShell && !start.offset && isDescendantOf(d, lastId, firstId) && !trailingShell) {
		const fp = d.positionOf(firstId);
		const lifted = d.children(firstId).filter((c) => !removed.has(c) && c !== lastId);
		if (fp && lifted.length) tx.move(lifted, fp.parent, fp.index + 1);
	}

	const ancCont = (id: BlockId) => findAncestor(d, id, (c) => isContainer(editor!, d, c));
	const canMerge =
		!leadingShell &&
		!trailingShell &&
		!removeLastIsland &&
		(!editor ||
			(ancCont(firstId) === ancCont(lastId) &&
				![firstRole, lastRole].some((r) => r?.island || r?.void || r?.container)));
	if (canMerge) {
		if (
			!start.offset &&
			!firstLen &&
			!d.children(firstId).some((c) => !removed.has(c)) &&
			d.parentOf(firstId) === d.parentOf(lastId) &&
			d.block(firstId)?.type !== lastType
		) {
			tx.remove([firstId], false);
			return { block: lastId, offset: 0 };
		}
		tx.merge(lastId, firstId);
	}
	return leadingShell && !trailingShell && !removeLastIsland ? { block: lastId, offset: 0 } : start;
};

/** Delete the current selection (range or blocks), returning the resulting caret point. */
export const deleteSelectionInTx = (editor: Editor, tx: Tx, unhang = false): Point | null => {
	const sel = editor.selection;
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const d = tx.doc;
		const ord = d.order();
		const set = new Set(sel.ids);
		const promote = sel.ids.every((id) => !isContainer(editor, d, id));
		const alive = (id: BlockId) =>
			!set.has(id) &&
			!isContainer(editor, d, id) &&
			(promote || !findAncestor(d, id, (c) => set.has(c)));
		const rawIdx = ord.findIndex((id) => set.has(id));
		const firstIdx = rawIdx < 0 ? ord.length : rawIdx;
		const prev = ord.slice(0, firstIdx).findLast(alive);
		const next = ord.slice(firstIdx + 1).find(alive);
		tx.remove(sel.ids, promote);
		return prev
			? { block: prev, offset: d.lengthOf(prev) }
			: next
				? { block: next, offset: 0 }
				: null;
	}
	const raw = orderedRange(tx.doc, sel);
	if (!raw) return null;
	const r = unhang ? unhangEditorRange(editor, raw, tx.doc) : raw;
	return deleteRangeInTx(tx, r.start, r.end, editor);
};

/** Ensure a valid editable insertion point inside `tx`, creating a fresh default block if needed. */
export const ensureCaretInTx = (editor: Editor, tx: Tx, pt: Point | null): Point => {
	const d = tx.doc;
	if (pt && !isNonEditable(editor, d, pt.block)) return pt;
	if (pt && roleOfBlock(editor, pt.block, d)?.void) {
		const pos = d.positionOf(pt.block);
		return {
			block: tx.insert(pos?.parent ?? null, pos ? pos.index + 1 : d.children(null).length, [
				{ type: editor.defaultBlockType }
			])[0]!,
			offset: 0
		};
	}
	const firstEd =
		editor.selection?.kind !== 'blocks'
			? d.order().find((id) => !isNonEditable(editor, d, id))
			: undefined;
	return {
		block: firstEd ?? tx.insert(null, 0, [{ type: editor.defaultBlockType }])[0]!,
		offset: 0
	};
};

export const NON_INHERIT_MARK = /^(?:suggestion|comment(?::|$))/;
export const inheritableMarks = (marks?: Marks): Marks => {
	const out: Marks = {};
	for (const [k, v] of Object.entries(marks ?? {})) if (v && !NON_INHERIT_MARK.test(k)) out[k] = v;
	return out;
};

const caretCarriedMarks = (marks?: Marks): Marks => {
	const out = inheritableMarks(marks);
	delete out.link;
	delete out.code;
	return out;
};

const eachSpan = (
	doc: DocView,
	ids: readonly BlockId[],
	r: { start: Point; end: Point } | null,
	visit: (id: BlockId, from: number, len: number) => boolean | void
) => {
	for (const id of ids) {
		const from = r && id === r.start.block ? r.start.offset : 0;
		const to = r && id === r.end.block ? r.end.offset : doc.lengthOf(id);
		if (to > from && visit(id, from, to - from) === true) return;
	}
};

const marksInsideRange = (doc: DocView, r: { start: Point; end: Point }): Marks => {
	let found: Marks | undefined;
	eachSpan(doc, blocksInRange(doc, r.start, r.end), r, (id, from) => {
		found = inheritableMarks(doc.marksAt({ block: id, offset: from + 1 }));
		return true;
	});
	return found ?? inheritableMarks(doc.marksAt(r.start));
};

/** Insert a fresh block at `(parent, index)` inside `tx` and place the caret at offset 0. */
export const insertDefaultInTx = (
	editor: Editor,
	tx: Tx,
	parent: BlockId | null,
	index: number,
	type = editor.defaultBlockType
): BlockId | undefined => {
	const [id] = tx.insert(parent, index, [{ type }]);
	if (id) tx.select(caret(id, 0));
	return id;
};

/** Replace a block selection in place with a fresh default block at the first selected slot. */
export const replaceBlocksInTx = (
	editor: Editor,
	tx: Tx,
	ids: readonly BlockId[],
	promote?: boolean
): Point => {
	const sorted = [...ids].sort((a, b) => tx.doc.indexOf(a) - tx.doc.indexOf(b));
	const fp = sorted[0] ? tx.doc.positionOf(sorted[0]) : undefined;
	tx.remove(sorted, promote ?? sorted.every((id) => !isContainer(editor, tx.doc, id)));
	return {
		block: tx.insert(fp?.parent ?? null, fp?.index ?? 0, [{ type: editor.defaultBlockType }])[0]!,
		offset: 0
	};
};

const insertionPointInTx = (editor: Editor, tx: Tx): Point =>
	editor.selection?.kind === 'blocks' && editor.selection.ids.length
		? replaceBlocksInTx(editor, tx, editor.selection.ids)
		: ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));

const sampleActiveMarks = (doc: DocView, sel: Editor['selection']): Marks | undefined => {
	const r = sel?.kind === 'range' ? orderedRange(doc, sel) : null;
	if (!r || sel?.kind !== 'range') return undefined;
	return (
		sel.marks ??
		(isCollapsed(sel) ? inheritableMarks(doc.marksAt(r.start)) : marksInsideRange(doc, r))
	);
};

const insertAtSel = (editor: Editor, fn: (tx: Tx, at: Point) => void): boolean =>
	!!editor.transact((tx) => {
		const at = insertionPointInTx(editor, tx);
		if (isNonEditable(editor, tx.doc, at.block)) return false;
		fn(tx, at);
		return true;
	});

/** Insert plain text at the current selection (replacing any expanded range), respecting pending/active marks. */
export const insertText = (editor: Editor, text: string, marks?: Marks): boolean =>
	!!text &&
	insertAtSel(editor, (tx, at) => {
		const raw = marks ?? sampleActiveMarks(tx.doc, editor.selection) ?? {};
		const active =
			!marks && text === '\n' && (raw.code || raw.link)
				? { ...raw, code: undefined, link: undefined }
				: raw;
		tx.splice(at.block, at.offset, 0, text, active);
		tx.select(caret(at.block, at.offset + text.length));
	});

/** Insert an inline atom (length 1 '\uFFFC') at the current selection, preserving active/pending marks. */
export const insertAtom = (editor: Editor, atom: AtomSpec): boolean =>
	insertAtSel(editor, (tx, at) => {
		const sel = editor.selection;
		const raw = sampleActiveMarks(tx.doc, sel);
		const inherited =
			sel?.kind === 'range' && sel.marks !== undefined ? sel.marks : raw && caretCarriedMarks(raw);
		const pending =
			inherited && hasKeys(inherited) ? inherited : sel?.kind === 'range' ? sel.marks : undefined;
		tx.splice(at.block, at.offset, 0, atom);
		tx.select(caret(at.block, at.offset + 1, pending));
	});

const walkMarkSpans = (
	editor: Editor,
	doc: DocView,
	visit: (id: BlockId, from: number, len: number) => boolean | void
) => {
	const sel = editor.selection;
	if (!sel) return;
	const r = sel.kind === 'range' ? orderedRange(doc, sel) : null;
	const ids = (
		sel.kind === 'blocks' ? sel.ids : r ? blocksInRange(doc, r.start, r.end) : []
	).filter((id) => {
		const b = doc.block(id);
		return !!b && b.type !== 'code' && !isNonEditable(editor, doc, id);
	});
	eachSpan(doc, ids, r, visit);
};

const applyMark = (editor: Editor, name: string, value: unknown, toggle?: boolean): boolean => {
	const sel = editor.selection;
	if (!sel) return false;
	const match = (m?: Marks) => m?.[name] === value || (value === true && Boolean(m?.[name]));
	if (sel.kind === 'range' && isCollapsed(sel)) {
		const p = sel.anchor;
		const base = sel.marks ?? inheritableMarks(editor.doc.marksAt(p));
		const v = toggle && match(base) ? null : value;
		const cur = name ? { ...base } : {};
		if (name) {
			if (!v) delete cur[name];
			else cur[name] = v;
		}
		editor.setSelection(caret(p.block, p.offset, cur));
		return true;
	}
	let v = value;
	if (toggle) {
		// bit 0: seen any, bit 1: missing on any, bit 2: seen non-ws, bit 3: missing on non-ws
		let f = 0;
		walkMarkSpans(editor, editor.doc, (id, from, len) => {
			for (const run of sliceRuns(editor.doc.block(id)!.runs, from, from + len)) {
				if ('atom' in run || !run.text) continue;
				const has = match(run.marks);
				f |= 1 | (has ? 0 : 2);
				if (/\S/.test(run.text)) f |= 4 | (has ? 0 : 8);
			}
		});
		if (f & 4 ? !(f & 8) : !!(f & 1) && !(f & 2)) v = null;
	}
	const patch: Marks = name ? { [name]: v } : {};
	if (!name) for (const k of editor.marks.keys()) if (!NON_INHERIT_MARK.test(k)) patch[k] = null;
	let formatted = false;
	return !!editor.transact((tx) => {
		walkMarkSpans(
			editor,
			tx.doc,
			(id, from, len) => ((formatted = true), tx.format(id, from, len, patch))
		);
		return formatted;
	});
};

/** Toggle or set a mark over the current range or blocks selection (or stage pending marks when collapsed). */
export const toggleMark = (editor: Editor, name: string, value: unknown = true): boolean =>
	applyMark(editor, name, value, true);
/** Explicitly set a mark value (or pass `null` to clear; empty `name` clears all inheritable marks) across the selection. */
export const setMark = (editor: Editor, name: string, value: unknown): boolean =>
	applyMark(editor, name, value);
export const clearMarks = (editor: Editor): boolean => applyMark(editor, '', null);

export type TextRulesPort = {
	resetData?: Record<string, Record<string, undefined>>;
	split?: (
		editor: Editor,
		tx: Tx,
		at: Point,
		blk: BlockRecord,
		len: number,
		nextType: string | undefined,
		keepMarks: Marks | undefined
	) => boolean | { type: string; data?: Record<string, unknown> };
	backIsland?: (editor: Editor, tx: Tx, p: Point, blk: BlockRecord) => boolean;
	canMergeForward?: (tx: Tx, p: Point, blk: BlockRecord) => boolean;
};
export const registerTextRules = (editor: Editor, rules: TextRulesPort): void => {
	portsOf(editor).textRules = rules;
};
const getTextRules = (editor: Editor) => portsOf(editor).textRules as TextRulesPort | undefined;
export const resetDataOf = (editor: Editor, type: string) =>
	getTextRules(editor)?.resetData?.[type];

const insertAfterInTx = (editor: Editor, tx: Tx, id: BlockId, type: string): boolean => {
	const pos = tx.doc.positionOf(id);
	return !!pos && !!insertDefaultInTx(editor, tx, pos.parent, pos.index + 1, type);
};

/** Split the block at the current selection (Enter). */
export const splitBlock = (editor: Editor, nextType?: string): boolean => {
	editor.backend.stopCapturing();
	return !!editor.transact((tx) => {
		const d = tx.doc;
		const def = editor.defaultBlockType;
		const prevSel = editor.selection;
		const sm =
			prevSel?.kind === 'range' && prevSel.marks ? caretCarriedMarks(prevSel.marks) : undefined;
		const keepMarks = sm && hasKeys(sm) ? sm : undefined;
		if (prevSel?.kind === 'blocks' && prevSel.ids.length)
			return insertAfterInTx(editor, tx, prevSel.ids.at(-1)!, nextType ?? def);
		const at = deleteSelectionInTx(editor, tx);
		const blk = at ? d.block(at.block) : undefined;
		if (!at || !blk) return false;
		const { block: id, offset } = at;
		const role = editor.roleOf(blk.type);
		if (role?.island)
			return (tx.splice(id, offset, 0, '\n'), tx.select(caret(id, offset + 1)), true);
		if (role?.void) return insertAfterInTx(editor, tx, id, def);
		const len = d.lengthOf(id);
		const ruleRes = getTextRules(editor)?.split?.(editor, tx, at, blk, len, nextType, keepMarks);
		if (ruleRes === true) return true;
		if (!nextType && !len) {
			const parent = d.parentOf(id);
			if (
				parent &&
				!isContainer(editor, d, parent) &&
				blk.type === def &&
				!d.children(id).length &&
				d.children(parent).at(-1) === id &&
				outdentInTx(editor, tx, id)
			)
				return (tx.select(caret(id, 0)), true);
		}
		if (!nextType && !offset && len > 0 && d.children(id).length > 0) {
			const pos = d.positionOf(id);
			if (pos)
				return (
					tx.insert(pos.parent, pos.index, [{ type: def }]),
					tx.select(caret(id, 0, keepMarks)),
					true
				);
		}
		const type = nextType ?? (ruleRes ? ruleRes.type : offset === len ? def : blk.type);
		const newId = tx.split(id, offset, type);
		const data = ruleRes
			? ruleRes.data
			: type === blk.type && hasKeys(blk.data)
				? { ...blk.data }
				: undefined;
		if (data) tx.patch(newId, { data });
		tx.select(caret(newId, 0, keepMarks));
		return true;
	});
};

const mkSeg = (g: 'grapheme' | 'word') =>
	typeof Intl !== 'undefined' && 'Segmenter' in Intl
		? new Intl.Segmenter(undefined, { granularity: g })
		: null;
const graphemeSeg = mkSeg('grapheme');
const wordSeg = mkSeg('word');

const atStrEdge = (s: string, o: number, d: -1 | 1) => (d < 0 ? o <= 0 : o >= s.length);

export const stepGrapheme = (str: string, offset: number, dir: -1 | 1): number => {
	const back = dir < 0;
	if (atStrEdge(str, offset, dir)) return back ? 0 : str.length;
	const c = str.charCodeAt(back ? offset - 1 : offset);
	if (c === 0xfffc) return offset + dir;
	if (graphemeSeg) {
		let prev = 0;
		for (const { index, segment } of graphemeSeg.segment(str)) {
			const end = index + segment.length;
			if (index < offset && end > offset) return back ? index : end;
			if (index >= offset) return back ? prev : end;
			prev = index;
		}
		return back ? prev : str.length;
	}
	const surr = back
		? offset >= 2 && (c & 0xfc00) === 0xdc00
		: offset + 1 < str.length && (c & 0xfc00) === 0xd800;
	return offset + dir * (surr ? 2 : 1);
};

export const stepWord = (str: string, offset: number, dir: -1 | 1): number => {
	const back = dir < 0;
	if (atStrEdge(str, offset, dir)) return back ? 0 : str.length;
	if (str.charCodeAt(back ? offset - 1 : offset) === 10) return offset + dir;
	const edge = back
		? str.lastIndexOf('\n', offset - 1) + 1
		: ((i) => (i < 0 ? str.length : i))(str.indexOf('\n', offset));
	const raw = back ? str.slice(edge, offset) : str.slice(offset, edge);
	const trimmed = back ? raw.replace(/[^\S\n]+$/, '') : raw.replace(/^[^\S\n]+/, '');
	if (!trimmed) return edge;
	const base = back ? edge : offset + (raw.length - trimmed.length);
	if (back ? trimmed.endsWith('\uFFFC') : trimmed.startsWith('\uFFFC'))
		return back ? base + trimmed.length - 1 : base + 1;
	if (wordSeg) {
		const segs = [...wordSeg.segment(trimmed)];
		const [a, b, c] = back
			? [segs.at(-1)!, segs.at(-2), segs.at(-3)]
			: [segs[0]!, segs[1], segs[2]];
		const join = a.isWordLike && b && /['\u2019]/.test(b.segment) && c?.isWordLike;
		return (
			base +
			(back ? (join ? c!.index : a.index) : join ? c!.index + c!.segment.length : a.segment.length)
		);
	}
	return stepGrapheme(str, offset, dir);
};

export const stepLineEdge = (str: string, offset: number, dir: -1 | 1): number => {
	const back = dir < 0;
	if (atStrEdge(str, offset, dir)) return back ? 0 : str.length;
	const nl = back ? str.lastIndexOf('\n', offset - 1) : str.indexOf('\n', offset);
	return nl < 0
		? back
			? 0
			: str.length
		: back
			? nl === offset - 1
				? nl
				: nl + 1
			: nl === offset
				? nl + 1
				: nl;
};

const mergeAcrossInTx = (
	editor: Editor,
	tx: Tx,
	curId: BlockId,
	dir: -1 | 1,
	caretOffset?: number
): boolean => {
	const d = tx.doc;
	const ord = d.order();
	const curIdx = d.indexOf(curId);
	const adjId = ord[curIdx < 0 ? -1 : skipNonStops(editor, ord, curIdx + dir, dir, d)];
	const adjRole = adjId ? roleOfBlock(editor, adjId, d) : undefined;
	if (!adjId || adjRole?.container) return false;
	const normCol = (id: BlockId) =>
		(portsOf(editor).colNorm as ColNormFn | undefined)?.(
			tx,
			findAncestor(d, id, (_, b) => b?.type === 'columns')
		);
	const rm = (id: BlockId) => (tx.remove([id], false), normCol(id));
	const curEmpty = !d.lengthOf(curId) && !d.children(curId).length;
	const { curTable, cross: crossTable } = (
		portsOf(editor).shellDel as ShellDeletePort | undefined
	)?.crossTable(editor, d, curId, adjId) ?? { curTable: null, cross: false };
	if (
		curEmpty &&
		((crossTable && !curTable) ||
			adjRole?.island ||
			(dir > 0 && d.block(curId)?.type !== d.block(adjId)?.type))
	)
		return (rm(curId), tx.select(caret(adjId, dir < 0 ? d.lengthOf(adjId) : 0)), true);
	if (crossTable || adjRole?.island) return false;
	if (adjRole?.void) return (rm(adjId), true);
	const [fromId, intoId] = dir < 0 ? [curId, adjId] : [adjId, curId];
	tx.merge(fromId, intoId);
	normCol(fromId);
	tx.select(caret(intoId, dir < 0 ? d.lengthOf(intoId) : (caretOffset ?? d.lengthOf(intoId))));
	return true;
};

const keepDeletedMarks = (doc: DocView, pt: Point, delMarks?: Marks) =>
	delMarks &&
	hasKeys(delMarks) &&
	(!doc.lengthOf(pt.block) || !sameMarks(caretCarriedMarks(doc.marksAt(pt)), delMarks))
		? delMarks
		: undefined;

const deleteDir = (
	editor: Editor,
	unit: DeleteUnit,
	dir: -1 | 1,
	atBoundary: (tx: Tx, p: Point, blk: BlockRecord, role: ReturnType<Editor['roleOf']>) => boolean
): boolean => {
	const sel = editor.selection;
	if (!sel) return false;
	if (sel.kind === 'blocks' || !isCollapsed(sel)) {
		return !!editor.transact((tx) => {
			const r = sel.kind === 'range' ? orderedRange(tx.doc, sel) : null;
			const delMarks = r ? caretCarriedMarks(marksInsideRange(tx.doc, r)) : undefined;
			const at = deleteSelectionInTx(editor, tx);
			if (at)
				tx.select(
					isNonEditable(editor, tx.doc, at.block) && roleOfBlock(editor, at.block, tx.doc)?.void
						? blocksSelection([at.block])
						: caret(at.block, at.offset, keepDeletedMarks(tx.doc, at, delMarks))
				);
			return true;
		});
	}
	const p = sel.anchor;
	const { block, offset } = p;
	if (dir < 0 ? offset > 0 : offset < editor.doc.lengthOf(block)) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(block);
			const edge =
				unit === 'block'
					? dir < 0
						? 0
						: text.length
					: (unit === 'line' ? stepLineEdge : unit === 'word' ? stepWord : stepGrapheme)(
							text,
							offset,
							dir
						);
			const from = dir < 0 ? edge : offset;
			const delLen = Math.abs(edge - offset);
			if (!delLen) return false;
			const delMarks = caretCarriedMarks(tx.doc.marksAt({ block, offset: from + 1 }));
			tx.splice(block, from, delLen);
			tx.select(caret(block, from, keepDeletedMarks(tx.doc, { block, offset: from }, delMarks)));
			return true;
		});
	}
	editor.backend.stopCapturing();
	return !!editor.transact((tx) => {
		const blk = tx.doc.block(block);
		const role = blk && editor.roleOf(blk.type);
		return !!blk && !role?.void && atBoundary(tx, p, blk, role);
	});
};

/** Delete backward (Backspace): deletes range/blocks, 1 grapheme/word/line/block, or merges into previous block. */
export const deleteBackward = (editor: Editor, unit: DeleteUnit = 'char'): boolean =>
	deleteDir(editor, unit, -1, (tx, p, blk, role) => {
		const d = tx.doc;
		const def = editor.defaultBlockType;
		if (role?.island) return !!getTextRules(editor)?.backIsland?.(editor, tx, p, blk);
		const parent = d.parentOf(p.block);
		if (
			parent &&
			!isContainer(editor, d, parent) &&
			(blk.type !== def || (d.block(parent)?.type !== def && !d.positionOf(p.block)?.index)) &&
			outdentInTx(editor, tx, p.block)
		)
			return (tx.select(caret(p.block, 0)), true);
		if (blk.type !== def)
			return (tx.patch(p.block, { type: def, data: resetDataOf(editor, blk.type) }), true);
		return mergeAcrossInTx(editor, tx, p.block, -1);
	});

/** Delete forward (Delete): deletes range/blocks, 1 grapheme/word/line/block, or merges next block into current. */
export const deleteForward = (editor: Editor, unit: DeleteUnit = 'char'): boolean =>
	deleteDir(
		editor,
		unit,
		1,
		(tx, p, blk, role) =>
			!role?.island &&
			getTextRules(editor)?.canMergeForward?.(tx, p, blk) !== false &&
			mergeAcrossInTx(editor, tx, p.block, 1, p.offset)
	);
