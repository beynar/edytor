import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
import type { AtomSpec, BlockId, DocView, Editor, Marks, Point, Tx } from '../core/types.js';

/** Outdent `id` inside `tx`: moves following siblings under `id` (preserving document order), then lifts `id` after its parent. */
export const outdentInTx = (editor: Editor, tx: Tx, id: BlockId): boolean => {
	const parent = tx.doc.parentOf(id);
	if (parent === null) return false;
	const parentPos = tx.doc.positionOf(parent);
	if (!parentPos || !editor.canPlace([id], parentPos.parent)) return false;
	const siblings = tx.doc.children(parent);
	const idx = siblings.indexOf(id);
	const following = idx >= 0 ? siblings.slice(idx + 1) : [];
	if (following.length && editor.canPlace(following, id)) {
		tx.move(following, id, tx.doc.children(id).length);
	}
	tx.move([id], parentPos.parent, parentPos.index + 1);
	return true;
};

export const isHiddenInToggle = (doc: DocView, id: BlockId): boolean => {
	let cur = doc.parentOf(id);
	while (cur !== null) {
		const b = doc.block(cur);
		if (b?.type === 'toggle' && !b.data.open) return true;
		cur = doc.parentOf(cur);
	}
	return false;
};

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
		(editor.roleOf(doc.block(ord[i]!)?.type ?? '')?.container || isHiddenInToggle(doc, ord[i]!))
	) {
		i += dir;
	}
	return i;
};

const isStructuralContainer = (editor: Editor, doc: DocView, id: BlockId | null): boolean => {
	if (!id) return false;
	const b = doc.block(id);
	return !!b && !!editor.roleOf(b.type)?.container;
};

const enclosingStructuralContainer = (
	editor: Editor,
	doc: DocView,
	id: BlockId
): BlockId | null => {
	let cur = doc.parentOf(id);
	while (cur !== null) {
		if (isStructuralContainer(editor, doc, cur)) return cur;
		cur = doc.parentOf(cur);
	}
	return null;
};

const enclosingTableContainer = (editor: Editor, doc: DocView, id: BlockId): BlockId | null => {
	let cur = doc.parentOf(id);
	while (cur !== null) {
		const b = doc.block(cur);
		if (b && (b.type === 'table' || b.type === 'tableRow' || editor.roleOf(b.type)?.table)) {
			return cur;
		}
		cur = doc.parentOf(cur);
	}
	return null;
};

/** Normalize any `columns` layout whose columns were emptied inside the current transaction (1 atomic undo step). */
const normalizeColumnsInTx = (tx: Tx, layoutId: BlockId | null) => {
	if (!layoutId || tx.doc.block(layoutId)?.type !== 'columns') return;
	const pos = tx.doc.positionOf(layoutId);
	if (!pos) return;
	const cols = tx.doc.children(layoutId);
	const emptyCols = cols.filter((cid) => tx.doc.children(cid).length === 0);
	const nonEmptyCols = cols.filter((cid) => tx.doc.children(cid).length > 0);
	if (emptyCols.length === 0 && cols.length >= 2) return;
	if (nonEmptyCols.length === 0) {
		tx.remove([layoutId], false);
		return;
	}
	if (nonEmptyCols.length === 1) {
		const promoted = tx.doc.children(nonEmptyCols[0]!);
		if (promoted.length) tx.move(promoted, pos.parent, pos.index);
		tx.remove([layoutId], false);
		return;
	}
	if (emptyCols.length) tx.remove(emptyCols, false);
	tx.patch(layoutId, { data: { count: nonEmptyCols.length } });
};

const enclosingColumnsLayout = (doc: DocView, id: BlockId): BlockId | null => {
	let cur = doc.parentOf(id);
	while (cur !== null) {
		if (doc.block(cur)?.type === 'columns') return cur;
		cur = doc.parentOf(cur);
	}
	return null;
};

const enclosingTopShell = (editor: Editor, doc: DocView, id: BlockId): BlockId | null => {
	let cur = doc.parentOf(id);
	let top: BlockId | null = null;
	while (cur !== null) {
		const b = doc.block(cur);
		const role = b ? editor.roleOf(b.type) : undefined;
		if (role?.table || role?.layout) top = cur;
		cur = doc.parentOf(cur);
	}
	return top;
};

