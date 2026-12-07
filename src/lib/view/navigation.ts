import {
	findAncestor,
	insertDefaultInTx,
	isDescendantOf,
	isHiddenInToggle,
	roleOfBlock,
	skipNonStops,
	stepGrapheme,
	stepWord
} from '../commands/text.js';
import {
	blocksSelection,
	caret,
	isCollapsed,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type { BlockId, Editor, Marks, Point } from '../core/types.js';
import { blockElOf } from './domSelection.js';

const hasExitMark = (a: Marks, b: Marks): boolean =>
	Object.entries(a).some(([k, v]) => v && b[k] !== v);
const isVoid = (editor: Editor, id: BlockId): boolean => !!roleOfBlock(editor, id)?.void;
const isContainer = (editor: Editor, id: BlockId): boolean => !!roleOfBlock(editor, id)?.container;

const isRtl = (el: HTMLElement): boolean =>
	el.ownerDocument.defaultView?.getComputedStyle?.(el)?.direction === 'rtl' ||
	(el.style.direction !== 'ltr' &&
		el.closest('[dir]')?.getAttribute('dir')?.toLowerCase() === 'rtl');

const findEditable = (
	editor: Editor,
	ord: readonly BlockId[],
	from: number,
	dir: -1 | 1
): BlockId | null => {
	for (let i = from; i >= 0 && i < ord.length; i += dir) {
		const id = ord[i]!;
		if (!isVoid(editor, id) && !isContainer(editor, id) && !isHiddenInToggle(editor.doc, id))
			return id;
	}
	return null;
};

const edgePoint = (editor: Editor, id: BlockId, toStart: boolean): Point => ({
	block: id,
	offset: toStart ? 0 : editor.doc.lengthOf(id)
});

const crossBlock = (
	editor: Editor,
	ord: readonly BlockId[],
	idx: number,
	dir: -1 | 1,
	extend: boolean,
	anchor?: Point,
	prevIds?: readonly BlockId[]
): boolean => {
	const adjIdx = skipNonStops(editor, ord, idx + dir, dir);
	const adj = ord[adjIdx];
	if (!adj) return !!prevIds;
	if (isVoid(editor, adj)) {
		if (!extend || !anchor) {
			editor.setSelection(
				blocksSelection(extend && prevIds ? [...new Set([...prevIds, adj])] : [adj])
			);
			return true;
		}
		const nextEd = findEditable(editor, ord, adjIdx + dir, dir);
		if (!nextEd) return false;
		editor.setSelection(rangeSelection(anchor, edgePoint(editor, nextEd, dir > 0)));
		return true;
	}
	const pt = edgePoint(editor, adj, dir > 0);
	editor.setSelection(extend && anchor ? rangeSelection(anchor, pt) : caret(pt.block, pt.offset));
	return true;
};

const sortedIndices = (editor: Editor, ids: readonly BlockId[]) =>
	ids
		.map((id) => editor.doc.indexOf(id))
		.filter((i) => i >= 0)
		.sort((a, b) => a - b);

const stepBlocks = (
	editor: Editor,
	ids: readonly BlockId[],
	dir: -1 | 1,
	extend: boolean,
	word = false
): boolean => {
	const ord = editor.doc.order();
	const indices = sortedIndices(editor, ids);
	if (!indices.length) return false;
	const edgeIdx = dir < 0 ? indices[0]! : indices.at(-1)!;
	if (word) {
		const editable = indices
			.map((i) => ord[i]!)
			.filter((id) => !isVoid(editor, id) && !isContainer(editor, id));
		if (!editable.length) return true;
		const [firstEd, lastEd] = [editable[0]!, editable.at(-1)!];
		const edgeBlock = dir < 0 ? firstEd : lastEd;
		const pt = edgePoint(editor, edgeBlock, dir < 0);
		if (!extend) return (editor.setSelection(caret(pt.block, pt.offset)), true);
		const anchor = edgePoint(editor, dir < 0 ? lastEd : firstEd, dir > 0);
		if (!crossBlock(editor, ord, editor.doc.indexOf(edgeBlock), dir, true, anchor)) {
			editor.setSelection(rangeSelection(anchor, pt));
		}
		return true;
	}
	if (extend) {
		const adj = ord[skipNonStops(editor, ord, edgeIdx + dir, dir)];
		if (adj) {
			const rest = ids.filter((x) => x !== adj);
			editor.setSelection(blocksSelection(dir < 0 ? [adj, ...rest] : [...rest, adj]));
		}
		return true;
	}
	return crossBlock(editor, ord, edgeIdx, dir, false, undefined, ids);
};

/** Handle Home / End / PageUp / PageDown over block selections, document boundaries, and Shift+End. */
export const stepEdge = (
	editor: Editor,
	key: 'Home' | 'End' | 'PageUp' | 'PageDown',
	extend: boolean
): boolean => {
	const ord = editor.doc.order();
	const sel = editor.selection;
	if (!ord.length || !sel) return false;
	const toStart = key === 'Home' || key === 'PageUp';
	const docWide = key === 'PageUp' || key === 'PageDown';

	if (docWide) {
		const dir: -1 | 1 = toStart ? 1 : -1;
		const edgeIdx = skipNonStops(editor, ord, toStart ? 0 : ord.length - 1, dir);
		const target = ord[edgeIdx];
		if (!target) return sel.kind === 'blocks';
		if (sel.kind === 'blocks') {
			const indices = sortedIndices(editor, sel.ids);
			if (!indices.length) return false;
			if (extend) {
				const a = Math.min(edgeIdx, indices[0]!);
				const b = Math.max(edgeIdx, indices.at(-1)!);
				editor.setSelection(
					blocksSelection(ord.slice(a, b + 1).filter((id) => !isContainer(editor, id)))
				);
			} else {
				const pt = edgePoint(editor, target, toStart);
				editor.setSelection(
					isVoid(editor, target) ? blocksSelection([target]) : caret(pt.block, pt.offset)
				);
			}
			return true;
		}
		if (isVoid(editor, target) && !extend)
			return (editor.setSelection(blocksSelection([target])), true);
		const edTarget = isVoid(editor, target)
			? findEditable(editor, ord, edgeIdx + dir, dir)
			: target;
		if (!edTarget) return false;
		const pt = edgePoint(editor, edTarget, toStart);
		editor.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset));
		return true;
	}

	if (sel.kind === 'blocks') {
		const indices = sortedIndices(editor, sel.ids);
		if (!indices.length) return false;
		const edgeId = ord[toStart ? indices[0]! : indices.at(-1)!]!;
		if (isVoid(editor, edgeId)) return true;
		const pt = edgePoint(editor, edgeId, toStart);
		editor.setSelection(
			extend ? rangeSelection(edgePoint(editor, edgeId, !toStart), pt) : caret(pt.block, pt.offset)
		);
		return true;
	}

	if (extend) {
		editor.setSelection(rangeSelection(sel.anchor, edgePoint(editor, sel.focus.block, toStart)));
		return true;
	}
	return false;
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
	const d: -1 | 1 = isRtl((activeId ? blockElOf(host, activeId) : null) ?? host)
		? dir === 1
			? -1
			: 1
		: dir;

	if (!sel) {
		const id = d > 0 ? ord[0]! : ord.at(-1)!;
		const pt = edgePoint(editor, id, d > 0);
		editor.setSelection(isVoid(editor, id) ? blocksSelection([id]) : caret(pt.block, pt.offset));
		return true;
	}
	if (sel.kind === 'blocks') return stepBlocks(editor, sel.ids, d, extend, word);

	const after = (block: BlockId, t: string, off: number): Marks =>
		d > 0 && off < t.length && t.charCodeAt(off) !== 10
			? doc.marksAt({ block, offset: off + 1 })
			: {};

	if (!extend && !isCollapsed(sel)) {
		const r = orderedRange(doc, sel)!;
		const pt = d < 0 ? r.start : r.end;
		const endMarks = d > 0 ? doc.marksAt(pt) : {};
		const afterMarks = after(pt.block, doc.textOf(pt.block), pt.offset);
		const exit = (endMarks.code && !afterMarks.code) || (endMarks.link && !afterMarks.link);
		editor.setSelection(caret(pt.block, pt.offset, exit ? afterMarks : undefined));
		return true;
	}

	const focus = sel.focus;
	const text = doc.textOf(focus.block);
	if (!extend && !word) {
		const cur = sel.marks ?? doc.marksAt(focus);
		const atNl = text.charCodeAt(focus.offset - (d < 0 ? 1 : 0)) === 10;
		const next = atNl ? {} : after(focus.block, text, focus.offset);
		if ((d > 0 || !focus.offset || atNl) && hasExitMark(cur, next)) {
			editor.setSelection(caret(focus.block, focus.offset, next));
			return true;
		}
	}
	if (d < 0 ? focus.offset <= 0 : focus.offset >= text.length) {
		const idx = doc.indexOf(focus.block);
		return idx >= 0 && crossBlock(editor, ord, idx, d, extend, sel.anchor);
	}
	const pt: Point = {
		block: focus.block,
		offset: (word ? stepWord : stepGrapheme)(text, focus.offset, d)
	};
	editor.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset));
	return true;
};

