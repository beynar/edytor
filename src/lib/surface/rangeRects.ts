import type { Text } from '$lib/text/text.svelte.js';
import { domPointOf } from '../selection/selection.svelte.js';
import { renderSkipped, rendered } from './overlay.js';
import { rect as boxOf } from '$lib/utils/dom.js';

export type RemoteSelectionRect = { left: number; top: number; width: number; height: number };
export type TextPoint = { text: Text; offset: number };
export type DomPoint = { node: Node; offset: number; text: Text };

export const findDomPoint = ({ text, offset }: TextPoint): DomPoint | null => {
	if (!text.node) return null;
	const [node, at] = domPointOf(text.node, offset);
	return { node, offset: at, text };
};

export const toRect = (
	r: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
	origin: DOMRect
): RemoteSelectionRect => ({
	left: r.left - origin.left,
	top: r.top - origin.top,
	width: Math.max(r.width, 2),
	height: Math.max(r.height, 16)
});

export const fallbackRect = (point: DomPoint, origin: DOMRect, editor: HTMLElement) => {
	const r = point.text.node && boxOf(rendered(point.text.node));
	const e = boxOf(editor);
	return toRect(
		r && (r.width || r.height) ? r : { left: e.left, top: e.top, width: 2, height: 16 },
		origin
	);
};

export const getSelectionRects = (
	start: DomPoint,
	end: DomPoint,
	origin: DOMRect,
	editor: HTMLElement
): RemoteSelectionRect[] => {
	const range = (start.node.ownerDocument ?? editor.ownerDocument).createRange();
	range.setStart(start.node, start.offset);
	range.setEnd(end.node, end.offset);
	if (range.collapsed && (start.node !== end.node || start.offset !== end.offset)) {
		range.setStart(end.node, end.offset);
		range.setEnd(start.node, start.offset);
	}
	if (range.collapsed) return [];
	if (
		(start.text.node && renderSkipped(start.text.node)) ||
		(end.text.node && renderSkipped(end.text.node))
	)
		return [fallbackRect(start, origin, editor)];
	const seen = new Set<string>();
	const rects: RemoteSelectionRect[] = [];
	for (const r of range.getClientRects()) {
		if (!r.width && !r.height) continue;
		const rr = toRect(r, origin);
		const k = `${rr.left}:${rr.top}:${rr.width}:${rr.height}`;
		if (!seen.has(k)) (seen.add(k), rects.push(rr));
	}
	return rects.length ? rects : [fallbackRect(start, origin, editor)];
};

/** The rects of the text between two points, relative to the overlay's `origin` (none when not mounted). */
export const rangeRects = (
	edytor: { node?: HTMLElement },
	start: TextPoint,
	end: TextPoint,
	origin: DOMRect
): RemoteSelectionRect[] => {
	const [a, b] = [findDomPoint(start), findDomPoint(end)];
	return a && b && edytor.node ? getSelectionRects(a, b, origin, edytor.node) : [];
};