export const isDescendantOf = (doc: DocView, id: BlockId, ancestor: BlockId): boolean => {
	let cur = doc.parentOf(id);
	while (cur !== null) {
		if (cur === ancestor) return true;
		cur = doc.parentOf(cur);
	}
	return false;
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

	const firstRole = editor ? editor.roleOf(doc.block(firstId)?.type ?? '') : undefined;
	const lastRole = editor ? editor.roleOf(doc.block(lastId)?.type ?? '') : undefined;
	const firstLen = doc.lengthOf(firstId);
	if (!firstRole?.container && start.offset < firstLen) {
		tx.splice(firstId, start.offset, firstLen - start.offset);
	}

	// Check if lastId sits inside a trailing table/columns shell that is 100% spanned from before it.
	const trailingShell = editor ? enclosingTopShell(editor, doc, lastId) : null;
	let removeTrailingShell = false;
	if (
		trailingShell &&
		trailingShell !== (editor ? enclosingTopShell(editor, doc, firstId) : null) &&
		end.offset >= doc.lengthOf(lastId)
	) {
		const ord = doc.order();
		const lastIdx = doc.indexOf(lastId);
		const nextId = lastIdx >= 0 ? ord[lastIdx + 1] : undefined;
		if (!nextId || !isDescendantOf(doc, nextId, trailingShell)) {
			removeTrailingShell = true;
		}
	}

	if (!removeTrailingShell && !lastRole?.container && end.offset > 0) {
		tx.splice(lastId, 0, end.offset);
	}

	const ancestorsOfLast = new Set<BlockId>();
	let cur = doc.parentOf(lastId);
	while (cur !== null) {
		ancestorsOfLast.add(cur);
		cur = doc.parentOf(cur);
	}
	const ancestorsOfFirst = new Set<BlockId>();
	cur = doc.parentOf(firstId);
	while (cur !== null) {
		ancestorsOfFirst.add(cur);
		cur = doc.parentOf(cur);
	}

	const toRemove: BlockId[] = [];
	const removedSet = new Set<BlockId>();
	const scheduleRemove = (id: BlockId) => {
		let p = doc.parentOf(id);
		while (p !== null) {
			if (removedSet.has(p)) return;
			p = doc.parentOf(p);
		}
		removedSet.add(id);
		toRemove.push(id);
	};

	if (removeTrailingShell && trailingShell) {
		scheduleRemove(trailingShell);
	}

	for (const id of spanned.slice(1, -1)) {
		if (removedSet.has(id)) continue;
		if (ancestorsOfFirst.has(id)) continue;
		if (ancestorsOfLast.has(id) && !removeTrailingShell) {
			const len = doc.lengthOf(id);
			if (len > 0) tx.splice(id, 0, len);
			continue;
		}
		if (removeTrailingShell && trailingShell && isDescendantOf(doc, id, trailingShell)) continue;

		if (editor) {
			const blk = doc.block(id);
			const role = blk ? editor.roleOf(blk.type) : undefined;
			// Inside a partially spanned table: clear cell text rather than removing cells/rows (keeps grid rectangular).
			if (blk?.type === 'tableCell') {
				const len = doc.lengthOf(id);
				if (len > 0) tx.splice(id, 0, len);
				continue;
			}
			if (blk?.type === 'tableRow') continue;
			// Inside a partially spanned columns layout: remove spanned children and let columnsPlugin prune empty columns.
			if (blk?.type === 'column') {
				const parentLayout = doc.parentOf(id);
				if (parentLayout && !removedSet.has(parentLayout) && ancestorsOfLast.has(parentLayout)) {
					continue;
				}
			}
			if (role?.container && (ancestorsOfLast.has(id) || ancestorsOfFirst.has(id))) continue;
		}
		scheduleRemove(id);
	}

	if (toRemove.length) tx.remove(toRemove, false);

	const canMerge =
		!removeTrailingShell &&
		(!editor ||
			(enclosingStructuralContainer(editor, doc, firstId) ===
				enclosingStructuralContainer(editor, doc, lastId) &&
				!firstRole?.island &&
				!lastRole?.island &&
				!firstRole?.void &&
				!lastRole?.void &&
				!firstRole?.container &&
				!lastRole?.container));

	if (canMerge) {
		tx.merge(lastId, firstId);
	}
	return start;
};

