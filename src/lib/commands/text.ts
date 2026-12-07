import { hasKeys } from '../core/local.js';
import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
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

export const findAncestor = (
	doc: DocView,
	id: BlockId,
	pred: (id: BlockId, b: BlockRecord | undefined) => boolean
): BlockId | null => {
	for (let cur = doc.parentOf(id); cur !== null; cur = doc.parentOf(cur)) {
		if (pred(cur, doc.block(cur))) return cur;
	}
	return null;
};

export const isDescendantOf = (doc: DocView, id: BlockId, ancestor: BlockId): boolean =>
	findAncestor(doc, id, (cur) => cur === ancestor) !== null;

export const roleOfBlock = (editor: Editor, id: BlockId | null, doc: DocView = editor.doc) =>
	id ? editor.roleOf(doc.block(id)?.type ?? '') : undefined;

const isContainer = (editor: Editor, doc: DocView, id: BlockId | null): boolean =>
	!!roleOfBlock(editor, id, doc)?.container;

/** Outdent `id` inside `tx`: moves following siblings under `id` (preserving document order), then lifts `id` after its parent. */
export const outdentInTx = (editor: Editor, tx: Tx, id: BlockId): boolean => {
	const d = tx.doc;
	const parent = d.parentOf(id);
	const pPos = parent !== null ? d.positionOf(parent) : null;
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

/** Normalize any `columns` layout whose columns were emptied inside the current transaction (1 atomic undo step). */
export const normalizeColumnsInTx = (
	tx: Tx,
	layoutId: BlockId | null
): readonly BlockId[] | null => {
	const pos =
		layoutId && tx.doc.block(layoutId)?.type === 'columns' ? tx.doc.positionOf(layoutId) : null;
	if (!pos) return null;
	const cols = tx.doc.children(layoutId!);
	const empty: BlockId[] = [];
	const live: BlockId[] = [];
	for (const cid of cols) (tx.doc.children(cid).length ? live : empty).push(cid);
	if (!empty.length && cols.length >= 2) return null;
	if (live.length <= 1) {
		const promoted = live[0] ? tx.doc.children(live[0]) : [];
		if (promoted.length) tx.move(promoted, pos.parent, pos.index);
		tx.remove([layoutId!], false);
		return promoted;
	}
	if (empty.length) tx.remove(empty, false);
	tx.patch(layoutId!, { data: { count: live.length } });
	return [];
};

const enclosingTopShell = (editor: Editor, doc: DocView, id: BlockId): BlockId | null => {
	let top: BlockId | null = null;
	findAncestor(doc, id, (cur) => {
		const r = roleOfBlock(editor, cur, doc);
		if (r?.table || r?.layout) top = cur;
		return false;
	});
	return top;
};

/** Delete an arbitrary single- or multi-block range inside a transaction, returning the landing point. */
export const deleteRangeInTx = (tx: Tx, start: Point, end: Point, editor?: Editor): Point => {
	const { doc } = tx;
	if (start.block === end.block) {
		const del = Math.max(0, end.offset - start.offset);
		if (del > 0) tx.splice(start.block, start.offset, del);
		return start;
	}
	const spanned = blocksInRange(doc, start, end);
	if (!spanned.length) return start;
	const firstId = spanned[0]!;
	const lastId = spanned.at(-1)!;
	const firstRole = editor && roleOfBlock(editor, firstId, doc);
	const lastRole = editor && roleOfBlock(editor, lastId, doc);
	const firstLen = doc.lengthOf(firstId);
	if (!firstRole?.container && start.offset < firstLen)
		tx.splice(firstId, start.offset, firstLen - start.offset);

	const trailingShell = editor ? enclosingTopShell(editor, doc, lastId) : null;
	const nextId = doc.order()[doc.indexOf(lastId) + 1];
	const removeShell =
		!!trailingShell &&
		trailingShell !== enclosingTopShell(editor!, doc, firstId) &&
		end.offset >= doc.lengthOf(lastId) &&
		(!nextId || !isDescendantOf(doc, nextId, trailingShell));

	if (!removeShell && !lastRole?.container && end.offset > 0) tx.splice(lastId, 0, end.offset);

	const toRemove: BlockId[] = [];
	const removed = new Set<BlockId>();
	const scheduleRemove = (id: BlockId) => {
		if (!findAncestor(doc, id, (p) => removed.has(p))) (removed.add(id), toRemove.push(id));
	};
	const clearText = (id: BlockId) => {
		const len = doc.lengthOf(id);
		if (len > 0) tx.splice(id, 0, len);
	};

	if (removeShell && trailingShell) scheduleRemove(trailingShell);
	const removeLastIsland = !!lastRole?.island && end.offset >= doc.lengthOf(lastId) && !removeShell;
	if (removeLastIsland) scheduleRemove(lastId);

	for (const id of spanned.slice(1, -1)) {
		const ancFirst = isDescendantOf(doc, firstId, id);
		const ancLast = isDescendantOf(doc, lastId, id);
		if (removed.has(id) || ancFirst) continue;
		if (ancLast && !removeShell) {
			clearText(id);
			continue;
		}
		if (removeShell && trailingShell && isDescendantOf(doc, id, trailingShell)) continue;
		if (editor) {
			const t = doc.block(id)?.type;
			if (t === 'tableCell') {
				clearText(id);
				continue;
			}
			if (t === 'tableRow') continue;
			if (t === 'column') {
				const pl = doc.parentOf(id);
				if (pl && !removed.has(pl) && isDescendantOf(doc, lastId, pl)) continue;
			}
			if (t && editor.roleOf(t)?.container && (ancLast || ancFirst)) continue;
		}
		scheduleRemove(id);
	}

	if (toRemove.length) tx.remove(toRemove, false);

	if (!start.offset && isDescendantOf(doc, lastId, firstId) && !removeShell) {
		const firstPos = doc.positionOf(firstId);
		const lifted = doc.children(firstId).filter((c) => !removed.has(c) && c !== lastId);
		if (firstPos && lifted.length) tx.move(lifted, firstPos.parent, firstPos.index + 1);
	}

	const canMerge =
		!removeShell &&
		!removeLastIsland &&
		(!editor ||
			(findAncestor(doc, firstId, (c) => isContainer(editor, doc, c)) ===
				findAncestor(doc, lastId, (c) => isContainer(editor, doc, c)) &&
				![firstRole, lastRole].some((r) => r?.island || r?.void || r?.container)));

	if (canMerge) tx.merge(lastId, firstId);
	return start;
};

/** Delete the current selection (range or blocks), returning the resulting caret point. */
export const deleteSelectionInTx = (editor: Editor, tx: Tx): Point | null => {
	const sel = editor.selection;
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const ord = tx.doc.order();
		const set = new Set(sel.ids);
		const promote = sel.ids.every((id) => !isContainer(editor, tx.doc, id));
		const alive = (id: BlockId) =>
			!set.has(id) &&
			!isContainer(editor, tx.doc, id) &&
			(promote || !findAncestor(tx.doc, id, (c) => set.has(c)));
		const firstIdx = Math.min(...sel.ids.map((id) => tx.doc.indexOf(id)).filter((i) => i >= 0));
		const prev = ord.slice(0, firstIdx).findLast(alive);
		const next = ord.slice(firstIdx + 1).find(alive);
		tx.remove(sel.ids, promote);
		return prev
			? { block: prev, offset: tx.doc.lengthOf(prev) }
			: next
				? { block: next, offset: 0 }
				: null;
	}
	const r = orderedRange(tx.doc, sel);
	return r ? deleteRangeInTx(tx, r.start, r.end, editor) : null;
};