const isOnVisualEdge = (
	host: HTMLElement | undefined,
	blockId: BlockId,
	text: string,
	offset: number,
	dir: -1 | 1
): boolean => {
	if (dir < 0 ? text.lastIndexOf('\n', offset - 1) !== -1 : text.indexOf('\n', offset) !== -1)
		return false;
	if (!host) return true;
	const dom = host.ownerDocument.getSelection();
	const cEl = blockElOf(host, blockId)?.querySelector('[data-edytor-content]');
	if (!dom?.rangeCount || !cEl) return true;
	const cr = dom.getRangeAt(0).getBoundingClientRect();
	const br = cEl.getBoundingClientRect();
	return (
		br.height <= 0 ||
		cr.height <= 0 ||
		br.height <= cr.height * 1.6 ||
		(dir < 0 ? cr.top - br.top : br.bottom - cr.bottom) <= cr.height * 0.9
	);
};

const appendTrailingParagraph = (editor: Editor): boolean => {
	if (editor.readonly) return false;
	editor.backend.stopCapturing();
	const ok = !!editor.transact(
		(tx) => !!insertDefaultInTx(editor, tx, null, tx.doc.children(null).length)
	);
	editor.backend.stopCapturing();
	return ok;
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

	const onEdge =
		atBoundary || isOnVisualEdge(host, edge.block, doc.textOf(edge.block), edge.offset, dir);
	const adjIdx = skipNonStops(editor, ord, idx + dir, dir);

	const col = findAncestor(doc, edge.block, (_, b) => b?.type === 'column');
	const layout = col ? doc.parentOf(col) : null;
	if (
		col &&
		layout &&
		doc.block(layout)?.type === 'columns' &&
		onEdge &&
		!(ord[adjIdx] && isDescendantOf(doc, ord[adjIdx]!, col))
	) {
		let outIdx = idx + dir;
		while (ord[outIdx] && (ord[outIdx] === layout || isDescendantOf(doc, ord[outIdx]!, layout)))
			outIdx += dir;
		outIdx = skipNonStops(editor, ord, outIdx, dir);
		if (ord[outIdx]) return crossBlock(editor, ord, outIdx - dir, dir, extend, sel.anchor);
		return dir > 0 && !extend && appendTrailingParagraph(editor);
	}

	if (dir > 0 && !extend && adjIdx >= ord.length && onEdge) {
		if (
			doc.parentOf(edge.block) !== null ||
			doc.block(edge.block)?.type !== editor.defaultBlockType
		) {
			return appendTrailingParagraph(editor);
		}
		if (!atBoundary) return false;
	}

	if (!atBoundary) {
		if (!host || !onEdge) return false;
		const bEl = blockElOf(host, edge.block);
		const hasForeign =
			!!bEl &&
			[...bEl.children].some(
				(c) => !c.hasAttribute('data-edytor-content') && !c.hasAttribute('data-edytor-children')
			);
		if (!hasForeign && (!ord[adjIdx] || !isVoid(editor, ord[adjIdx]!))) return false;
	}

	const moved = crossBlock(editor, ord, idx, dir, extend, sel.anchor);
	if (!moved && !extend && !isCollapsed(sel))
		return (editor.setSelection(caret(edge.block, edge.offset)), true);
	return moved;
};

