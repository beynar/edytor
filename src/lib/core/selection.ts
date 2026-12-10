import { clamp0 } from './local.js';
import type { BlockId, DocView, Marks, Point, Selection } from './types.js';

export const point = (block: BlockId, offset: number): Point => ({ block, offset });

export const rangeSelection = (anchor: Point, focus: Point, marks?: Marks): Selection =>
	marks ? { kind: 'range', anchor, focus, marks } : { kind: 'range', anchor, focus };

export const caret = (block: BlockId, offset: number, marks?: Marks): Selection =>
	rangeSelection({ block, offset }, { block, offset }, marks);

export const blocksSelection = (ids: readonly BlockId[]): Selection =>
	ids.length ? { kind: 'blocks', ids } : null;

export const samePoint = (a: Point | null | undefined, b: Point | null | undefined): boolean =>
	a === b || (!!a && !!b && a.block === b.block && a.offset === b.offset);

export const isRange = (sel: Selection): sel is Extract<Selection, { kind: 'range' }> =>
	sel?.kind === 'range';
export const isBlocks = (sel: Selection): sel is Extract<Selection, { kind: 'blocks' }> =>
	sel?.kind === 'blocks';

export const isCollapsed = (sel: Selection): boolean =>
	isRange(sel) && samePoint(sel.anchor, sel.focus);

const sameOptMarks = (a?: Marks, b?: Marks): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	const ka = Object.keys(a);
	return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export const sameSelection = (a: Selection, b: Selection): boolean => {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	if (isBlocks(a) && isBlocks(b))
		return a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
	return (
		isRange(a) &&
		isRange(b) &&
		samePoint(a.anchor, b.anchor) &&
		samePoint(a.focus, b.focus) &&
		sameOptMarks(a.marks, b.marks)
	);
};

/** Compare two points in document display order. */
export const comparePoint = (doc: DocView, a: Point, b: Point): number => {
	if (a.block === b.block) return a.offset - b.offset;
	return doc.indexOf(a.block) - doc.indexOf(b.block);
};

/** Ordered `{ start, end, backward }` for a range selection. */
export const orderedRange = (
	doc: DocView,
	sel: Selection
): { start: Point; end: Point; backward: boolean } | null => {
	if (!isRange(sel)) return null;
	const cmp = comparePoint(doc, sel.anchor, sel.focus);
	return cmp <= 0
		? { start: sel.anchor, end: sel.focus, backward: false }
		: { start: sel.focus, end: sel.anchor, backward: true };
};

/** Pull a hanging range (`start.offset === 0 && end.offset === 0` across blocks) back to the end of the preceding stop. */
export const unhangRange = (
	doc: DocView,
	r: { start: Point; end: Point },
	isStop?: (id: BlockId) => boolean
): { start: Point; end: Point } => {
	if (r.start.block === r.end.block || r.start.offset > 0 || r.end.offset > 0) return r;
	const ord = doc.order();
	const startIdx = doc.indexOf(r.start.block);
	let i = doc.indexOf(r.end.block) - 1;
	while (i > startIdx && isStop && !isStop(ord[i]!)) i--;
	if (i < startIdx || !ord[i]) return r;
	const prev = ord[i]!;
	return { start: r.start, end: { block: prev, offset: doc.lengthOf(prev) } };
};

/** Clamp a point into a live block's valid offset range. */
export const clampPoint = (doc: DocView, p: Point): Point | null => {
	if (!doc.block(p.block)) return null;
	const offset = clamp0(p.offset, doc.lengthOf(p.block));
	return offset === p.offset ? p : { block: p.block, offset };
};

/** Repair a selection against the current document after deletions or remote updates. */
export const repairSelection = (doc: DocView, sel: Selection): Selection => {
	if (!sel) return null;
	const firstCaret = () => {
		const first = doc.order()[0];
		return first ? caret(first, 0) : null;
	};
	if (isBlocks(sel)) {
		const live = sel.ids.filter((id) => doc.block(id) !== undefined);
		return !live.length
			? firstCaret()
			: live.length === sel.ids.length
				? sel
				: { kind: 'blocks', ids: live };
	}
	const anchor = clampPoint(doc, sel.anchor);
	const focus = clampPoint(doc, sel.focus);
	if (anchor && focus)
		return anchor === sel.anchor && focus === sel.focus
			? sel
			: rangeSelection(anchor, focus, sel.marks);
	const fb = anchor ?? focus;
	return fb ? caret(fb.block, fb.offset) : firstCaret();
};

/** Blocks spanned by a range selection in display order. */
export const blocksInRange = (doc: DocView, start: Point, end: Point): BlockId[] => {
	if (start.block === end.block) return [start.block];
	const ord = doc.order();
	const i0 = doc.indexOf(start.block);
	const i1 = doc.indexOf(end.block);
	if (i0 < 0 || i1 < 0) return [];
	return ord.slice(Math.min(i0, i1), Math.max(i0, i1) + 1) as BlockId[];
};
