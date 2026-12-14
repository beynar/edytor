import { keys, max, min } from '../utils/collections.js';
import {
	defaultTypeOf,
	edDoc,
	selectionOf,
	setSelOf,
	roleFor,
	marksAtPoint,
	blockIndex,
	blockLength,
	blockOf,
	blockOrder,
	blockText,
	childrenOf
} from '../core/access.js';
import { isReadonly } from '../core/editor.js';
import {
	stopCap,
	findAncestor,
	insertDefaultInTx,
	isContainer,
	isDescendantOf,
	isSpecialRole,
	isVoidBlock,
	roleOfBlock,
	runIsolated,
	skipNonStops,
	stepGrapheme,
	stepWord
} from '../commands/text.js';
import { portSetter, portsOf } from '../core/local.js';
import {
	blocksSelection,
	isBlocks,
	isExpanded,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection,
	point
} from '../core/selection.js';
import type { BlockId, DocView, Editor, Marks, Point, Selection } from '../core/types.js';
import { closestAttr, rect as rectOf, styleOf } from '../utils/dom.js';
import {
	blockElOf,
	CHILDREN_ATTR,
	CONTENT_ATTR,
	focusCaretRect,
	ga,
	hasAttr,
	LTR_RE,
	qsAttr,
	RTL_RE
} from './domSelection.js';

const findEditable = (
	editor: Editor,
	ord: readonly BlockId[],
	from: number,
	dir: -1 | 1
): BlockId | undefined => {
	for (let id; (id = ord[(from = skipNonStops(editor, ord, from, dir))]); from += dir)
		if (!isVoidBlock(editor, id)) return id;
};

const edgePoint = (editor: Editor, id: BlockId, toStart: boolean): Point =>
	point(id, toStart ? 0 : blockLength(edDoc(editor), id));

const ptSel = (pt: Point, anchor?: Point | null | false, marks?: Marks | false): Selection =>
	rangeSelection(anchor || pt, pt, marks as Marks);

export const edgeSel = (
	editor: Editor,
	id: BlockId,
	toStart: boolean,
	anchor?: Point | boolean | null
): Selection =>
	ptSel(edgePoint(editor, id, toStart), anchor === true ? edgePoint(editor, id, !toStart) : anchor);

export const stopSel = (
	editor: Editor,
	id: BlockId,
	toStart: boolean,
	anchor?: Point | null | false
): Selection =>
	isVoidBlock(editor, id) ? blocksSelection([id]) : edgeSel(editor, id, toStart, anchor);

const navCtx = (editor: Editor) => {
	const doc = edDoc(editor);
	return [doc, blockOrder(doc), selectionOf(editor)] as const;
};
const setSel = (editor: Editor, sel: Selection, stop?: boolean): true => (
	stop && stopCap(editor),
	setSelOf(editor, sel),
	true
);

const crossBlock = (
	editor: Editor,
	ord: readonly BlockId[],
	idx: number,
	dir: -1 | 1,
	anchor?: Point | false
): boolean => {
	const adjIdx = skipNonStops(editor, ord, idx + dir, dir),
		t = anchor ? findEditable(editor, ord, adjIdx, dir) : ord[adjIdx];
	return !!t && setSel(editor, stopSel(editor, t, dir > 0, anchor));
};

