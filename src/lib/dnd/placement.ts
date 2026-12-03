import type { Block } from '$lib/block/block.svelte.js';
import type { BlockMovePosition } from '$lib/session/moves.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { HIDDEN, hidden } from '$lib/selection/visibility.js';
import type { DropIndicator } from './dropIndicator.js';
import {
	dropReach,
	getOwnRowBottom,
	isBeside,
	marginAt,
	nestIndent,
	overEmptyBody,
	ownRow,
	ownTextRow,
	type DropPlacement
} from './geometry.js';
import { stacks } from './stacking.js';

export type Input = { clientX: number; clientY: number };

export type Drag = {
	group: readonly Block[];
	fits: (placement: DropPlacement) => boolean;
};

export const SLOP_X = 20;
export const SLOP_Y = 24;
const BLOCK_SEL = '[data-edytor-block="true"]';
const colOf = (b: Block) => ownTextRow(b.node!).left;
const boxOf = (el: Element) => el.getBoundingClientRect();
const carrierOf = (d: Drag, r: Block) => d.group.find((m) => m === r || r.isChildOf(m));

export const isDropTarget = (edytor: Edytor, block: Block) =>
	block.movable && !edytor.facade.isTableRow(block.id);

type ResolverContext = {
	targetOf: (node: HTMLElement) => Block | undefined;
	handle: () => HTMLElement | null;
	indicator: DropIndicator;
};

export class DropResolver {
	constructor(
		private readonly edytor: Edytor,
		private readonly ctx: ResolverContext
	) {}

	targetOf = (node: HTMLElement) => this.ctx.targetOf(node);

	at(drag: Drag, row: Block, input: Input, before: boolean): DropPlacement | null | false {
		const aside = this.beside(drag, row, input);
		if (aside !== undefined) return aside ?? false;
		const z = this.zones(drag, row, input);
		return pickOf(drag, before ? [z.before, z.after] : [z.after, z.before]);
	}

	hitAt(input: Input): HTMLElement | null {
		const root = this.edytor.node;
		if (!root || this.inHandleColumn(input.clientX)) return null;
		for (const hit of root.ownerDocument.elementsFromPoint?.(input.clientX, input.clientY) ?? [])
			for (
				let at = hit.closest<HTMLElement>(BLOCK_SEL);
				at && root.contains(at);
				at = at.parentElement?.closest<HTMLElement>(BLOCK_SEL) ?? null
			)
				if (this.ctx.targetOf(at)) return at;
		return null;
	}

	over(drag: Drag, node: HTMLElement, input: Input): DropPlacement | null | false {
		const target = this.ctx.targetOf(node);
		if (!target) return null;
		const row = this.rowAt(drag, target, node, input);
		if (!row.node) return null;
		const r = ownRow(row.node);
		return this.at(drag, row, input, input.clientY < r.top + r.height / 2);
	}

	inHandleColumn(x: number) {
		const root = this.edytor.node;
		return !!root && marginAt(x, gutterOf(root, this.ctx.handle()))?.zone === 'handles';
	}

