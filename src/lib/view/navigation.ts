import {
	findAncestor,
	insertDefaultInTx,
	isContainer,
	isDescendantOf,
	isHiddenInToggle,
	isVoidBlock,
	roleOfBlock,
	skipNonStops,
	stepGrapheme,
	stepWord
} from '../commands/text.js';
import { portSetter, portsOf } from '../core/local.js';
import {
	blocksSelection,
	caret,
	isBlocks,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type { BlockId, Editor, Marks, Point, Selection } from '../core/types.js';
import { rect as rectOf, styleOf } from '../utils/dom.js';
import {
	blockElOf,
	CHILDREN_ATTR,
	CONTENT_ATTR,
	focusCaretRect,
	hasAttr,
	LTR_RE,
	RTL_RE
} from './domSelection.js';

const hasExitMark = (a: Marks, b: Marks): boolean =>
	Object.entries(a).some(([k, v]) => v && b[k] !== v);
const isEditable = (editor: Editor, id: BlockId): boolean =>
	!isVoidBlock(editor, id) && !isContainer(editor, editor.doc, id);

const isRtl = (el: HTMLElement): boolean =>
	styleOf(el)?.direction === 'rtl' ||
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
		if (isEditable(editor, id) && !isHiddenInToggle(editor.doc, id)) return id;
	}
	return null;
};

const edgePoint = (editor: Editor, id: BlockId, toStart: boolean): Point => ({
	block: id,
	offset: toStart ? 0 : editor.doc.lengthOf(id)
});

const ptSel = (pt: Point, extend?: boolean, anchor?: Point): Selection =>
	extend && anchor ? rangeSelection(anchor, pt) : caret(pt.block, pt.offset);

const stopSel = (editor: Editor, id: BlockId, toStart: boolean): Selection =>
	isVoidBlock(editor, id) ? blocksSelection([id]) : ptSel(edgePoint(editor, id, toStart));

const setSel = (editor: Editor, sel: Selection): true => (editor.setSelection(sel), true);
const setStop = (editor: Editor, sel: Selection): true => (
	editor.backend.stopCapturing(),
	setSel(editor, sel)
);

export const crossBlock = (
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
	if (isVoidBlock(editor, adj)) {
		if (!extend || !anchor)
			return setSel(
				editor,
				blocksSelection(extend && prevIds ? [...new Set([...prevIds, adj])] : [adj])
			);
		const nextEd = findEditable(editor, ord, adjIdx + dir, dir);
		return !!nextEd && setSel(editor, rangeSelection(anchor, edgePoint(editor, nextEd, dir > 0)));
	}
	return setSel(editor, ptSel(edgePoint(editor, adj, dir > 0), extend, anchor));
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
		const editable = indices.map((i) => ord[i]!).filter((id) => isEditable(editor, id));
		if (!editable.length) return true;
		const [firstEd, lastEd] = [editable[0]!, editable.at(-1)!];
		const edgeBlock = dir < 0 ? firstEd : lastEd;
		const pt = edgePoint(editor, edgeBlock, dir < 0);
		if (!extend) return setSel(editor, caret(pt.block, pt.offset));
		const anchor = edgePoint(editor, dir < 0 ? lastEd : firstEd, dir > 0);
		return (
			crossBlock(editor, ord, editor.doc.indexOf(edgeBlock), dir, true, anchor) ||
			setSel(editor, rangeSelection(anchor, pt))
		);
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
	const isPage = key[0] === 'P';
	const indices = isBlocks(sel) ? sortedIndices(editor, sel.ids) : null;
	if (indices && !indices.length) return false;

	if (isPage) {
		const dir: -1 | 1 = toStart ? 1 : -1;
		const edgeIdx = skipNonStops(editor, ord, toStart ? 0 : ord.length - 1, dir);
		const target = ord[edgeIdx];
		if (!target) return !!indices;
		if (!extend) return setStop(editor, stopSel(editor, target, toStart));
		if (indices)
			return setStop(
				editor,
				blocksSelection(
					ord
						.slice(Math.min(edgeIdx, indices[0]!), Math.max(edgeIdx, indices.at(-1)!) + 1)
						.filter((id) => !isContainer(editor, editor.doc, id))
				)
			);
		const edTarget = isVoidBlock(editor, target)
			? findEditable(editor, ord, edgeIdx + dir, dir)
			: target;
		return (
			!!edTarget &&
			setStop(
				editor,
				rangeSelection(
					(sel as Extract<Selection, { kind: 'range' }>).anchor,
					edgePoint(editor, edTarget, toStart)
				)
			)
		);
	}

	if (indices) {
		const edgeId = ord[toStart ? indices[0]! : indices.at(-1)!]!;
		return (
			isVoidBlock(editor, edgeId) ||
			setStop(
				editor,
				ptSel(edgePoint(editor, edgeId, toStart), extend, edgePoint(editor, edgeId, !toStart))
			)
		);
	}
	const rSel = sel as Extract<Selection, { kind: 'range' }>;
	return (
		extend &&
		setStop(editor, rangeSelection(rSel.anchor, edgePoint(editor, rSel.focus.block, toStart)))
	);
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
	const activeId = isRange(sel) ? sel.focus.block : isBlocks(sel) ? sel.ids[0] : ord[0];
	const d: -1 | 1 = isRtl((activeId ? blockElOf(host, activeId) : null) ?? host)
		? (-dir as -1 | 1)
		: dir;

	if (!sel) return setStop(editor, stopSel(editor, d > 0 ? ord[0]! : ord.at(-1)!, d > 0));
	if (isBlocks(sel))
		return (editor.backend.stopCapturing(), stepBlocks(editor, sel.ids, d, extend, word));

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
		return setStop(editor, caret(pt.block, pt.offset, exit ? afterMarks : undefined));
	}

	const focus = sel.focus;
	const text = doc.textOf(focus.block);
	if (!extend && !word) {
		const cur = sel.marks ?? doc.marksAt(focus);
		const atNl = text.charCodeAt(focus.offset - (d < 0 ? 1 : 0)) === 10;
		const next = atNl ? {} : after(focus.block, text, focus.offset);
		if ((d > 0 || !focus.offset || atNl) && hasExitMark(cur, next))
			return setStop(editor, caret(focus.block, focus.offset, next));
	}
	editor.backend.stopCapturing();
	if (d < 0 ? focus.offset <= 0 : focus.offset >= text.length) {
		const idx = doc.indexOf(focus.block);
		return idx >= 0 && crossBlock(editor, ord, idx, d, extend, sel.anchor);
	}
	if (!word && !text.includes('\uFFFC') && RTL_RE.test(text) && LTR_RE.test(text)) return false;
	const pt: Point = {
		block: focus.block,
		offset: (word ? stepWord : stepGrapheme)(text, focus.offset, d)
	};
	return setSel(editor, ptSel(pt, extend, sel.anchor));
};