// Navigation only needs the two extremes, even for a reversed selection.
const bounds = (editor: Editor, doc: DocView, ids: readonly BlockId[], editable?: boolean) => {
	let first = Infinity,
		last = -1;
	for (const id of ids) {
		const i = blockIndex(doc, id);
		if (i >= 0 && (!editable || !isSpecialRole(roleOfBlock(editor, id, doc)))) {
			first = min(first, i);
			last = max(last, i);
		}
	}
	return last >= 0 && ([first, last] as const);
};
const stepBlocks = (
	editor: Editor,
	doc: DocView,
	ord: readonly BlockId[],
	ids: readonly BlockId[],
	dir: -1 | 1,
	extend: boolean,
	word?: boolean
): boolean => {
	stopCap(editor);
	const indices = bounds(editor, doc, ids, word);
	if (!indices) return !!word;
	const back = dir < 0,
		edgeIdx = indices[+!back];
	if (word) {
		const anchor = extend && edgePoint(editor, ord[indices[+back]]!, !back);
		return (
			(anchor && crossBlock(editor, ord, edgeIdx, dir, anchor)) ||
			setSel(editor, edgeSel(editor, ord[edgeIdx]!, back, anchor))
		);
	}
	if (extend) {
		const adj = ord[skipNonStops(editor, ord, edgeIdx + dir, dir)];
		if (adj) {
			const rest = ids.filter((x) => x !== adj);
			setSelOf(editor, blocksSelection(back ? [adj, ...rest] : [...rest, adj]));
		}
	} else crossBlock(editor, ord, edgeIdx, dir);
	return true;
};

/** Handle Home / End / PageUp / PageDown over block selections, document boundaries, and Shift+End. */
export const stepEdge = (
	editor: Editor,
	toStart: boolean,
	page: boolean,
	extend: boolean
): boolean => {
	const [doc, ord, sel] = navCtx(editor);
	if (!ord[0] || !sel) return false;
	let indices: readonly [number, number] | false | undefined,
		id: BlockId | undefined,
		next: Selection | false | '' | undefined;
	if (isBlocks(sel) && !(indices = bounds(editor, doc, sel.ids))) return false;
	if (page) {
		const dir: -1 | 1 = toStart ? 1 : -1,
			edgeIdx = skipNonStops(editor, ord, toStart ? 0 : ord.length - 1, dir),
			target = ord[edgeIdx];
		if (!target) return !!indices;
		if (!extend) next = stopSel(editor, target, toStart);
		else if (indices)
			next = blocksSelection(
				ord
					.slice(min(edgeIdx, indices[0]), max(edgeIdx, indices[1]) + 1)
					.filter((b) => !isContainer(editor, doc, b))
			);
		else id = findEditable(editor, ord, edgeIdx, dir);
	} else if (indices) {
		if (isVoidBlock(editor, (id = ord[indices[+!toStart]]!))) return true;
	} else if (extend) id = (sel as Extract<Selection, { kind: 'range' }>).focus.block;
	return (
		!!(next ??=
			id &&
			edgeSel(
				editor,
				id,
				toStart,
				indices ? extend : (sel as Extract<Selection, { kind: 'range' }>).anchor
			)) && setSel(editor, next as Selection, true)
	);
};

/** Grapheme-aware, atom-aware, RTL-aware horizontal navigation across characters, words, and blocks. */
export const stepHorizontal = (
	editor: Editor,
	host: HTMLElement,
	dir: -1 | 1,
	extend: boolean,
	word?: boolean
): boolean => {
	const [doc, ord, sel] = navCtx(editor);
	if (!ord[0]) return false;
	const rtlEl =
			blockElOf(host, isRange(sel) ? sel.focus.block : isBlocks(sel) ? sel.ids[0]! : ord[0]!) ||
			host,
		d: -1 | 1 =
			styleOf(rtlEl)?.direction === 'rtl' ||
			(rtlEl.style.direction !== 'ltr' && /^rtl$/i.test(ga(closestAttr(rtlEl, 'dir'), 'dir')!))
				? (-dir as -1 | 1)
				: dir,
		back = d < 0;

	if (!sel) return setSel(editor, stopSel(editor, ord.at(back ? -1 : 0)!, !back), true);
	if (isBlocks(sel)) return stepBlocks(editor, doc, ord, sel.ids, d, extend, word);

	const { anchor, focus } = sel,
		{ block: fb, offset: fo } = focus,
		text = blockText(doc, fb);

	if (!extend) {
		const collapsed = isCollapsed(sel),
			pt = orderedRange(doc, sel)![back ? 'start' : 'end'],
			{ block: pb, offset: po } = pt,
			ch = blockText(doc, pb)[po],
			next: Marks = !back && ch && ch !== '\n' ? marksAtPoint(doc, point(pb, po + 1)) : {},
			cur =
				(collapsed ? !word && (!back || !fo || text[fo - 1] === '\n') : !back) &&
				((collapsed && sel.marks) || marksAtPoint(doc, pt)),
			exit =
				cur &&
				(collapsed
					? keys(cur).some((k) => cur[k] && next[k] !== cur[k])
					: (cur.code && !next.code) || (cur.link && !next.link));
		if (!collapsed || exit)
			return setSel(editor, ptSel(pt, false, (exit && next) as Marks | false), true);
	}
	stopCap(editor);
	if (back ? !fo : fo >= text.length) {
		const idx = blockIndex(doc, fb);
		return idx >= 0 && crossBlock(editor, ord, idx, d, extend && anchor);
	}
	if (!word && !text.includes('\uFFFC') && RTL_RE.test(text) && LTR_RE.test(text)) return false;
	return setSel(
		editor,
		ptSel(point(fb, (word ? stepWord : stepGrapheme)(text, fo, d)), extend && anchor)
	);
};