	margin(drag: Drag, { clientX: x, clientY: y }: Input) {
		const root = this.edytor.node;
		if (!root) return;
		const box = boxOf(root);
		if (y < box.top || y > box.bottom) return;
		const g = gutterOf(root, this.ctx.handle());
		const zone = marginAt(x, g);
		if (!zone) return;
		const right = zone.side === 'right';
		const band = zone.zone === 'beside' && hasLayouts(this.edytor);
		const edge = right ? g.end - 1 : g.start + 1;
		const hit = (root.ownerDocument.elementsFromPoint?.(edge, y) ?? []).find((el) => {
			const b = el.closest<HTMLElement>(BLOCK_SEL);
			return b && root.contains(b) && this.ctx.targetOf(b);
		});
		const node = hit?.closest<HTMLElement>(BLOCK_SEL);
		const target = node && this.ctx.targetOf(node);
		const ind = this.ctx.indicator;
		const held = !band && ind.target === root.ownerDocument.body ? ind.placement : null;
		const stay = held && !isBeside(held.position) ? held : undefined;
		if (!node || !target) return stay;
		const { facade } = this.edytor;
		let row = this.rowAt(drag, target, node, { clientX: edge, clientY: y });
		if (facade.isLayout(row.id)) {
			const items = row.children.filter((i) => i.node && this.ctx.targetOf(i.node));
			const r = (right ? items.at(-1) : items[0])?.node && boxOf((right ? items.at(-1) : items[0])!.node!);
			if (!r || !r.width) return;
			row = this.rowAt(drag, target, node, { clientX: right ? r.right - 1 : r.left + 1, clientY: y });
		}
		if (facade.isLayout(row.id) || !row.node) return stay;
		if (band) {
			const aside = this.beside(
				drag,
				row,
				{ clientX: right ? Infinity : -Infinity, clientY: y },
				zone.side
			);
			if (aside !== undefined) return aside ?? undefined;
		}
		const rect = ownRow(row.node);
		const halves = (r: Block, inp: Input, rc: DOMRect, plain = false) => {
			const z = this.zones(drag, r, inp);
			const f = (h: DropPlacement[]) => (plain ? h.filter((p) => p.position !== 'inside') : h);
			return inp.clientY < rc.top + rc.height / 2 ? [f(z.before), f(z.after)] : [f(z.after), f(z.before)];
		};
		if (right)
			return pickOf(drag, halves(row, { clientX: Math.min(x, rect.right - 1), clientY: y }, rect)) ?? undefined;
		let h = halves(row, { clientX: x, clientY: y }, rect, true);
		for (
			let at = row.parent;
			!h[0]!.some(drag.fits) && at?.node && !at.isRoot && at.isContainer;
			at = at.parent
		)
			h = halves(at, { clientX: x, clientY: y }, boxOf(at.node), true);
		return pickOf(drag, h) ?? undefined;
	}

	rowAt(drag: Drag, target: Block, node: HTMLElement, { clientX, clientY }: Input) {
		const lift = (r: Block) => {
			const p = carrierOf(drag, r)?.parent;
			if (!p?.node || p.isRoot || !this.ctx.targetOf(p.node)) return r;
			const s = shownOf(p, this.ctx.targetOf);
			return s.length && s.every((c) => drag.group.includes(c)) ? p : r;
		};
		if (clientY < getOwnRowBottom(node)) return lift(target);
		const { facade } = this.edytor;
		let row = target;
		let aside: HTMLElement | null = null;
		for (const inner of node.querySelectorAll<HTMLElement>(BLOCK_SEL)) {
			if (aside?.contains(inner)) continue;
			const block = this.ctx.targetOf(inner);
			if (!block || inner.closest(HIDDEN)) continue;
			const r = boxOf(inner);
			if (facade.isLayoutItem(block.id) && (clientX < r.left || clientX > r.right)) {
				aside = inner;
				continue;
			}
			if (r.top > clientY) break;
			if (r.height > 0) row = block;
		}
		return lift(row);
	}

	besideOf(block: Block) {
		return this.edytor.idToBlock.get(this.edytor.facade.besideAt(block.id)) ?? block;
	}

	layoutOf(outer: Block) {
		const f = this.edytor.facade;
		const item = f.isLayoutItem(outer.id)
			? outer
			: outer.parent && !outer.parent.isRoot && f.isLayoutItem(outer.parent.id)
				? outer.parent
				: null;
		return item ? { item, layout: item.parent ?? null } : null;
	}

	overOtherColumn(block: Block, x: number) {
		const f = this.edytor.facade;
		for (let at: Block | undefined = block; at && !at.isRoot; at = at.parent) {
			if (!f.isLayoutItem(at.id)) continue;
			if (
				at.parent?.children.some((o) => {
					const r = o !== at ? o.node && boxOf(o.node) : undefined;
					return r && r.width > 0 && x >= r.left && x <= r.right;
				})
			)
				return true;
		}
		return false;
	}

