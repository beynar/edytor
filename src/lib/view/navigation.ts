import {
	findAncestor,
	isDescendantOf,
	isHiddenInToggle,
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

const roleAt = (editor: Editor, id: BlockId) => editor.roleOf(editor.doc.block(id)?.type ?? '');
const isVoid = (editor: Editor, id: BlockId): boolean => !!roleAt(editor, id)?.void;
const isContainer = (editor: Editor, id: BlockId): boolean => !!roleAt(editor, id)?.container;

const isRtl = (el: HTMLElement): boolean => {
	const d = el.ownerDocument.defaultView?.getComputedStyle?.(el)?.direction;
	return (
		d === 'rtl' ||
		(el.style.direction !== 'ltr' &&
			el.closest('[dir]')?.getAttribute('dir')?.toLowerCase() === 'rtl')
	);
};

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
	extend: boolean,
	word = false
): boolean => {
	const ord = editor.doc.order();
	const indices = ids.map((id) => editor.doc.indexOf(id)).filter((i) => i >= 0);
	if (!indices.length) return false;
	const edgeIdx = dir < 0 ? Math.min(...indices) : Math.max(...indices);
	if (word) {
		const editable = [...indices]
			.sort((a, b) => a - b)
			.map((i) => ord[i]!)
			.filter((id) => !isVoid(editor, id) && !isContainer(editor, id));
		if (!editable.length) return true;
		const firstEd = editable[0]!;
		const lastEd = editable[editable.length - 1]!;
		if (!extend) {
			editor.setSelection(
				dir < 0 ? caret(firstEd, 0) : caret(lastEd, editor.doc.lengthOf(lastEd))
			);
			return true;
		}
		const anchor: Point =
			dir < 0
				? { block: lastEd, offset: editor.doc.lengthOf(lastEd) }
				: { block: firstEd, offset: 0 };
		const edgeBlock = dir < 0 ? firstEd : lastEd;
		const moved = crossBlock(editor, ord, editor.doc.indexOf(edgeBlock), dir, true, anchor);
		if (!moved) {
			editor.setSelection(
				rangeSelection(anchor, {
					block: edgeBlock,
					offset: dir < 0 ? 0 : editor.doc.lengthOf(edgeBlock)
				})
			);
		}
		return true;
	}
	if (extend) {
		const adjIdx = skipNonStops(editor, ord, edgeIdx + dir, dir);
		if (adjIdx < 0 || adjIdx >= ord.length) return true;
		const adj = ord[adjIdx]!;
		editor.setSelection(
			blocksSelection(
				dir < 0 ? [adj, ...ids.filter((x) => x !== adj)] : [...ids.filter((x) => x !== adj), adj]
			)
		);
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
	const { doc } = editor;
	const ord = doc.order();
	const sel = editor.selection;
	if (!ord.length || !sel) return false;
	const toStart = key === 'Home' || key === 'PageUp';
	const docWide = key === 'PageUp' || key === 'PageDown';

	if (sel.kind === 'blocks') {
		const indices = sel.ids.map((id) => doc.indexOf(id)).filter((i) => i >= 0);
		if (!indices.length) return false;
		if (docWide) {
			const edgeIdx = toStart
				? skipNonStops(editor, ord, 0, 1)
				: skipNonStops(editor, ord, ord.length - 1, -1);
			if (edgeIdx < 0 || edgeIdx >= ord.length) return true;
			const target = ord[edgeIdx]!;
			if (extend) {
				const a = Math.min(edgeIdx, ...indices);
				const b = Math.max(edgeIdx, ...indices);
				editor.setSelection(
					blocksSelection(ord.slice(a, b + 1).filter((id) => !isContainer(editor, id)))
				);
			} else {
				editor.setSelection(
					isVoid(editor, target)
						? blocksSelection([target])
						: caret(target, toStart ? 0 : doc.lengthOf(target))
				);
			}
			return true;
		}
		const edgeId = ord[toStart ? Math.min(...indices) : Math.max(...indices)]!;
		if (isVoid(editor, edgeId)) return true;
		const len = doc.lengthOf(edgeId);
		editor.setSelection(
			extend
				? rangeSelection(
						{ block: edgeId, offset: toStart ? len : 0 },
						{ block: edgeId, offset: toStart ? 0 : len }
					)
				: caret(edgeId, toStart ? 0 : len)
		);
		return true;
	}

	if (docWide) {
		const edgeIdx = toStart
			? skipNonStops(editor, ord, 0, 1)
			: skipNonStops(editor, ord, ord.length - 1, -1);
		if (edgeIdx < 0 || edgeIdx >= ord.length) return false;
		const target = ord[edgeIdx]!;
		if (isVoid(editor, target) && !extend) {
			editor.setSelection(blocksSelection([target]));
			return true;
		}
		const edTarget = isVoid(editor, target)
			? findEditable(editor, ord, edgeIdx + (toStart ? 1 : -1), toStart ? 1 : -1)
			: target;
		if (!edTarget) return false;
		const pt: Point = { block: edTarget, offset: toStart ? 0 : doc.lengthOf(edTarget) };
		editor.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset));
		return true;
	}

	if (extend && (key === 'End' || key === 'Home')) {
		const pt: Point = {
			block: sel.focus.block,
			offset: key === 'Home' ? 0 : doc.lengthOf(sel.focus.block)
		};
		editor.setSelection(rangeSelection(sel.anchor, pt));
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
	const targetEl = (activeId ? blockElOf(host, activeId) : null) ?? host;
	const d: -1 | 1 = isRtl(targetEl) ? (dir === 1 ? -1 : 1) : dir;

	if (!sel) {
		const id = d > 0 ? ord[0]! : ord[ord.length - 1]!;
		editor.setSelection(
			isVoid(editor, id) ? blocksSelection([id]) : caret(id, d > 0 ? 0 : doc.lengthOf(id))
		);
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

	const nextOffset = word ? stepWord(text, focus.offset, d) : stepGrapheme(text, focus.offset, d);
	const pt: Point = { block: focus.block, offset: nextOffset };
	editor.setSelection(extend ? rangeSelection(sel.anchor, pt) : caret(pt.block, pt.offset));
	return true;
};

const enclosingColumn = ({ doc }: Editor, id: BlockId) => {
	const col = findAncestor(doc, id, (_, b) => b?.type === 'column');
	const layout = col ? doc.parentOf(col) : null;
	return col && layout && doc.block(layout)?.type === 'columns' ? { col, layout } : null;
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
	const contentEl = blockElOf(host, blockId)?.querySelector(
		'[data-edytor-content]'
	) as HTMLElement | null;
	if (!dom || dom.rangeCount === 0 || !contentEl) return true;
	const cr = dom.getRangeAt(0).getBoundingClientRect();
	const br = contentEl.getBoundingClientRect();
	if (br.height <= 0 || cr.height <= 0) return true;
	return (
		br.height <= cr.height * 1.6 ||
		(dir < 0 ? cr.top - br.top : br.bottom - cr.bottom) <= cr.height * 0.9
	);
};

const appendTrailingParagraph = (editor: Editor): boolean => {
	if (editor.readonly) return false;
	editor.backend.stopCapturing();
	const ok = !!editor.transact((tx) => {
		const kids = tx.doc.children(null);
		const [newId] = tx.insert(null, kids.length, [{ type: editor.defaultBlockType }]);
		if (newId) tx.select(caret(newId, 0));
		return true;
	});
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

	const text = doc.textOf(edge.block);
	const onEdge = atBoundary || isOnVisualEdge(host, edge.block, text, edge.offset, dir);

	// Find next visible stop in `dir`
	const adjIdx = skipNonStops(editor, ord, idx + dir, dir);

	// Inside a `column`: when at the vertical edge of the column's first/last block,
	// leave the entire `columns` layout (instead of jumping sideways into the adjacent column).
	const colCtx = enclosingColumn(editor, edge.block);
	if (
		colCtx &&
		onEdge &&
		!(adjIdx >= 0 && adjIdx < ord.length && isDescendantOf(doc, ord[adjIdx]!, colCtx.col))
	) {
		// Skip past the entire `columns` layout in `dir`
		let outIdx = idx + dir;
		while (
			outIdx >= 0 &&
			outIdx < ord.length &&
			(ord[outIdx] === colCtx.layout || isDescendantOf(doc, ord[outIdx]!, colCtx.layout))
		) {
			outIdx += dir;
		}
		outIdx = skipNonStops(editor, ord, outIdx, dir);
		if (outIdx >= 0 && outIdx < ord.length) {
			return crossBlock(editor, ord, outIdx - dir, dir, extend, sel.anchor);
		}
		return dir > 0 && !extend && appendTrailingParagraph(editor);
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
		// step into an immediately adjacent void block (or across unmanaged foreign DOM inside the block).
		if (!host || !onEdge) return false;
		const bEl = blockElOf(host, edge.block);
		const hasForeign =
			!!bEl &&
			[...bEl.children].some(
				(c) => !c.hasAttribute('data-edytor-content') && !c.hasAttribute('data-edytor-children')
			);
		if (!hasForeign && (adjIdx < 0 || adjIdx >= ord.length || !isVoid(editor, ord[adjIdx]!))) {
			return false;
		}
	}

	const moved = crossBlock(editor, ord, idx, dir, extend, sel.anchor);
	if (!moved && !extend && !isCollapsed(sel)) {
		editor.setSelection(caret(edge.block, edge.offset));
		return true;
	}
	return moved;
};

/** Progressive Mod+A ladder: block text → block/table → layout/table container → all blocks (`sel.blocks.exact`). */
export const selectAll = (editor: Editor): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	if (!ord.length) return false;
	const sel = editor.selection;
	let target: BlockId | null = null;
	let expandSubtree = false;
	if (sel?.kind === 'range' && sel.anchor.block === sel.focus.block) {
		const id = sel.anchor.block;
		const len = doc.lengthOf(id);
		const r = orderedRange(doc, sel)!;
		if (len > 0 && (r.start.offset || r.end.offset !== len)) {
			editor.setSelection(rangeSelection({ block: id, offset: 0 }, { block: id, offset: len }));
			return true;
		}
		const tbl = findAncestor(doc, id, (c) => !!roleAt(editor, c)?.table);
		target = tbl ?? id;
		expandSubtree = !!tbl;
	} else if (sel?.kind === 'blocks' && sel.ids[0]) {
		target = findAncestor(doc, sel.ids[0], (c) => {
			const r = roleAt(editor, c);
			return (
				(!!r?.layout || !!r?.table || (!r?.container && sel.ids.length > 1)) &&
				sel.ids.every((id) => isDescendantOf(doc, id, c))
			);
		});
		expandSubtree = !!target;
	}
	let ids: readonly BlockId[] = ord;
	if (target) {
		if (expandSubtree) {
			const sub = [target];
			for (let i = 0; i < sub.length; i++) sub.splice(i + 1, 0, ...doc.children(sub[i]!));
			ids = sub;
		} else {
			ids = [target];
		}
	}
	editor.setSelection(blocksSelection(ids));
	return true;
};

/** Escape: collapses block/expanded selection to a caret, or blurs host when already collapsed. */
export const handleEscape = (editor: Editor, host: HTMLElement): boolean => {
	const sel = editor.selection;
	if (sel?.kind === 'blocks') {
		const { doc } = editor;
		const ord = doc.order();
		const idx = doc.indexOf(sel.ids[0]!);
		const next = findEditable(editor, ord, idx, 1);
		const prev = next ? null : findEditable(editor, ord, idx - 1, -1);
		editor.setSelection(next ? caret(next, 0) : prev ? caret(prev, doc.lengthOf(prev)) : null);
		if (!next && !prev) host.blur();
		return true;
	}
	if (sel?.kind === 'range' && !isCollapsed(sel)) {
		return false;
	}
	host.blur();
	return true;
};