// A possible first soft wrap needs a second measurement only for table
// navigation. The browser handles this ambiguity in ordinary paragraphs.
export const visualEdge = (
	host: HTMLElement | undefined,
	blockId: BlockId,
	text: string,
	offset: number,
	dir: -1 | 1
): boolean | HTMLElement => {
	const back = dir < 0;
	if (text.slice(back ? 0 : offset, back ? offset : 1 / 0).includes('\n')) return false;
	const cEl = host && qsAttr(blockElOf(host, blockId), CONTENT_ATTR),
		cr = cEl && focusCaretRect(host);
	if (!cr) return true;
	const br = rectOf(cEl),
		cs = styleOf(cEl),
		pad = (v?: string) => parseFloat(v!) || 0,
		top = br.top + pad(cs?.paddingTop),
		bot = br.bottom - pad(cs?.paddingBottom),
		h = cr.height,
		gap = back ? cr.top - top : bot - cr.bottom;
	return bot - top <= h * 1.6 || gap <= h * 0.9 || (back && gap < h * 2.5 && cEl);
};

export const edgeParagraph = (editor: Editor, dir: -1 | 1): boolean =>
	!isReadonly(editor) &&
	runIsolated(
		editor,
		(tx) => !!insertDefaultInTx(editor, tx, null, dir < 0 ? 0 : childrenOf(tx.doc, null).length)
	);

