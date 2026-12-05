import type { BlockId, DocView, Marks, Point, Selection } from './types.js';

export const point = (block: BlockId, offset: number): Point => ({ block, offset });

export const caret = (block: BlockId, offset: number, marks?: Marks): Selection =>
	marks
		? { kind: 'range', anchor: { block, offset }, focus: { block, offset }, marks }
		: { kind: 'range', anchor: { block, offset }, focus: { block, offset } };

export const rangeSelection = (anchor: Point, focus: Point, marks?: Marks): Selection =>
	marks ? { kind: 'range', anchor, focus, marks } : { kind: 'range', anchor, focus };

export const blocksSelection = (ids: readonly BlockId[]): Selection =>
	ids.length ? { kind: 'blocks', ids } : null;

export const isCollapsed = (sel: Selection): boolean =>
	sel?.kind === 'range' &&
	sel.anchor.block === sel.focus.block &&
	sel.anchor.offset === sel.focus.offset;

export const samePoint = (a: Point | null | undefined, b: Point | null | undefined): boolean =>
	a === b || (!!a && !!b && a.block === b.block && a.offset === b.offset);

const sameOptMarks = (a?: Marks, b?: Marks): boolean => {
	if (a === b) return true;
	if (!a || !b) return false;
	const ka = Object.keys(a);
	const kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	for (const k of ka) if (a[k] !== b[k]) return false;
	return true;
};

export const sameSelection = (a: Selection, b: Selection): boolean => {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	if (a.kind === 'blocks' && b.kind === 'blocks')
		return a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
	return (
		a.kind === 'range' &&
		b.kind === 'range' &&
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
	if (sel?.kind !== 'range') return null;
	const cmp = comparePoint(doc, sel.anchor, sel.focus);
	return cmp <= 0
		? { start: sel.anchor, end: sel.focus, backward: false }
		: { start: sel.focus, end: sel.anchor, backward: true };
};

/** Clamp a point into a live block's valid offset range. */
export const clampPoint = (doc: DocView, p: Point): Point | null => {
	if (!doc.block(p.block)) return null;
	const max = doc.lengthOf(p.block);
	const offset = p.offset < 0 ? 0 : p.offset > max ? max : p.offset;
	return offset === p.offset ? p : { block: p.block, offset };
};

/** Repair a selection against the current document after deletions or remote updates. */
export const repairSelection = (doc: DocView, sel: Selection): Selection => {
	if (!sel) return null;
	if (sel.kind === 'blocks') {
		const live = sel.ids.filter((id) => doc.block(id) !== undefined);
		if (live.length) return live.length === sel.ids.length ? sel : { kind: 'blocks', ids: live };
		const first = doc.order()[0];
		return first ? caret(first, 0) : null;
	}
	const anchor = clampPoint(doc, sel.anchor);
	const focus = clampPoint(doc, sel.focus);
	if (anchor && focus) {
		if (anchor === sel.anchor && focus === sel.focus) return sel;
		return rangeSelection(anchor, focus, sel.marks);
	}
	const fallback = anchor ?? focus;
	if (fallback) return caret(fallback.block, fallback.offset);
	const first = doc.order()[0];
	return first ? caret(first, 0) : null;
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