/** Progressive Mod+A ladder: block text → block/table → layout/table container → all blocks (`sel.blocks.exact`). */
export const selectAll = (editor: Editor): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	if (!ord.length) return false;
	const sel = editor.selection;
	let target: BlockId | null = null;
	let expand = false;
	if (sel?.kind === 'range' && sel.anchor.block === sel.focus.block) {
		const id = sel.anchor.block;
		const len = doc.lengthOf(id);
		const r = orderedRange(doc, sel)!;
		if (len > 0 && (r.start.offset || r.end.offset !== len)) {
			return (
				editor.setSelection(rangeSelection({ block: id, offset: 0 }, { block: id, offset: len })),
				true
			);
		}
		const tbl = findAncestor(doc, id, (c) => !!roleOfBlock(editor, c)?.table);
		target = tbl ?? id;
		expand = !!tbl;
	} else if (sel?.kind === 'blocks' && sel.ids[0]) {
		target = findAncestor(doc, sel.ids[0], (c) => {
			const r = roleOfBlock(editor, c);
			return (
				(!!r?.layout || !!r?.table || (!r?.container && sel.ids.length > 1)) &&
				sel.ids.every((id) => isDescendantOf(doc, id, c))
			);
		});
		expand = !!target;
	}
	let ids: readonly BlockId[] = ord;
	if (target) {
		if (expand) {
			const sub = [target];
			for (let i = 0; i < sub.length; i++) sub.splice(i + 1, 0, ...doc.children(sub[i]!));
			ids = sub;
		} else ids = [target];
	}
	editor.setSelection(blocksSelection(ids));
	return true;
};

/** Escape: collapses block/expanded selection to a caret, or blurs host when already collapsed. */
export const handleEscape = (editor: Editor, host: HTMLElement): boolean => {
	const sel = editor.selection;
	if (sel?.kind === 'blocks') {
		const ord = editor.doc.order();
		const idx = editor.doc.indexOf(sel.ids[0]!);
		const next = findEditable(editor, ord, idx, 1);
		const prev = next ? null : findEditable(editor, ord, idx - 1, -1);
		editor.setSelection(
			next ? caret(next, 0) : prev ? caret(prev, editor.doc.lengthOf(prev)) : null
		);
		if (!next && !prev) host.blur();
		return true;
	}
	if (sel?.kind === 'range' && !isCollapsed(sel)) return false;
	host.blur();
	return true;
};
