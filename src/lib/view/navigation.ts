import {
	blocksSelection,
	caret,
	isCollapsed,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type { BlockId, Editor, Marks, Point } from '../core/types.js';
import { BLOCK_ATTR } from './domSelection.js';

const hasExitMark = (a: Marks, b: Marks): boolean =>
	Object.entries(a).some(([k, v]) => v && b[k] !== v);

const seg =
	typeof Intl !== 'undefined' && 'Segmenter' in Intl
		? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
		: null;

const stepGrapheme = (str: string, offset: number, dir: -1 | 1): number => {
	if (dir < 0) {
		if (offset <= 0) return 0;
		if (str.charCodeAt(offset - 1) === 0xfffc) return offset - 1;
		if (seg) {
			let prev = 0;
			for (const { index } of seg.segment(str)) {
				if (index >= offset) break;
				prev = index;
			}
			return prev;
		}
		const c = str.charCodeAt(offset - 1);
		return offset >= 2 && c >= 0xdc00 && c <= 0xdfff ? offset - 2 : offset - 1;
	}
	if (offset >= str.length) return str.length;
	if (str.charCodeAt(offset) === 0xfffc) return offset + 1;
	if (seg) {
		for (const { index, segment } of seg.segment(str)) {
			if (index >= offset) return index + segment.length;
		}
		return str.length;
	}
	const c = str.charCodeAt(offset);
	return offset + 1 < str.length && c >= 0xd800 && c <= 0xdbff ? offset + 2 : offset + 1;
};

const stepWord = (str: string, offset: number, dir: -1 | 1): number => {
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

const isVoid = (editor: Editor, id: BlockId): boolean =>
	!!editor.roleOf(editor.doc.block(id)?.type ?? '')?.void;

const isContainer = (editor: Editor, id: BlockId): boolean =>
	!!editor.roleOf(editor.doc.block(id)?.type ?? '')?.container;

const isHiddenInToggle = (editor: Editor, id: BlockId): boolean => {
	let cur = editor.doc.parentOf(id);
	while (cur !== null) {
		const b = editor.doc.block(cur);
		if (b?.type === 'toggle' && !b.data.open) return true;
		cur = editor.doc.parentOf(cur);
	}
	return false;
};

const isRtl = (el: HTMLElement | null): boolean => {
	if (!el) return false;
	const d = el.ownerDocument.defaultView?.getComputedStyle?.(el)?.direction;
	if (d === 'rtl') return true;
	if (el.style.direction === 'ltr') return false;
	return el.closest('[dir]')?.getAttribute('dir')?.toLowerCase() === 'rtl';
};

const findEditable = (
	editor: Editor,
	ord: readonly BlockId[],
	from: number,
	dir: -1 | 1
): BlockId | null => {
	for (let i = from; i >= 0 && i < ord.length; i += dir) {
		const id = ord[i]!;
		if (!isVoid(editor, id) && !isContainer(editor, id) && !isHiddenInToggle(editor, id)) return id;
	}
	return null;
};

const crossBlock = (
	editor: Editor,
	ord: readonly BlockId[],
	idx: number,
	dir: -1 | 1,
	extend: boolean,
	anchor?: Point,
	prevIds?: readonly BlockId[]
): boolean => {
	let adjIdx = idx + dir;
	while (
		adjIdx >= 0 &&
		adjIdx < ord.length &&
		(isContainer(editor, ord[adjIdx]!) || isHiddenInToggle(editor, ord[adjIdx]!))
	) {
		adjIdx += dir;
	}
	if (adjIdx < 0 || adjIdx >= ord.length) return !!prevIds;
	const adj = ord[adjIdx]!;
	const { doc } = editor;

	if (isVoid(editor, adj)) {
		if (!extend || !anchor) {
			editor.setSelection(
				blocksSelection(extend && prevIds ? [...new Set([...prevIds, adj])] : [adj])
			);
			return true;
		}
		const nextEd = findEditable(editor, ord, adjIdx + dir, dir);
		if (!nextEd) return false;
		editor.setSelection(
			rangeSelection(anchor, { block: nextEd, offset: dir < 0 ? doc.lengthOf(nextEd) : 0 })
		);
		return true;
	}

	const pt: Point = { block: adj, offset: dir < 0 ? doc.lengthOf(adj) : 0 };
	editor.setSelection(extend && anchor ? rangeSelection(anchor, pt) : caret(pt.block, pt.offset));
	return true;
};

const stepBlocks = (
	editor: Editor,
	ids: readonly BlockId[],
	dir: -1 | 1,
	extend: boolean
): boolean => {
	const indices = ids.map((id) => editor.doc.indexOf(id)).filter((i) => i >= 0);
	if (!indices.length) return false;
	const edge = dir < 0 ? Math.min(...indices) : Math.max(...indices);
	return crossBlock(editor, editor.doc.order(), edge, dir, extend, undefined, ids);
};

/** Grapheme-aware, atom-aware, RTL-aware horizontal navigation across characters, words, and blocks. */
export const stepHorizontal = (
	editor: Editor,
	host: HTMLElement,
	dir: -1 | 1,
	extend: boolean,
	word = false
): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	if (!ord.length) return false;
	const sel = editor.selection;
	const activeId =
		sel?.kind === 'range' ? sel.focus.block : sel?.kind === 'blocks' ? sel.ids[0] : ord[0];
	const targetEl =
		(activeId
			? (host.querySelector(
					`[${BLOCK_ATTR}="${activeId.replace(/"/g, '\\"')}"]`
				) as HTMLElement | null)
			: null) ?? host;
	const d: -1 | 1 = isRtl(targetEl) ? (dir === 1 ? -1 : 1) : dir;

	if (!sel) {
		const id = d > 0 ? ord[0]! : ord[ord.length - 1]!;
		editor.setSelection(
			isVoid(editor, id) ? blocksSelection([id]) : caret(id, d > 0 ? 0 : doc.lengthOf(id))
		);
		return true;
	}
	if (sel.kind === 'blocks') return stepBlocks(editor, sel.ids, d, extend);

	if (!extend && !isCollapsed(sel)) {
		const r = orderedRange(doc, sel)!;
		const pt = d < 0 ? r.start : r.end;
		if (d > 0) {
			const endText = doc.textOf(pt.block);
			const endMarks = doc.marksAt(pt);
			const afterMarks =
				pt.offset < endText.length && endText.charCodeAt(pt.offset) !== 10
					? doc.marksAt({ block: pt.block, offset: pt.offset + 1 })
					: {};
			if ((endMarks.code && !afterMarks.code) || (endMarks.link && !afterMarks.link)) {
				editor.setSelection(caret(pt.block, pt.offset, afterMarks));
				return true;
			}
		}
		editor.setSelection(caret(pt.block, pt.offset));
		return true;
	}

	const focus = sel.focus;
	const text = doc.textOf(focus.block);

	if (!extend && !word) {
		const cur = sel.marks ?? doc.marksAt(focus);
		const atNl = text.charCodeAt(focus.offset - (d < 0 ? 1 : 0)) === 10;
		const next =
			d > 0 && focus.offset < text.length && !atNl
				? doc.marksAt({ block: focus.block, offset: focus.offset + 1 })
				: {};
		if ((d > 0 || !focus.offset || atNl) && hasExitMark(cur, next)) {
			editor.setSelection(caret(focus.block, focus.offset, next));
			return true;
		}
	}

	if (d < 0 ? focus.offset <= 0 : focus.offset >= text.length) {
		const idx = doc.indexOf(focus.block);
		return idx >= 0 && crossBlock(editor, ord, idx, d, extend, sel.anchor);
	}

	const nextOffset = word ? stepWord(text, focus.offset, d) : stepGrapheme(text, focus.offset, d);
	const pt: Point = { block: focus.block, offset: nextOffset };
	editor.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset));
	return true;
};