/** Ensure a valid insertion point inside `tx`, creating a fresh default block if all blocks were removed. */
export const ensureCaretInTx = (editor: Editor, tx: Tx, pt: Point | null): Point =>
	pt ?? {
		block:
			(editor.selection?.kind !== 'blocks' ? tx.doc.order()[0] : undefined) ??
			tx.insert(null, 0, [{ type: editor.defaultBlockType }])[0]!,
		offset: 0
	};

export const NON_INHERIT_MARK = /^(?:suggestion|comment(?::|$))/;
export const inheritableMarks = (marks?: Marks): Marks => {
	const out: Marks = {};
	for (const [k, v] of Object.entries(marks ?? {})) if (v && !NON_INHERIT_MARK.test(k)) out[k] = v;
	return out;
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
	const firstPos = sorted[0] ? tx.doc.positionOf(sorted[0]) : undefined;
	tx.remove(sorted, promote ?? sorted.every((id) => !isContainer(editor, tx.doc, id)));
	const [id] = tx.insert(firstPos?.parent ?? null, firstPos?.index ?? 0, [
		{ type: editor.defaultBlockType }
	]);
	return { block: id!, offset: 0 };
};

const insertionPointInTx = (editor: Editor, tx: Tx): Point =>
	editor.selection?.kind === 'blocks' && editor.selection.ids.length
		? replaceBlocksInTx(editor, tx, editor.selection.ids)
		: ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));