/** Delete the current selection (range or blocks), returning the resulting caret point. */
export const deleteSelectionInTx = (editor: Editor, tx: Tx): Point | null => {
	const sel = editor.selection;
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const ord = tx.doc.order();
		const set = new Set(sel.ids);
		const firstIdx = Math.min(...sel.ids.map((id) => tx.doc.indexOf(id)).filter((i) => i >= 0));
		const prev = ord.slice(0, firstIdx).findLast((id) => !set.has(id));
		const next = ord.slice(firstIdx + 1).find((id) => !set.has(id));
		tx.remove(sel.ids, false);
		if (prev) return { block: prev, offset: tx.doc.lengthOf(prev) };
		if (next) return { block: next, offset: 0 };
		return null;
	}
	const r = orderedRange(tx.doc, sel);
	if (!r) return null;
	return deleteRangeInTx(tx, r.start, r.end, editor);
};

/** Ensure a valid insertion point inside `tx`, creating a fresh default block if all blocks were removed. */
export const ensureCaretInTx = (editor: Editor, tx: Tx, pt: Point | null): Point => {
	if (pt) return pt;
	if (editor.selection?.kind !== 'blocks' && tx.doc.order().length > 0) {
		return { block: tx.doc.order()[0]!, offset: 0 };
	}
	const [id] = tx.insert(null, 0, [{ type: editor.defaultBlockType }]);
	return { block: id!, offset: 0 };
};

export const NON_INHERIT_MARK = /^(?:suggestion|comment(?::|$))/;
const inheritableMarks = (marks?: Marks): Marks => {
	const out: Marks = {};
	if (marks) {
		for (const [k, v] of Object.entries(marks)) {
			if (v && !NON_INHERIT_MARK.test(k)) out[k] = v;
		}
	}
	return out;
};

/** Insert plain text at the current selection (replacing any expanded range), respecting pending/active marks. */
export const insertText = (editor: Editor, text: string, marks?: Marks): boolean => {
	if (!text) return false;
	return !!editor.transact((tx) => {
		const sel = editor.selection;
		const rawMarks =
			marks ??
			(sel?.kind === 'range'
				? (sel.marks ?? inheritableMarks(tx.doc.marksAt(orderedRange(tx.doc, sel)!.start)))
				: {});
		const activeMarks =
			!marks && text === '\n' && (rawMarks.code || rawMarks.link)
				? { ...rawMarks, code: undefined, link: undefined }
				: rawMarks;
		const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
		tx.splice(at.block, at.offset, 0, text, activeMarks);
		tx.select(caret(at.block, at.offset + text.length));
		return true;
	});
};

/** Insert an inline atom (length 1 '\uFFFC') at the current selection, preserving active/pending marks. */
export const insertAtom = (editor: Editor, atom: AtomSpec): boolean =>
	!!editor.transact((tx) => {
		const sel = editor.selection;
		const pendingMarks = sel?.kind === 'range' ? sel.marks : undefined;
		const at = ensureCaretInTx(editor, tx, deleteSelectionInTx(editor, tx));
		tx.splice(at.block, at.offset, 0, atom);
		tx.select(caret(at.block, at.offset + 1, pendingMarks));
		return true;
	});

/** Toggle or set a mark over the current range selection (or stage pending marks when collapsed). */
export const toggleMark = (editor: Editor, name: string, value: unknown = true): boolean => {
	const sel = editor.selection;
	if (sel?.kind !== 'range') return false;
	const r = orderedRange(editor.doc, sel);
	if (!r) return false;
	if (isCollapsed(sel)) {
		const cur = sel.marks ?? inheritableMarks(editor.doc.marksAt(r.start));
		const next = { ...cur };
		if (next[name] === value || (value === true && next[name])) delete next[name];
		else next[name] = value;
		editor.setSelection(caret(r.start.block, r.start.offset, next));
		return true;
	}
	return !!editor.transact((tx) => {
		const spanned = blocksInRange(tx.doc, r.start, r.end);
		let samplePt: Point | null = null;
		for (const id of spanned) {
			const from = id === r.start.block ? r.start.offset : 0;
			const to = id === r.end.block ? r.end.offset : tx.doc.lengthOf(id);
			if (to > from) {
				samplePt = { block: id, offset: from + 1 };
				break;
			}
		}
		const firstMarks = samplePt ? tx.doc.marksAt(samplePt) : {};
		const clearing = firstMarks[name] === value || (value === true && Boolean(firstMarks[name]));
		const patch: Marks = { [name]: clearing ? null : value };
		for (const id of spanned) {
			const from = id === r.start.block ? r.start.offset : 0;
			const to = id === r.end.block ? r.end.offset : tx.doc.lengthOf(id);
			if (to > from) tx.format(id, from, to - from, patch);
		}
		return true;
	});
};