const enclosingColumn = (editor: Editor, id: BlockId): { col: BlockId; layout: BlockId } | null => {
	let cur = editor.doc.parentOf(id);
	while (cur !== null) {
		if (editor.doc.block(cur)?.type === 'column') {
			const layout = editor.doc.parentOf(cur);
			if (layout && editor.doc.block(layout)?.type === 'columns') return { col: cur, layout };
		}
		cur = editor.doc.parentOf(cur);
	}
	return null;
};

const isDescendantOf = (editor: Editor, id: BlockId, ancestor: BlockId): boolean => {
	let cur = editor.doc.parentOf(id);
	while (cur !== null) {
		if (cur === ancestor) return true;
		cur = editor.doc.parentOf(cur);
	}
	return false;
};

const isOnVisualEdge = (
	host: HTMLElement | undefined,
	blockId: BlockId,
	text: string,
	offset: number,
	dir: -1 | 1
): boolean => {
	const onHardEdge =
		dir < 0 ? text.lastIndexOf('\n', offset - 1) === -1 : text.indexOf('\n', offset) === -1;
	if (!onHardEdge) return false;
	if (!host) return true;
	const dom = host.ownerDocument.getSelection();
	const contentEl = host.querySelector(
		`[${BLOCK_ATTR}="${blockId.replace(/"/g, '\\"')}"] [data-edytor-content]`
	) as HTMLElement | null;
	if (!dom || dom.rangeCount === 0 || !contentEl) return true;
	const cr = dom.getRangeAt(0).getBoundingClientRect();
	const br = contentEl.getBoundingClientRect();
	if (br.height <= 0 || cr.height <= 0) return true;
	const lh = cr.height || 18;
	if (br.height > lh * 1.6) {
		if (dir < 0 && cr.top - br.top > lh * 0.9) return false;
		if (dir > 0 && br.bottom - cr.bottom > lh * 0.9) return false;
	}
	return true;
};