/** Insert plain text at the current selection (replacing any expanded range), respecting pending/active marks. */
export const insertText = (editor: Editor, text: string, marks?: Marks): boolean =>
	!!text &&
	!!editor.transact((tx) => {
		const sel = editor.selection;
		const raw =
			marks ??
			(sel?.kind === 'range'
				? (sel.marks ?? inheritableMarks(tx.doc.marksAt(orderedRange(tx.doc, sel)!.start)))
				: {});
		const active =
			!marks && text === '\n' && (raw.code || raw.link)
				? { ...raw, code: undefined, link: undefined }
				: raw;
		const at = insertionPointInTx(editor, tx);
		tx.splice(at.block, at.offset, 0, text, active);
		tx.select(caret(at.block, at.offset + text.length));
		return true;
	});

/** Insert an inline atom (length 1 '\uFFFC') at the current selection, preserving active/pending marks. */
export const insertAtom = (editor: Editor, atom: AtomSpec): boolean =>
	!!editor.transact((tx) => {
		const pending = editor.selection?.kind === 'range' ? editor.selection.marks : undefined;
		const at = insertionPointInTx(editor, tx);
		tx.splice(at.block, at.offset, 0, atom);
		tx.select(caret(at.block, at.offset + 1, pending));
		return true;
	});

const walkRangeSpans = (
	doc: DocView,
	r: { start: Point; end: Point },
	visit: (id: BlockId, from: number, len: number) => boolean | void
) => {
	for (const id of blocksInRange(doc, r.start, r.end)) {
		const from = id === r.start.block ? r.start.offset : 0;
		const to = id === r.end.block ? r.end.offset : doc.lengthOf(id);
		if (to > from && visit(id, from, to - from) === true) return;
	}
};

const applyMark = (editor: Editor, name: string, value: unknown, toggle?: boolean): boolean => {
	const sel = editor.selection;
	const r = sel?.kind === 'range' ? orderedRange(editor.doc, sel) : null;
	if (!r || sel?.kind !== 'range') return false;
	const collapsed = isCollapsed(sel);
	const base = () => sel.marks ?? inheritableMarks(editor.doc.marksAt(r.start));
	let v = value;
	if (toggle) {
		let sample: Marks = collapsed ? base() : {};
		if (!collapsed) {
			walkRangeSpans(
				editor.doc,
				r,
				(id, from) => ((sample = editor.doc.marksAt({ block: id, offset: from + 1 })), true)
			);
		}
		v = sample[name] === value || (value === true && Boolean(sample[name])) ? null : value;
	}
	if (collapsed) {
		const cur = name ? { ...base() } : {};
		if (name) {
			if (!v) delete cur[name];
			else cur[name] = v;
		}
		editor.setSelection(caret(r.start.block, r.start.offset, cur));
		return true;
	}
	const patch: Marks = name ? { [name]: v } : {};
	if (!name) for (const k of editor.marks.keys()) if (!NON_INHERIT_MARK.test(k)) patch[k] = null;
	return !!editor.transact(
		(tx) => (walkRangeSpans(tx.doc, r, (id, from, len) => tx.format(id, from, len, patch)), true)
	);
};

/** Toggle or set a mark over the current range selection (or stage pending marks when collapsed). */
export const toggleMark = (editor: Editor, name: string, value: unknown = true): boolean =>
	applyMark(editor, name, value, true);

/** Explicitly set a mark value (or pass `null` to clear; empty `name` clears all inheritable marks) across the selection. */
export const setMark = (editor: Editor, name: string, value: unknown): boolean =>
	applyMark(editor, name, value);
export const clearMarks = (editor: Editor): boolean => applyMark(editor, '', null);