/** Explicitly set a mark value (or pass `null` to clear) across the selection. */
export const setMark = (editor: Editor, name: string, value: unknown): boolean => {
	const sel = editor.selection;
	if (sel?.kind !== 'range') return false;
	const r = orderedRange(editor.doc, sel);
	if (!r) return false;
	if (isCollapsed(sel)) {
		const cur = { ...(sel.marks ?? inheritableMarks(editor.doc.marksAt(r.start))) };
		if (value === null || value === undefined || value === false) delete cur[name];
		else cur[name] = value;
		editor.setSelection(caret(r.start.block, r.start.offset, cur));
		return true;
	}
	return !!editor.transact((tx) => {
		for (const id of blocksInRange(tx.doc, r.start, r.end)) {
			const from = id === r.start.block ? r.start.offset : 0;
			const to = id === r.end.block ? r.end.offset : tx.doc.lengthOf(id);
			if (to > from) tx.format(id, from, to - from, { [name]: value });
		}
		return true;
	});
};

const CONTINUING_LIST_TYPES = new Set(['bullet', 'ordered', 'todo']);

/** Split the block at the current selection (Enter). */
export const splitBlock = (editor: Editor, nextType?: string): boolean => {
	editor.backend.stopCapturing();
	return !!editor.transact((tx) => {
		// Enter while a block selection (e.g. void divider/equation/image) is active inserts a
		// fresh paragraph right after the last selected block instead of deleting the selection.
		if (editor.selection?.kind === 'blocks' && editor.selection.ids.length > 0) {
			const lastId = editor.selection.ids[editor.selection.ids.length - 1]!;
			const pos = tx.doc.positionOf(lastId);
			if (!pos) return false;
			const [newId] = tx.insert(pos.parent, pos.index + 1, [
				{ type: nextType ?? editor.defaultBlockType }
			]);
			if (newId) tx.select(caret(newId, 0));
			return true;
		}

		const at = deleteSelectionInTx(editor, tx);
		if (!at) return false;
		const blk = tx.doc.block(at.block);
		if (!blk) return false;
		const role = editor.roleOf(blk.type);

		// Island blocks (e.g. tableCell, code) never split on Enter — insert a soft newline inside.
		if (role?.island) {
			tx.splice(at.block, at.offset, 0, '\n');
			tx.select(caret(at.block, at.offset + 1));
			return true;
		}

		// Void blocks with editable captions (e.g. image, custom widgets): never split the void;
		// insert a fresh default paragraph right after the void block instead.
		if (role?.void) {
			const pos = tx.doc.positionOf(at.block);
			if (!pos) return false;
			const [newId] = tx.insert(pos.parent, pos.index + 1, [{ type: editor.defaultBlockType }]);
			if (newId) tx.select(caret(newId, 0));
			return true;
		}

		const len = tx.doc.lengthOf(at.block);
		// Pressing Enter on an empty list/quote/callout item outdents (if nested) or exits to paragraph.
		if (
			!nextType &&
			len === 0 &&
			(CONTINUING_LIST_TYPES.has(blk.type) || blk.type === 'quote' || blk.type === 'callout')
		) {
			const parent = tx.doc.parentOf(at.block);
			if (
				parent &&
				!isStructuralContainer(editor, tx.doc, parent) &&
				outdentInTx(editor, tx, at.block)
			) {
				tx.select(caret(at.block, 0));
				return true;
			}
			tx.patch(at.block, {
				type: editor.defaultBlockType,
				data: blk.type === 'todo' ? { checked: undefined } : undefined
			});
			tx.select(caret(at.block, 0));
			return true;
		}

		// Enter at the end of an open `toggle` or `callout` enters (or creates) its first child paragraph.
		if (
			!nextType &&
			at.offset === len &&
			((blk.type === 'toggle' && Boolean(blk.data?.open)) || blk.type === 'callout') &&
			(len > 0 || tx.doc.children(at.block).length > 0)
		) {
			const kids = tx.doc.children(at.block);
			if (kids.length > 0 && tx.doc.lengthOf(kids[0]!) === 0) {
				tx.select(caret(kids[0]!, 0));
			} else {
				const [childId] = tx.insert(at.block, 0, [{ type: editor.defaultBlockType }]);
				if (childId) tx.select(caret(childId, 0));
			}
			return true;
		}

		const type =
			nextType ??
			(CONTINUING_LIST_TYPES.has(blk.type)
				? blk.type
				: at.offset === len
					? editor.defaultBlockType
					: blk.type);
		const newId = tx.split(at.block, at.offset, type);
		if (type === 'todo') {
			tx.patch(newId, { data: { checked: false } });
		} else if (type === blk.type && Object.keys(blk.data).length > 0) {
			tx.patch(newId, { data: { ...blk.data } });
		}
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
	return dir < 0
		? offset >= 2 && c >= 0xdc00 && c <= 0xdfff
			? offset - 2
			: offset - 1
		: offset + 1 < str.length && c >= 0xd800 && c <= 0xdbff
			? offset + 2
			: offset + 1;
};

export const stepWord = (str: string, offset: number, dir: -1 | 1): number => {
	if (dir < 0) {
		if (offset <= 0) return 0;
		const before = str.slice(0, offset).replace(/\s+$/, '');
		if (!before) return 0;
		if (before.endsWith('\uFFFC')) return before.length - 1;
		const m = before.match(/(?:[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_\uFFFC]+)$/u);
		return m ? before.length - m[0].length : stepGrapheme(str, offset, -1);
	}
	if (offset >= str.length) return str.length;
	const after = str.slice(offset);
	const ws = after.match(/^\s*/)?.[0].length ?? 0;
	const rest = after.slice(ws);
	if (!rest) return str.length;
	if (rest.startsWith('\uFFFC')) return offset + ws + 1;
	const m = rest.match(/^(?:[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_\uFFFC]+)/u);
	return m ? offset + ws + m[0].length : stepGrapheme(str, offset, 1);
};

const deleteExpanded = (editor: Editor): boolean =>
	!!editor.transact((tx) => {
		const at = deleteSelectionInTx(editor, tx);
		if (at) tx.select(caret(at.block, at.offset));
		return true;
	});

/** Delete backward (Backspace): deletes range/blocks, 1 grapheme/atom, or merges into previous block. */
export const deleteBackward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean => {
	const sel = editor.selection;
	if (!sel) return false;
	if (sel.kind === 'blocks' || !isCollapsed(sel)) return deleteExpanded(editor);
	const p = sel.anchor;
	if (p.offset > 0) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(p.block);
			const from =
				unit === 'word' ? stepWord(text, p.offset, -1) : stepGrapheme(text, p.offset, -1);
			tx.splice(p.block, from, p.offset - from);
			tx.select(caret(p.block, from));
			return true;
		});
	}
	// At start of block: guard islands/voids, outdent nested items, reset non-paragraph, or merge safely
	editor.backend.stopCapturing();
	return !!editor.transact((tx) => {
		const blk = tx.doc.block(p.block);
		if (!blk) return false;
		const role = editor.roleOf(blk.type);

		// Never turn a void block (e.g. image caption) into a paragraph or merge it on Backspace at 0.
		if (role?.void) return false;

		// Island blocks (e.g. tableCell, code): tableCell never merges/converts; empty code resets to paragraph.
		if (role?.island) {
			if (blk.type === 'code' && tx.doc.lengthOf(p.block) === 0) {
				tx.patch(p.block, { type: editor.defaultBlockType, data: { language: undefined } });
				tx.select(caret(p.block, 0));
				return true;
			}
			return false;
		}

		// Outdent a nested block (non-container parent) before converting or merging.
		const parent = tx.doc.parentOf(p.block);
		if (
			parent &&
			!isStructuralContainer(editor, tx.doc, parent) &&
			blk.type !== editor.defaultBlockType &&
			outdentInTx(editor, tx, p.block)
		) {
			tx.select(caret(p.block, 0));
			return true;
		}

		if (blk.type !== editor.defaultBlockType) {
			tx.patch(p.block, {
				type: editor.defaultBlockType,
				data:
					blk.type === 'todo'
						? { checked: undefined }
						: blk.type === 'heading'
							? { level: undefined }
							: undefined
			});
			return true;
		}

		// Find previous visible non-container block in document order
		const ord = tx.doc.order();
		const prevIdx = skipNonStops(editor, ord, tx.doc.indexOf(p.block) - 1, -1, tx.doc);
		if (prevIdx < 0) return false;
		const prevId = ord[prevIdx]!;
		const prevBlk = tx.doc.block(prevId);
		if (!prevBlk) return false;

		// Never merge across table boundaries or into an island (tableCell/code).
		// Cross-column merges ARE allowed and dissolve emptied columns/layouts atomically in this tx.
		const myTable = enclosingTableContainer(editor, tx.doc, p.block);
		const prevTable = enclosingTableContainer(editor, tx.doc, prevId);
		if (myTable !== prevTable || editor.roleOf(prevBlk.type)?.island) {
			return false;
		}

		const myLayout = enclosingColumnsLayout(tx.doc, p.block);
		if (editor.roleOf(prevBlk.type)?.void) {
			tx.remove([prevId], false);
			normalizeColumnsInTx(tx, enclosingColumnsLayout(tx.doc, prevId));
			return true;
		}
		const prevLen = tx.doc.lengthOf(prevId);
		tx.merge(p.block, prevId);
		normalizeColumnsInTx(tx, myLayout);
		tx.select(caret(prevId, prevLen));
		return true;
	});
};