	beside(
		drag: Drag,
		row: Block,
		{ clientX: x, clientY: y }: Input,
		band?: 'left' | 'right'
	): DropPlacement | null | undefined {
		if (!row.node || !hasLayouts(this.edytor) || carrierOf(drag, row)) return;
		const f = this.edytor.facade;
		let placement: DropPlacement | undefined;
		if (f.isLayout(row.id)) {
			const r = boxOf(row.node);
			if (y < r.top || y > r.bottom || stacks(r.width)) return;
			const items = row.children.filter((i) => i.node && this.ctx.targetOf(i.node));
			for (let i = 0; i < items.length - 1; i++) {
				const own = boxOf(items[i]!.node!);
				const next = boxOf(items[i + 1]!.node!);
				if (x >= own.right && x <= next.left)
					placement = { target: items[i]!, node: items[i]!.node!, position: 'right' };
			}
		} else {
			const r = ownRow(row.node);
			if (y < r.top || y > r.bottom) return;
			const outer = this.besideOf(row);
			const w = (this.layoutOf(outer)?.layout ?? outer).node;
			const width = w && boxOf(w).width;
			if (width === undefined || stacks(width)) return;
			let at = row;
			while (at.parent && !at.parent.isRoot && at.parent.isContainer && !f.isLayoutItem(at.parent.id))
				at = at.parent;
			const p = at.parent;
			const level = !p || p.isRoot || f.isLayoutItem(p.id);
			const root = this.edytor.node;
			const inside = root ? gutterOf(root, this.ctx.handle()).start : r.left;
			if (band === 'right' || (!band && x >= r.right - Math.max(32, r.width * 0.15)))
				placement = { target: row, node: row.node, position: 'right' };
			else if (level && (band === 'left' || (!band && x < r.left && x >= r.left - SLOP_X && x >= inside)))
				placement = { target: row, node: row.node, position: 'left' };
		}
		if (!placement) return;
		return drag.fits(placement) ? placement : null;
	}

	zones(drag: Drag, row: Block, { clientX, clientY }: Input) {
		if (carrierOf(drag, row)) return { before: [], after: [] };
		const group = drag.group;
		const at = (t: Block | undefined, position: BlockMovePosition): DropPlacement[] =>
			t?.node ? [{ target: t, node: t.node, position }] : [];
		const before = at(row, 'before');
		const shown = shownOf(row, this.ctx.targetOf);
		const first = shown.find((c) => !group.includes(c));
		if (first) return { before, after: at(first, 'before') };
		const next = (b: Block) => {
			let n = b.nextBlock;
			while (n && group.includes(n)) n = n.nextBlock;
			return n;
		};
		const levels = [row];
		for (let l = row; !next(l) && l.parent?.node && !l.parent.isRoot; ) levels.push((l = l.parent));
		const after = levels
			.sort((a, b) => Math.abs(colOf(a) - clientX) - Math.abs(colOf(b) - clientX))
			.flatMap((l) => at(l, 'after'));
		const inside = shown.length && group.every((m) => m.parent === row) ? [] : at(row, 'inside');
		if (overEmptyBody(row.node!, clientY))
			return { before: [...inside, ...before], after: [...inside, ...after] };
		const nests = clientX > colOf(row) + nestIndent(row.node!);
		return { before, after: nests ? [...inside, ...after] : [...after, ...inside] };
	}
}

const hasLayouts = (e: Edytor) => {
	for (const d of e.blocks.values()) if (d.layout) return true;
	return false;
};

const shownOf = (b: Block, targetOf: (n: HTMLElement) => Block | undefined) =>
	b.isContainer ? [] : b.children.filter((c) => c.node && targetOf(c.node) && !hidden(c));

const pickOf = (drag: Drag, halves: DropPlacement[][]): DropPlacement | null => {
	const p = halves.flat().find(drag.fits);
	return p ? { ...p, blocked: !halves[0]!.some(drag.fits) } : null;
};

const gutterOf = (root: HTMLElement, handle: HTMLElement | null) => {
	const s = root.ownerDocument.defaultView?.getComputedStyle(root);
	const r = boxOf(root);
	const px = (v: string | undefined) => parseFloat(v ?? '') || 0;
	const w = handle?.isConnected ? boxOf(handle).width : 0;
	return {
		start: r.left + root.clientLeft + px(s?.paddingLeft),
		end: r.right - px(s?.borderRightWidth) - px(s?.paddingRight),
		handles: w > 0 ? w : 50,
		reach: dropReach(s)
	};
};
