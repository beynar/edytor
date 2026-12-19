import { max, min } from '../utils/collections.js';
import { blockIndex, blockLength, blockOf, blockOrder } from './access.js';
import { clamp0, eq } from './local.js';
import type { BlockId, DocView, Marks, Point, Selection, Tx } from './types.js';

export const point = (block: BlockId, offset: number): Point => ({ block, offset });

export const rangeSelection = (anchor: Point, focus: Point, marks?: Marks): Selection => ({
	kind: 'range',
	anchor,
	focus,
	...(marks && { marks })
});

export const caret = (block: BlockId, offset: number, marks?: Marks): Selection => {
	const p = point(block, offset);
	return rangeSelection(p, p, marks);
};

export const selectCaret = (tx: Tx, block: BlockId, offset = 0, marks?: Marks): true => (
	tx.select(caret(block, offset, marks)),
	true
);

export const blocksSelection = (ids: readonly BlockId[]): Selection =>
	ids[0] ? { kind: 'blocks', ids } : null;

export const samePoint = (a: Point | null | undefined, b: Point | null | undefined): boolean =>
	a === b || !!(a && b && a.block === b.block && a.offset === b.offset);

export const isRange = (sel: Selection): sel is Extract<Selection, { kind: 'range' }> =>
	sel?.kind === 'range';
export const isBlocks = (sel: Selection): sel is Extract<Selection, { kind: 'blocks' }> =>
	sel?.kind === 'blocks';

export const isCollapsed = (sel: Selection): boolean =>
	isRange(sel) && samePoint(sel.anchor, sel.focus);

type Range = Extract<Selection, { kind: 'range' }>;
export const isCaret = isCollapsed as (sel: Selection) => sel is Range;
export const isExpanded = (sel: Selection): sel is Range => isRange(sel) && !isCollapsed(sel);
export const sameEndpoints = (a: Selection, b: Selection): boolean =>
	isRange(a) && isRange(b) && samePoint(a.anchor, b.anchor) && samePoint(a.focus, b.focus);
export const sameSelection = (a: Selection, b: Selection): boolean =>
	a === b ||
	(!!a &&
		!!b &&
		a.kind === b.kind &&
		(isRange(a)
			? sameEndpoints(a, b) && eq(a.marks, (b as Range).marks)
			: eq(a.ids, (b as Extract<Selection, { kind: 'blocks' }>).ids)));

/** Compare two points in document display order. */
export const comparePoint = (doc: DocView, a: Point, b: Point): number =>
	a.block === b.block ? a.offset - b.offset : blockIndex(doc, a.block) - blockIndex(doc, b.block);

/** Ordered `{ start, end, backward }` for a range selection. */
export const orderedRange = (
	doc: DocView,
	sel: Selection
): { start: Point; end: Point; backward: boolean } | null => {
	if (!isRange(sel)) return null;
	const { anchor, focus } = sel,
		backward = comparePoint(doc, anchor, focus) > 0;
	return { start: backward ? focus : anchor, end: backward ? anchor : focus, backward };
};

/** Pull a hanging range (`start.offset === 0 && end.offset === 0` across blocks) back to the end of the preceding stop. */
export const unhangRange = (
	doc: DocView,
	r: { start: Point; end: Point },
	isStop?: (id: BlockId) => boolean
): { start: Point; end: Point } => {
	const { start, end } = r;
	if (start.block === end.block || start.offset || end.offset) return r;
	const ord = blockOrder(doc),
		startIdx = blockIndex(doc, start.block);
	let i = blockIndex(doc, end.block) - 1;
	while (i > startIdx && isStop && !isStop(ord[i]!)) i--;
	const prev = ord[i];
	return i < startIdx || !prev ? r : { start, end: point(prev, blockLength(doc, prev)) };
};

/** Clamp a point into a live block's valid offset range. */
export const clampPoint = (doc: DocView, p: Point): Point | null => {
	const { block, offset } = p;
	let c: number;
	return blockOf(doc, block)
		? (c = clamp0(offset, blockLength(doc, block))) === offset
			? p
			: point(block, c)
		: null;
};

/** Repair a selection against the current document after deletions or remote updates. */
export const repairSelection = (doc: DocView, sel: Selection): Selection => {
	if (!sel) return null;
	let res: Selection;
	if (isBlocks(sel)) {
		const live = sel.ids.filter((id) => blockOf(doc, id));
		res = live[0] && live.length === sel.ids.length ? sel : blocksSelection(live);
	} else {
		const { anchor: sa, focus: sf, marks } = sel,
			a = clampPoint(doc, sa),
			f = clampPoint(doc, sf),
			p = a || f;
		res =
			a === sa && f === sf
				? sel
				: p && rangeSelection(p, f || p, (a && f && marks) as Marks | undefined);
	}
	const first = !res && blockOrder(doc)[0];
	return res || (first ? caret(first, 0) : null);
};

/** Blocks spanned by a range selection in display order. */
export const blocksInRange = (doc: DocView, start: Point, end: Point): BlockId[] => {
	const sb = start.block,
		eb = end.block;
	if (sb === eb) return [sb];
	const i0 = blockIndex(doc, sb),
		i1 = blockIndex(doc, eb);
	return i0 < 0 || i1 < 0 ? [] : (blockOrder(doc).slice(min(i0, i1), max(i0, i1) + 1) as BlockId[]);
};
