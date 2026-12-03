import type { Block } from '$lib/block/block.svelte.js';
import type { BlockMovePosition } from '$lib/session/moves.js';
import { BLOCK_SEL, rect, styleOf } from '$lib/utils/dom.js';

export type DropPlacement = {
	target: Block;
	node: HTMLElement;
	position: BlockMovePosition;
	blocked?: boolean;
};

export const isBeside = (position: BlockMovePosition): position is 'left' | 'right' =>
	position === 'left' || position === 'right';

export const getOwnRowBottom = (node: HTMLElement, r = rect(node)) => {
	const child = node.querySelector<HTMLElement>(BLOCK_SEL);
	const cr = child && rect(child);
	return cr && cr.height > 0 && cr.top >= r.top && cr.top < r.bottom ? cr.top : r.bottom;
};

export const ownRow = (node: HTMLElement) => {
	const r = rect(node);
	return new DOMRect(r.left, r.top, r.width, Math.max(0, getOwnRowBottom(node, r) - r.top));
};

const own = (node: HTMLElement, sel: string) =>
	Array.from(node.querySelectorAll(sel)).find((el) => el.closest(BLOCK_SEL) === node);

export const ownTextRow = (node: HTMLElement) => {
	const row = own(node, '[data-edytor-text="true"]')?.getClientRects()[0];
	return row && row.height > 0 ? row : rect(node);
};

export const cssVar = (node: HTMLElement, name: string) =>
	styleOf(node)?.getPropertyValue(name).trim();

export const nestIndent = (node: HTMLElement) => {
	const v = cssVar(node, '--edytor-nest-indent');
	return v?.endsWith('px') ? parseFloat(v) : 24;
};

export const overEmptyBody = (node: HTMLElement, y: number) => {
	const r = own(node, '[data-edytor-empty-body]');
	const b = r && rect(r);
	return !!b && b.height > 0 && y >= b.top && y <= b.bottom;
};

export const DROP_REACH = 240;
export const BESIDE_MARGIN = 120;

export type DropMargin = {
	side: 'left' | 'right';
	zone: 'handles' | 'beside' | 'reorder';
};

export const marginAt = (
	x: number,
	{ start, end, handles, reach }: { start: number; end: number; handles: number; reach: number }
): DropMargin | null => {
	if (x >= start && x <= end) return null;
	if (x < start && x >= start - handles) return { side: 'left', zone: 'handles' };
	const side = x < start ? 'left' : 'right';
	const out = side === 'left' ? start - handles - x : x - end;
	if (out > reach) return null;
	return { side, zone: out <= Math.min(BESIDE_MARGIN, reach) ? 'beside' : 'reorder' };
};

export const dropReach = (style: CSSStyleDeclaration | undefined) => {
	const v = style?.getPropertyValue('--edytor-drop-reach').trim();
	const px = v?.endsWith('px') ? parseFloat(v) : NaN;
	return Number.isFinite(px) && px >= 0 ? px : DROP_REACH;
};