export const isOnVisualEdge = (
	host: HTMLElement | undefined,
	blockId: BlockId,
	text: string,
	offset: number,
	dir: -1 | 1
): boolean => {
	if (dir < 0 ? text.lastIndexOf('\n', offset - 1) !== -1 : text.indexOf('\n', offset) !== -1)
		return false;
	const cEl = host && blockElOf(host, blockId)?.querySelector<HTMLElement>(`[${CONTENT_ATTR}]`);
	const cr = cEl && host ? focusCaretRect(host) : null;
	if (!cEl || !cr) return true;
	const br = rectOf(cEl);
	const cs = styleOf(cEl);
	const top = br.top + (parseFloat(cs?.paddingTop ?? '') || 0);
	const bot = br.bottom - (parseFloat(cs?.paddingBottom ?? '') || 0);
	return (
		bot - top <= cr.height * 1.6 || (dir < 0 ? cr.top - top : bot - cr.bottom) <= cr.height * 0.9
	);
};

export const edgeParagraph = (editor: Editor, dir: -1 | 1): boolean => {
	if (editor.readonly) return false;
	editor.backend.stopCapturing();
	const ok = !!editor.transact(
		(tx) => !!insertDefaultInTx(editor, tx, null, dir < 0 ? 0 : tx.doc.children(null).length)
	);
	editor.backend.stopCapturing();
	return ok;
};

export const exitContainerVertical = (
	editor: Editor,
	ord: readonly BlockId[],
	containerId: BlockId,
	fromIdx: number,
	dir: -1 | 1,
	extend: boolean,
	anchor: Point
): boolean => {
	let i = fromIdx + dir;
	while (ord[i] && (ord[i] === containerId || isDescendantOf(editor.doc, ord[i]!, containerId)))
		i += dir;
	i = skipNonStops(editor, ord, i, dir);
	return ord[i]
		? crossBlock(editor, ord, i - dir, dir, extend, anchor)
		: !extend && (dir > 0 || isCollapsed(editor.selection)) && edgeParagraph(editor, dir);
};

type VerticalExitFn = (
	editor: Editor,
	ord: readonly BlockId[],
	edgeBlock: BlockId,
	idx: number,
	dir: -1 | 1,
	extend: boolean,
	onEdge: boolean,
	adjIdx: number,
	anchor: Point
) => boolean | null;
export const registerVerticalExit = portSetter<VerticalExitFn>('vExit');