/** Delete forward (Delete): deletes range/blocks, 1 grapheme/atom, or merges next block into current. */
export const deleteForward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean => {
	const sel = editor.selection;
	if (!sel) return false;
	if (sel.kind === 'blocks' || !isCollapsed(sel)) return deleteExpanded(editor);
	const p = sel.anchor;
	const len = editor.doc.lengthOf(p.block);
	if (p.offset < len) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(p.block);
			const to = unit === 'word' ? stepWord(text, p.offset, 1) : stepGrapheme(text, p.offset, 1);
			tx.splice(p.block, p.offset, to - p.offset);
			tx.select(caret(p.block, p.offset));
			return true;
		});
	}
	return !!editor.transact((tx) => {
		const blk = tx.doc.block(p.block);
		if (!blk) return false;
		const role = editor.roleOf(blk.type);
		if (role?.island || role?.void) return false;

		// Never pull hidden children out of a collapsed toggle on Delete.
		if (blk.type === 'toggle' && !blk.data.open && tx.doc.children(p.block).length > 0) {
			return false;
		}

		const ord = tx.doc.order();
		const nextIdx = skipNonStops(editor, ord, tx.doc.indexOf(p.block) + 1, 1, tx.doc);
		if (nextIdx <= 0 || nextIdx >= ord.length) return false;
		const nextId = ord[nextIdx]!;
		const nextBlk = tx.doc.block(nextId);
		if (!nextBlk) return false;
		const nextRole = editor.roleOf(nextBlk.type);
		// Never merge across table boundaries or into an island (tableCell, code).
		// Cross-column merges ARE allowed and dissolve emptied columns/layouts atomically.
		const myTable = enclosingTableContainer(editor, tx.doc, p.block);
		const nextTable = enclosingTableContainer(editor, tx.doc, nextId);
		if (nextRole?.container || nextRole?.island || myTable !== nextTable) return false;

		const nextLayout = enclosingColumnsLayout(tx.doc, nextId);
		if (nextRole?.void) {
			tx.remove([nextId], false);
			normalizeColumnsInTx(tx, nextLayout);
			return true;
		}
		tx.merge(nextId, p.block);
		normalizeColumnsInTx(tx, nextLayout);
		tx.select(caret(p.block, p.offset));
		return true;
	});
};