export const CONTINUING_LIST_TYPES = new Set(
	'bullet ordered todo bulleted-list-item numbered-list-item todo-item'.split(' ')
);
const RESET_TODO = { checked: undefined };
export const RESET_BLOCK_DATA: Record<string, Record<string, undefined>> = {
	todo: RESET_TODO,
	'todo-item': RESET_TODO,
	heading: { level: undefined },
	toggle: { open: undefined },
	callout: { icon: undefined, tone: undefined },
	code: { language: undefined }
};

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
		if (editor.selection?.kind === 'blocks' && editor.selection.ids.length) {
			return insertAfterInTx(editor, tx, editor.selection.ids.at(-1)!, nextType ?? def);
		}
		const at = deleteSelectionInTx(editor, tx);
		const blk = at ? d.block(at.block) : undefined;
		if (!at || !blk) return false;
		const role = editor.roleOf(blk.type);
		if (role?.island)
			return (
				tx.splice(at.block, at.offset, 0, '\n'),
				tx.select(caret(at.block, at.offset + 1)),
				true
			);
		if (role?.void) return insertAfterInTx(editor, tx, at.block, def);
		const len = d.lengthOf(at.block);
		if (!nextType && !len) {
			const parent = d.parentOf(at.block);
			const canOutdent = !!parent && !isContainer(editor, d, parent);
			const special =
				CONTINUING_LIST_TYPES.has(blk.type) || blk.type === 'quote' || blk.type === 'callout';
			const trailing =
				canOutdent &&
				blk.type === def &&
				!d.children(at.block).length &&
				d.children(parent).at(-1) === at.block;
			if (special || trailing) {
				if (canOutdent && outdentInTx(editor, tx, at.block))
					return (tx.select(caret(at.block, 0)), true);
				if (special)
					return (
						tx.patch(at.block, { type: def, data: RESET_BLOCK_DATA[blk.type] }),
						tx.select(caret(at.block, 0)),
						true
					);
			}
		}
		if (
			!nextType &&
			at.offset === len &&
			((blk.type === 'toggle' && blk.data?.open) || blk.type === 'callout') &&
			(len || d.children(at.block).length)
		) {
			const kids = d.children(at.block);
			if (kids.length && !d.lengthOf(kids[0]!)) tx.select(caret(kids[0]!, 0));
			else insertDefaultInTx(editor, tx, at.block, 0, def);
			return true;
		}
		const type =
			nextType ??
			(CONTINUING_LIST_TYPES.has(blk.type) ? blk.type : at.offset === len ? def : blk.type);
		const newId = tx.split(at.block, at.offset, type);
		if (type === 'todo' || type === 'todo-item') tx.patch(newId, { data: { checked: false } });
		else if (type === blk.type && hasKeys(blk.data)) tx.patch(newId, { data: { ...blk.data } });
		tx.select(caret(newId, 0));
		return true;
	});
};

const graphemeSeg =
	typeof Intl !== 'undefined' && 'Segmenter' in Intl
		? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
		: null;

export const stepGrapheme = (str: string, offset: number, dir: -1 | 1): number => {
	if (dir < 0 ? offset <= 0 : offset >= str.length) return dir < 0 ? 0 : str.length;
	if (str.charCodeAt(dir < 0 ? offset - 1 : offset) === 0xfffc) return offset + dir;
	if (graphemeSeg) {
		let prev = 0;
		for (const { index, segment } of graphemeSeg.segment(str)) {
			if (index >= offset) return dir < 0 ? prev : index + segment.length;
			prev = index;
		}
		return dir < 0 ? prev : str.length;
	}
	const c = str.charCodeAt(dir < 0 ? offset - 1 : offset);
	const surr =
		dir < 0
			? offset >= 2 && c >= 0xdc00 && c <= 0xdfff
			: offset + 1 < str.length && c >= 0xd800 && c <= 0xdbff;
	return offset + dir * (surr ? 2 : 1);
};

const WORD_SEG = '[\\p{L}\\p{N}_]+|[^\\s\\p{L}\\p{N}_\\uFFFC]+';
const WORD_BACK_RE = new RegExp(`(?:${WORD_SEG})$`, 'u');
const WORD_FWD_RE = new RegExp(`^(?:${WORD_SEG})`, 'u');