const isEdgeBlock = (editor: Editor, id: BlockId, lead: boolean) => {
	const b = editor.doc.block(id);
	if (!b) return false;
	if (editor.doc.parentOf(id) !== null) return true;
	if (!lead) return b.type !== editor.defaultBlockType;
	const r = editor.roleOf(b.type);
	return !!(r?.void || r?.container || r?.island) || b.type === 'callout';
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
	if (isBlocks(sel)) {
		const indices = sortedIndices(editor, sel.ids);
		if (
			dir < 0 &&
			!extend &&
			sel.ids.length === 1 &&
			indices.length &&
			skipNonStops(editor, ord, indices[0]! - 1, -1) < 0 &&
			isEdgeBlock(editor, ord[indices[0]!]!, true)
		)
			return edgeParagraph(editor, -1);
		return (editor.backend.stopCapturing(), stepBlocks(editor, sel.ids, dir, extend));
	}

	const r = orderedRange(doc, sel)!;
	const edge = extend ? sel.focus : dir < 0 ? r.start : r.end;
	const atBoundary = dir < 0 ? edge.offset <= 0 : edge.offset >= doc.lengthOf(edge.block);
	const idx = doc.indexOf(edge.block);
	if (idx < 0) return false;

	const onEdge =
		atBoundary || isOnVisualEdge(host, edge.block, doc.textOf(edge.block), edge.offset, dir);
	const adjIdx = skipNonStops(editor, ord, idx + dir, dir);

	const exitRes = (portsOf(editor).vExit as VerticalExitFn | undefined)?.(
		editor,
		ord,
		edge.block,
		idx,
		dir,
		extend,
		onEdge,
		adjIdx,
		sel.anchor
	);
	if (exitRes !== undefined && exitRes !== null) return exitRes;

	if (!extend && onEdge && (dir > 0 ? adjIdx >= ord.length : adjIdx < 0 && isCollapsed(sel))) {
		if (isEdgeBlock(editor, edge.block, dir < 0)) return edgeParagraph(editor, dir);
		if (!atBoundary) return false;
	}

	if (!atBoundary) {
		if (!host || !onEdge) return false;
		const bEl = blockElOf(host, edge.block);
		if (
			![...(bEl?.children ?? [])].some(
				(c) => !hasAttr(c, CONTENT_ATTR) && !hasAttr(c, CHILDREN_ATTR)
			) &&
			(!ord[adjIdx] || !isVoidBlock(editor, ord[adjIdx]!))
		)
			return false;
	}

	editor.backend.stopCapturing();
	return (
		crossBlock(editor, ord, idx, dir, extend, sel.anchor) ||
		(!extend && !isCollapsed(sel) && setSel(editor, caret(edge.block, edge.offset)))
	);
};

/** Progressive Mod+A ladder: block text → block/table → layout/table container → all blocks (`sel.blocks.exact`). */
export const selectAll = (editor: Editor): boolean => {
	const { doc } = editor;
	const ord = doc.order();
	if (!ord.length) return false;
	const sel = editor.selection;
	let target: BlockId | null = null;
	let expand = false;
	if (isRange(sel) && sel.anchor.block === sel.focus.block) {
		const id = sel.anchor.block;
		const len = doc.lengthOf(id);
		const r = orderedRange(doc, sel)!;
		if (len > 0 && (r.start.offset || r.end.offset !== len))
			return setSel(editor, rangeSelection({ block: id, offset: 0 }, { block: id, offset: len }));
		target = findAncestor(doc, id, (c) => !!roleOfBlock(editor, c)?.table) ?? id;
		expand = target !== id;
	} else if (isBlocks(sel) && sel.ids[0]) {
		target = findAncestor(doc, sel.ids[0], (c) => {
			const r = roleOfBlock(editor, c);
			return (
				(!!r?.layout || !!r?.table || (!r?.container && sel.ids.length > 1)) &&
				sel.ids.every((id) => isDescendantOf(doc, id, c))
			);
		});
		expand = !!target;
	}
	let ids: readonly BlockId[] = target ? [target] : ord;
	if (target && expand) {
		const sub = [target];
		for (let i = 0; i < sub.length; i++) sub.splice(i + 1, 0, ...doc.children(sub[i]!));
		ids = sub;
	}
	return setSel(editor, blocksSelection(ids));
};

/** Escape: collapses block/expanded selection to a caret, or blurs host when already collapsed. */
export const handleEscape = (editor: Editor, host: HTMLElement): boolean => {
	const sel = editor.selection;
	if (isBlocks(sel)) {
		const { doc } = editor;
		const ord = doc.order();
		const idx = doc.indexOf(sel.ids[0]!);
		const next = findEditable(editor, ord, idx, 1);
		const prev = next ? null : findEditable(editor, ord, idx - 1, -1);
		const to = next ? caret(next, 0) : prev ? caret(prev, doc.lengthOf(prev)) : null;
		editor.setSelection(to);
		if (!to) host.blur();
		return true;
	}
	return !(isRange(sel) && !isCollapsed(sel)) && (host.blur(), true);
};