export const exitContainerVertical = (
	editor: Editor,
	ord: readonly BlockId[],
	containerId: BlockId,
	fromIdx: number,
	dir: -1 | 1,
	extend: boolean,
	anchor: Point
): boolean => {
	const doc = edDoc(editor);
	for (
		let id;
		(id = ord[(fromIdx += dir)]) && (id === containerId || isDescendantOf(doc, id, containerId));
	);
	return (
		crossBlock(editor, ord, fromIdx - dir, dir, extend && anchor) ||
		(!extend && (dir > 0 || isCollapsed(selectionOf(editor))) && edgeParagraph(editor, dir))
	);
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

const isEdgeBlock = (editor: Editor, doc: DocView, id: BlockId, lead: boolean) => {
	const b = blockOf(doc, id),
		t = b?.type;
	return (
		t &&
		(b.parent ||
			(lead
				? isSpecialRole(roleFor(editor, t), true) || t === 'callout'
				: t !== defaultTypeOf(editor)))
	);
};

/** Vertical boundary navigation: crosses block boundaries cleanly at block start/end, exits columns/last-stops, or steps across void blocks. */
export const stepVertical = (
	editor: Editor,
	dir: -1 | 1,
	extend: boolean,
	host?: HTMLElement
): boolean => {
	const [doc, ord, sel] = navCtx(editor);
	if (!ord[0] || !sel) return false;
	const back = dir < 0;
	if (isBlocks(sel)) {
		const ids = sel.ids,
			id = ids[0]!;
		if (
			back &&
			!extend &&
			!ids[1] &&
			skipNonStops(editor, ord, blockIndex(doc, id) - 1, -1) < 0 &&
			isEdgeBlock(editor, doc, id, true)
		)
			return edgeParagraph(editor, -1);
		return stepBlocks(editor, doc, ord, ids, dir, extend);
	}

	const { anchor, focus } = sel,
		edgePt = extend ? focus : orderedRange(doc, sel)![back ? 'start' : 'end'],
		{ block: eb, offset: eo } = edgePt,
		atBoundary = back ? !eo : eo >= blockLength(doc, eb),
		idx = blockIndex(doc, eb);
	if (idx < 0) return false;

	const onEdge = atBoundary || visualEdge(host, eb, blockText(doc, eb), eo, dir) === true,
		adjIdx = skipNonStops(editor, ord, idx + dir, dir),
		exitRes = (portsOf(editor).vExit as VerticalExitFn | undefined)?.(
			editor,
			ord,
			eb,
			idx,
			dir,
			extend,
			onEdge,
			adjIdx,
			anchor
		);
	if (exitRes != null) return exitRes;
	if (!onEdge) return false;
	const collapsed = isCollapsed(sel),
		adj = ord[adjIdx],
		// Extending from a paragraph boundary onto a void selects that block.
		// A pre-existing text range continues across it to the next text stop.
		adjacent = adj && isVoidBlock(editor, adj);

	if (!extend && !adj && (!back || collapsed)) {
		if (isEdgeBlock(editor, doc, eb, back)) return edgeParagraph(editor, dir);
		if (!atBoundary) return false;
	}

	if (
		!atBoundary &&
		(!host ||
			(!adjacent &&
				![...(blockElOf(host, eb)?.children ?? [])].some(
					(c) => !hasAttr(c, CONTENT_ATTR) && !hasAttr(c, CHILDREN_ATTR)
				)))
	)
		return false;

	stopCap(editor);
	return (
		crossBlock(editor, ord, idx, dir, extend && !(collapsed && atBoundary && adjacent) && anchor) ||
		(!extend && !collapsed && setSel(editor, ptSel(edgePt)))
	);
};

/** Progressive Mod+A ladder: block text → block/table → layout/table container → all blocks (`sel.blocks.exact`). */
export const selectAll = (editor: Editor): boolean => {
	const [doc, ord, sel] = navCtx(editor);
	if (!ord[0]) return false;
	const a = isRange(sel) && sel.anchor,
		rb = a && a.block,
		inBlk = !!rb && rb === sel.focus.block,
		sIds = (inBlk ? [rb] : isBlocks(sel) && sel.ids) as readonly BlockId[] | undefined;
	if (inBlk) {
		const ao = a.offset,
			fo = sel.focus.offset,
			len = blockLength(doc, rb);
		if (len && (min(ao, fo) || max(ao, fo) !== len))
			return setSel(editor, edgeSel(editor, rb, false, true));
	}
	const anc =
		sIds?.[0] &&
		findAncestor(doc, sIds[0], (c) => {
			const r = roleOfBlock(editor, c);
			return (
				!!(r?.table || (!inBlk && (r?.layout || (!r?.container && sIds[1])))) &&
				sIds.every((id) => isDescendantOf(doc, id, c))
			);
		});
	return setSel(
		editor,
		blocksSelection(
			anc ? ord.filter((id) => id === anc || isDescendantOf(doc, id, anc)) : inBlk ? sIds! : ord
		)
	);
};

/** Escape: collapses block/expanded selection to a caret, or blurs host when already collapsed. */
export const handleEscape = (editor: Editor, host: HTMLElement): boolean => {
	const [doc, ord, sel] = navCtx(editor);
	if (!isBlocks(sel)) return !isExpanded(sel) && (host.blur(), true);
	const idx = blockIndex(doc, sel.ids[0]!),
		next = findEditable(editor, ord, idx, 1),
		hit = next || findEditable(editor, ord, idx - 1, -1);
	return setSel(editor, hit ? edgeSel(editor, hit, !!next) : (host.blur(), null));
};
