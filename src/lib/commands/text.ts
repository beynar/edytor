import { blocksInRange, caret, isCollapsed, orderedRange } from '../core/selection.js';
import type { AtomSpec, BlockId, Editor, Marks, Point, Tx } from '../core/types.js';

/** Delete an arbitrary single- or multi-block range inside a transaction, returning the landing point. */
export const deleteRangeInTx = (tx: Tx, start: Point, end: Point): Point => {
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
	const firstLen = doc.lengthOf(firstId);
	if (start.offset < firstLen) tx.splice(firstId, start.offset, firstLen - start.offset);
	if (end.offset > 0) tx.splice(lastId, 0, end.offset);
	// Remove intermediate blocks (excluding ancestors of lastId)
	const ancestorsOfLast = new Set<BlockId>();
	let cur = doc.parentOf(lastId);
	while (cur !== null) {
		ancestorsOfLast.add(cur);
		cur = doc.parentOf(cur);
	}
	const middle = spanned.slice(1, -1).filter((id) => !ancestorsOfLast.has(id));
	if (middle.length) tx.remove(middle, false);
	tx.merge(lastId, firstId);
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
	return deleteRangeInTx(tx, r.start, r.end);
};

/** Insert plain text at the current selection (replacing any expanded range), respecting pending/active marks. */
export const insertText = (editor: Editor, text: string, marks?: Marks): boolean => {
	if (!text) return false;
	return !!editor.transact((tx) => {
		const sel = editor.selection;
		const rawMarks =
			marks ??
			(sel?.kind === 'range'
				? (sel.marks ?? tx.doc.marksAt(orderedRange(tx.doc, sel)!.start))
				: {});
		const activeMarks =
			!marks && text === '\n' && (rawMarks.code || rawMarks.link)
				? { ...rawMarks, code: undefined, link: undefined }
				: rawMarks;
		const at = deleteSelectionInTx(editor, tx) ?? {
			block: tx.doc.order()[0]!,
			offset: 0
		};
		tx.splice(at.block, at.offset, 0, text, activeMarks);
		tx.select(caret(at.block, at.offset + text.length));
		return true;
	});
};

/** Insert an inline atom (length 1 '\uFFFC') at the current selection. */
export const insertAtom = (editor: Editor, atom: AtomSpec): boolean =>
	!!editor.transact((tx) => {
		const at = deleteSelectionInTx(editor, tx) ?? {
			block: tx.doc.order()[0]!,
			offset: 0
		};
		tx.splice(at.block, at.offset, 0, atom);
		tx.select(caret(at.block, at.offset + 1));
		return true;
	});

/** Toggle or set a mark over the current range selection (or stage pending marks when collapsed). */
export const toggleMark = (editor: Editor, name: string, value: unknown = true): boolean => {
	const sel = editor.selection;
	if (sel?.kind !== 'range') return false;
	const r = orderedRange(editor.doc, sel);
	if (!r) return false;
	if (isCollapsed(sel)) {
		const cur = sel.marks ?? editor.doc.marksAt(r.start);
		const next = { ...cur };
		if (next[name] === value || (value === true && next[name])) delete next[name];
		else next[name] = value;
		editor.setSelection(caret(r.start.block, r.start.offset, next));
		return true;
	}
	return !!editor.transact((tx) => {
		const spanned = blocksInRange(tx.doc, r.start, r.end);
		const firstMarks = tx.doc.marksAt({ block: r.start.block, offset: r.start.offset + 1 });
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
		const cur = { ...(sel.marks ?? editor.doc.marksAt(r.start)) };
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

const isStructuralContainer = (editor: Editor, id: BlockId | null): boolean => {
	if (!id) return false;
	const b = editor.doc.block(id);
	return !!b && !!editor.roleOf(b.type)?.container;
};

/** Split the block at the current selection (Enter). */
export const splitBlock = (editor: Editor, nextType?: string): boolean => {
	editor.backend.stopCapturing();
	return !!editor.transact((tx) => {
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
			if (parent && !isStructuralContainer(editor, parent)) {
				const parentPos = tx.doc.positionOf(parent);
				if (parentPos) {
					tx.move([at.block], parentPos.parent, parentPos.index + 1);
					tx.select(caret(at.block, 0));
					return true;
				}
			}
			tx.patch(at.block, {
				type: editor.defaultBlockType,
				data: blk.type === 'todo' ? { checked: undefined } : undefined
			});
			tx.select(caret(at.block, 0));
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
		}
		tx.select(caret(newId, 0));
		return true;
	});
};

/** Previous grapheme boundary in UTF-16 string. */
const prevGrapheme = (str: string, offset: number): number => {
	if (offset <= 0) return 0;
	if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
		const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
		let prev = 0;
		for (const { index } of seg.segment(str)) {
			if (index >= offset) break;
			prev = index;
		}
		return prev;
	}
	const code = str.charCodeAt(offset - 1);
	return offset >= 2 && code >= 0xdc00 && code <= 0xdfff ? offset - 2 : offset - 1;
};

/** Next grapheme boundary in UTF-16 string. */
const nextGrapheme = (str: string, offset: number): number => {
	if (offset >= str.length) return str.length;
	if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
		const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
		for (const { index, segment } of seg.segment(str)) {
			if (index >= offset) return index + segment.length;
		}
		return str.length;
	}
	const code = str.charCodeAt(offset);
	return offset + 1 < str.length && code >= 0xd800 && code <= 0xdbff ? offset + 2 : offset + 1;
};