const appendTrailingParagraph = (editor: Editor): boolean => {
	if (editor.readonly) return false;
	return !!editor.transact((tx) => {
		const kids = tx.doc.children(null);
		const [newId] = tx.insert(null, kids.length, [{ type: editor.defaultBlockType }]);
		if (newId) tx.select(caret(newId, 0));
		return true;
	});
};

/** Vertical boundary navigation: crosses block boundaries cleanly at block start/end, exits columns/last-stops, or steps across void blocks. */
export const stepVertical = (
	editor: Editor,
	dir: -1 | 1,
	extend: boolean,
	host?: HTMLElement
): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	const sel = editor.selection;
	if (!ord.length || !sel) return false;
	if (sel.kind === 'blocks') return stepBlocks(editor, sel.ids, dir, extend);

	const r = orderedRange(doc, sel)!;
	const edge = extend ? sel.focus : dir < 0 ? r.start : r.end;
	const atBoundary = dir < 0 ? edge.offset <= 0 : edge.offset >= doc.lengthOf(edge.block);
	const idx = doc.indexOf(edge.block);
	if (idx < 0) return false;

	const text = doc.textOf(edge.block);
	const onEdge = atBoundary || isOnVisualEdge(host, edge.block, text, edge.offset, dir);

	// Inside a `column`: when at the vertical edge of the column's first/last block,
	// leave the entire `columns` layout (instead of jumping sideways into the adjacent column).
	const colCtx = enclosingColumn(editor, edge.block);
	if (colCtx && onEdge) {
		let nextInCol = idx + dir;
		while (
			nextInCol >= 0 &&
			nextInCol < ord.length &&
			(isContainer(editor, ord[nextInCol]!) || isHiddenInToggle(editor, ord[nextInCol]!))
		) {
			nextInCol += dir;
		}
		const staysInCol =
			nextInCol >= 0 &&
			nextInCol < ord.length &&
			isDescendantOf(editor, ord[nextInCol]!, colCtx.col);
		if (!staysInCol) {
			// Skip past the entire `columns` layout in `dir`
			let outIdx = idx + dir;
			while (
				outIdx >= 0 &&
				outIdx < ord.length &&
				(ord[outIdx] === colCtx.layout ||
					isDescendantOf(editor, ord[outIdx]!, colCtx.layout) ||
					isContainer(editor, ord[outIdx]!) ||
					isHiddenInToggle(editor, ord[outIdx]!))
			) {
				outIdx += dir;
			}
			if (outIdx >= 0 && outIdx < ord.length) {
				return crossBlock(editor, ord, outIdx - dir, dir, extend, sel.anchor);
			}
			if (dir > 0 && !extend) {
				return appendTrailingParagraph(editor);
			}
			return false;
		}
	}

	// Find next visible stop in `dir`
	let adjIdx = idx + dir;
	while (
		adjIdx >= 0 &&
		adjIdx < ord.length &&
		(isContainer(editor, ord[adjIdx]!) || isHiddenInToggle(editor, ord[adjIdx]!))
	) {
		adjIdx += dir;
	}

	// ArrowDown at the document's last stop: if it is not a top-level default paragraph,
	// create a trailing top-level paragraph (`nav.trailing.exit`).
	if (dir > 0 && !extend && adjIdx >= ord.length && onEdge) {
		const isTopDefault =
			doc.parentOf(edge.block) === null && doc.block(edge.block)?.type === editor.defaultBlockType;
		if (!isTopDefault) {
			return appendTrailingParagraph(editor);
		}
		if (!atBoundary) return false;
	}

	if (!atBoundary) {
		// From the first/last visual line of an editable block (when DOM geometry is available),
		// step into an immediately adjacent void block (browsers skip contenteditable="false" voids).
		if (!host || !onEdge) return false;
		if (adjIdx < 0 || adjIdx >= ord.length || !isVoid(editor, ord[adjIdx]!)) return false;
	}

	const moved = crossBlock(editor, ord, idx, dir, extend, sel.anchor);
	if (!moved && !extend && !isCollapsed(sel)) {
		editor.setSelection(caret(edge.block, edge.offset));
		return true;
	}
	return moved;
};