export const stepWord = (str: string, offset: number, dir: -1 | 1): number => {
	if (dir < 0) {
		const before = offset > 0 ? str.slice(0, offset).replace(/\s+$/, '') : '';
		if (!before) return 0;
		if (before.endsWith('\uFFFC')) return before.length - 1;
		const m = before.match(WORD_BACK_RE);
		return m ? before.length - m[0].length : stepGrapheme(str, offset, -1);
	}
	if (offset >= str.length) return str.length;
	const after = str.slice(offset);
	const ws = after.match(/^\s*/)![0].length;
	const rest = after.slice(ws);
	if (!rest) return str.length;
	if (rest.startsWith('\uFFFC')) return offset + ws + 1;
	const m = rest.match(WORD_FWD_RE);
	return m ? offset + ws + m[0].length : stepGrapheme(str, offset, 1);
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
	const adjIdx = curIdx < 0 ? -1 : skipNonStops(editor, ord, curIdx + dir, dir, d);
	const adjId = ord[adjIdx];
	const adjRole = adjId ? roleOfBlock(editor, adjId, d) : undefined;
	const tableOf = (id: BlockId) =>
		findAncestor(
			d,
			id,
			(_, b) =>
				!!b && (b.type === 'table' || b.type === 'tableRow' || !!editor.roleOf(b.type)?.table)
		);
	if (!adjId || adjRole?.container || adjRole?.island || tableOf(curId) !== tableOf(adjId))
		return false;
	const colOf = (id: BlockId) => findAncestor(d, id, (_, b) => b?.type === 'columns');
	if (adjRole?.void) {
		const lay = colOf(adjId);
		tx.remove([adjId], false);
		normalizeColumnsInTx(tx, lay);
		return true;
	}
	const [fromId, intoId] = dir < 0 ? [curId, adjId] : [adjId, curId];
	const lay = colOf(fromId);
	const intoOff = dir < 0 ? d.lengthOf(intoId) : (caretOffset ?? d.lengthOf(intoId));
	tx.merge(fromId, intoId);
	normalizeColumnsInTx(tx, lay);
	tx.select(caret(intoId, intoOff));
	return true;
};

const deleteDir = (
	editor: Editor,
	unit: 'char' | 'word',
	dir: -1 | 1,
	atBoundary: (p: Point) => boolean
): boolean => {
	const sel = editor.selection;
	if (!sel) return false;
	if (sel.kind === 'blocks' || !isCollapsed(sel)) {
		return !!editor.transact((tx) => {
			const at = deleteSelectionInTx(editor, tx);
			if (at) tx.select(caret(at.block, at.offset));
			return true;
		});
	}
	const p = sel.anchor;
	if (dir < 0 ? p.offset > 0 : p.offset < editor.doc.lengthOf(p.block)) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(p.block);
			const edge =
				unit === 'word' ? stepWord(text, p.offset, dir) : stepGrapheme(text, p.offset, dir);
			const from = dir < 0 ? edge : p.offset;
			tx.splice(p.block, from, Math.abs(edge - p.offset));
			tx.select(caret(p.block, from));
			return true;
		});
	}
	return atBoundary(p);
};

/** Delete backward (Backspace): deletes range/blocks, 1 grapheme/atom, or merges into previous block. */
export const deleteBackward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean =>
	deleteDir(editor, unit, -1, (p) => {
		editor.backend.stopCapturing();
		return !!editor.transact((tx) => {
			const d = tx.doc;
			const def = editor.defaultBlockType;
			const blk = d.block(p.block);
			const role = blk && editor.roleOf(blk.type);
			if (!blk || role?.void) return false;
			if (role?.island) {
				if (blk.type !== 'code' || d.lengthOf(p.block)) return false;
				tx.patch(p.block, { type: def, data: RESET_BLOCK_DATA.code });
				return (tx.select(caret(p.block, 0)), true);
			}
			const parent = d.parentOf(p.block);
			if (
				parent &&
				!isContainer(editor, d, parent) &&
				(blk.type !== def || (d.block(parent)?.type !== def && !d.positionOf(p.block)?.index)) &&
				outdentInTx(editor, tx, p.block)
			) {
				return (tx.select(caret(p.block, 0)), true);
			}
			if (blk.type !== def)
				return (tx.patch(p.block, { type: def, data: RESET_BLOCK_DATA[blk.type] }), true);
			return mergeAcrossInTx(editor, tx, p.block, -1);
		});
	});

/** Delete forward (Delete): deletes range/blocks, 1 grapheme/atom, or merges next block into current. */
export const deleteForward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean =>
	deleteDir(
		editor,
		unit,
		1,
		(p) =>
			!!editor.transact((tx) => {
				const blk = tx.doc.block(p.block);
				const role = blk && editor.roleOf(blk.type);
				if (!blk || role?.island || role?.void) return false;
				if (blk.type === 'toggle' && !blk.data.open && tx.doc.children(p.block).length)
					return false;
				return mergeAcrossInTx(editor, tx, p.block, 1, p.offset);
			})
	);