/** Delete backward (Backspace): deletes range/blocks, 1 grapheme/atom, or merges into previous block. */
export const deleteBackward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean => {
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
	if (p.offset > 0) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(p.block);
			let from = prevGrapheme(text, p.offset);
			if (unit === 'word') {
				const slice = text.slice(0, p.offset).replace(/\s+$/, '');
				const m = slice.match(/\S+$/);
				from = m ? slice.length - m[0].length : 0;
			}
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
		if (parent && !isStructuralContainer(editor, parent) && blk.type !== editor.defaultBlockType) {
			const parentPos = tx.doc.positionOf(parent);
			if (parentPos) {
				tx.move([p.block], parentPos.parent, parentPos.index + 1);
				tx.select(caret(p.block, 0));
				return true;
			}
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

		// Find previous non-container block in document order
		const ord = tx.doc.order();
		let prevIdx = tx.doc.indexOf(p.block) - 1;
		while (prevIdx >= 0 && editor.roleOf(tx.doc.block(ord[prevIdx]!)?.type ?? '')?.container) {
			prevIdx--;
		}
		if (prevIdx < 0) return false;
		const prevId = ord[prevIdx]!;
		const prevBlk = tx.doc.block(prevId);
		if (!prevBlk) return false;

		// Never merge across structural container boundaries (columns / tables) or into an island (tableCell/code).
		const myContainer = isStructuralContainer(editor, parent) ? parent : null;
		const prevParent = tx.doc.parentOf(prevId);
		const prevContainer = isStructuralContainer(editor, prevParent) ? prevParent : null;
		if (myContainer !== prevContainer || editor.roleOf(prevBlk.type)?.island) {
			return false;
		}

		if (editor.roleOf(prevBlk.type)?.void) {
			tx.remove([prevId], false);
			return true;
		}
		const prevLen = tx.doc.lengthOf(prevId);
		tx.merge(p.block, prevId);
		tx.select(caret(prevId, prevLen));
		return true;
	});
};

/** Delete forward (Delete): deletes range/blocks, 1 grapheme/atom, or merges next block into current. */
export const deleteForward = (editor: Editor, unit: 'char' | 'word' = 'char'): boolean => {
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
	const len = editor.doc.lengthOf(p.block);
	if (p.offset < len) {
		return !!editor.transact((tx) => {
			const text = tx.doc.textOf(p.block);
			let to = nextGrapheme(text, p.offset);
			if (unit === 'word') {
				const tail = text.slice(p.offset);
				const m = tail.match(/^\s*\S+/);
				to = m ? p.offset + m[0].length : text.length;
			}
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

		const ord = tx.doc.order();
		const idx = tx.doc.indexOf(p.block);
		if (idx < 0 || idx + 1 >= ord.length) return false;
		const nextId = ord[idx + 1]!;
		const nextBlk = tx.doc.block(nextId);
		if (!nextBlk) return false;
		const nextRole = editor.roleOf(nextBlk.type);
		// Never merge a container (table, columns) or island (tableCell, code) or cross-column sibling.
		const myParent = tx.doc.parentOf(p.block);
		const nextParent = tx.doc.parentOf(nextId);
		const myContainer = isStructuralContainer(editor, myParent) ? myParent : null;
		const nextContainer = isStructuralContainer(editor, nextParent) ? nextParent : null;
		if (nextRole?.container || nextRole?.island || myContainer !== nextContainer) return false;

		if (nextRole?.void) {
			tx.remove([nextId], false);
			return true;
		}
		tx.merge(nextId, p.block);
		tx.select(caret(p.block, p.offset));
		return true;
	});
};