/** Two-step Mod+A: first selects the current non-empty block, second selects the whole document. */
export const selectAll = (editor: Editor): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	if (!ord.length) return false;
	const sel = editor.selection;
	if (sel?.kind === 'range' && sel.anchor.block === sel.focus.block) {
		const id = sel.anchor.block;
		const len = doc.lengthOf(id);
		const r = orderedRange(doc, sel)!;
		if (len > 0 && !(r.start.offset === 0 && r.end.offset === len)) {
			editor.setSelection(rangeSelection({ block: id, offset: 0 }, { block: id, offset: len }));
			return true;
		}
	}
	const first = findEditable(editor, ord, 0, 1) ?? ord[0]!;
	const last = findEditable(editor, ord, ord.length - 1, -1) ?? ord[ord.length - 1]!;
	editor.setSelection(
		rangeSelection({ block: first, offset: 0 }, { block: last, offset: doc.lengthOf(last) })
	);
	return true;
};

/** Escape: collapses block/expanded selection to a caret, or blurs host when already collapsed. */
export const handleEscape = (editor: Editor, host: HTMLElement): boolean => {
	const sel = editor.selection;
	if (sel?.kind === 'blocks') {
		const { doc } = editor;
		const ord = doc.order();
		const id = sel.ids[0]!;
		if (!isVoid(editor, id)) {
			editor.setSelection(caret(id, 0));
			return true;
		}
		const idx = doc.indexOf(id);
		const next = findEditable(editor, ord, idx + 1, 1);
		const prev = next ? null : findEditable(editor, ord, idx - 1, -1);
		if (next) editor.setSelection(caret(next, 0));
		else if (prev) editor.setSelection(caret(prev, doc.lengthOf(prev)));
		else {
			editor.setSelection(null);
			host.blur();
		}
		return true;
	}
	if (sel?.kind === 'range' && !isCollapsed(sel)) {
		editor.setSelection(caret(sel.focus.block, sel.focus.offset));
		return true;
	}
	host.blur();
	return true;
};
