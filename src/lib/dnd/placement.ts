import type { Block } from '$lib/block/block.svelte.js';
import type { BlockMovePosition } from '$lib/session/moves.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { HIDDEN, hidden } from '$lib/selection/visibility.js';
import { BLOCK_SEL, rect, styleOf } from '$lib/utils/dom.js';
import { mkEl } from './pragmatic.js';
import {
	cssVar,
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
const BAR = 4;
const colOf = (b: Block) => ownTextRow(b.node!).left;
const carrierOf = (d: Drag, r: Block) => d.group.find((m) => m === r || r.isChildOf(m));

export const isDropTarget = (edytor: Edytor, block: Block) =>
	block.movable && !edytor.facade.isTableRow(block.id);

type Box = { left: number; top: number; width: number; height?: number };

const placeEl = (el: HTMLElement, box: Box, o: DOMRect) =>
	Object.assign(el.style, {
		left: `${box.left - o.left}px`,
		top: `${box.top - o.top}px`,
		width: `${box.width}px`,
		...(box.height === undefined ? {} : { height: `${box.height}px` })
	});

const setTheme = (from: HTMLElement, name: string, to: HTMLElement) => {
	const v = cssVar(from, name);
	if (v) to.style.setProperty(name, v);
	else to.style.removeProperty(name);
};

export const createDropSession = (
	edytor: Edytor,
	ctx: {
		targetOf: (node: HTMLElement) => Block | undefined;
		handle: () => HTMLElement | null;
		group: () => readonly Block[];
	}
) => {
	const { targetOf, handle, group } = ctx;
	let indTarget: HTMLElement | null = null;
	let indPlacement: DropPlacement | null = null;
	let indNode: HTMLElement | null = null;
	let indOverlay: HTMLElement | null = null;
	let indOff: (() => void) | null = null;
	let indBackdrop: HTMLElement | null = null;

	const besideOf = (b: Block) => edytor.idToBlock.get(edytor.facade.besideAt(b.id)) ?? b;

	const layoutOf = (outer: Block) => {
		const f = edytor.facade;
		const item = f.isLayoutItem(outer.id)
			? outer
			: outer.parent && !outer.parent.isRoot && f.isLayoutItem(outer.parent.id)
				? outer.parent
				: null;
		return item ? { item, layout: item.parent ?? null } : null;
	};

	const barOf = (p: DropPlacement): Box | undefined => {
		if (isBeside(p.position)) {
			const outer = besideOf(p.target);
			if (!outer.node) return;
			const right = p.position === 'right';
			const at = layoutOf(outer);
			let edge: number;
			let box: DOMRect;
			if (at?.layout?.node && at.item.node) {
				box = rect(at.layout.node);
				const own = rect(at.item.node);
				const near = (right ? at.item.nextBlock : at.item.previousBlock)?.node;
				const next = near && rect(near);
				edge =
					next && next.width > 0
						? right
							? (own.right + next.left) / 2
							: (next.right + own.left) / 2
						: right
							? box.right
							: box.left;
			} else {
				box = rect(outer.node);
				edge = right ? box.right : box.left;
			}
			return { left: edge - BAR / 2, top: box.top, width: BAR, height: box.height };
		}
		const r = rect(p.node);
		const at = (left: number, width: number, c: number) => ({ left, width, top: c - BAR / 2 });
		if (p.position === 'inside') {
			const row = ownTextRow(p.node);
			const t = p.target;
			const lastNode = t.children.at(-1)?.node;
			const last = lastNode && rect(lastNode);
			const shown = last && last.height > 0 ? last : null;
			const next = t.parent?.children[t.index + 1]?.node;
			const nextR = next && rect(next);
			const end = shown ? shown.bottom : getOwnRowBottom(p.node);
			const land = nextR && nextR.top >= end ? (end + nextR.top) / 2 : end + 4;
			const left = shown && lastNode ? ownTextRow(lastNode).left : row.left + nestIndent(p.node);
			return at(left, Math.max(16, r.right - left), land);
		}
		const sibs = p.target.parent?.children;
		const idx = p.target.index + (p.position === 'after' ? 1 : 0);
		const prev = sibs?.[idx - 1]?.node && rect(sibs[idx - 1]!.node!);
		const next = sibs?.[idx]?.node && rect(sibs[idx]!.node!);
		if (prev && next && prev.bottom <= next.top) {
			const left = Math.min(prev.left, next.left);
			return at(left, Math.max(prev.right, next.right) - left, (prev.bottom + next.top) / 2);
		}
		return at(r.left, r.width, p.position === 'before' ? r.top : r.bottom);
	};

	const clear = () => {
		if (indNode) {
			delete indNode.dataset.edytorBlockDropPosition;
			indNode = null;
		}
		indOff?.();
		indOff = null;
		if (indBackdrop) delete indBackdrop.dataset.shown;
		indOverlay?.remove();
		indOverlay = null;
		indTarget = indPlacement = null;
	};

	const begin = (doc: Document) => {
		indBackdrop?.remove();
		indBackdrop = mkEl(doc, 'div', undefined, {
			'data-edytor-drop-backdrop': 'true',
			'aria-hidden': 'true'
		});
		edytor.overlay.layer?.prepend(indBackdrop);
	};

	const end = () => {
		clear();
		indBackdrop?.remove();
		indBackdrop = null;
	};

	const show = (node: HTMLElement, p: DropPlacement) => {
		if (
			indTarget === node &&
			indPlacement?.target === p.target &&
			indPlacement.position === p.position &&
			indPlacement.blocked === p.blocked
		)
			return edytor.overlay.invalidate();
		clear();
		indTarget = node;
		indPlacement = p;
		indNode = p.node;
		p.node.dataset.edytorBlockDropPosition = p.position;
		const g = group();
		const ov = (indOverlay = mkEl(p.node.ownerDocument, 'div', undefined, {
			'data-edytor-drop-indicator': 'true',
			'data-position': p.position,
			'aria-hidden': 'true',
			...(p.blocked ? { 'data-blocked': 'true' } : {}),
			...(g.length > 1 ? { 'data-count': String(g.length) } : {})
		}));
		setTheme(p.node, '--edytor-drop-indicator-color', ov);
		const layer = edytor.overlay.layer;
		layer?.append(ov);
		const measure = (o: DOMRect) => {
			const bar = barOf(p);
			const bd = indBackdrop;
			const parent = bd ? nestParentOf(edytor, group(), p) : null;
			const pNode = parent?.node;
			const pr = pNode?.isConnected ? ownRow(pNode) : null;
			return () => {
				if (bar) placeEl(ov, bar, o);
				if (!bd) return;
				if (!parent || !pr || !pNode) return void delete bd.dataset.shown;
				bd.dataset.blockId = parent.id;
				setTheme(pNode, '--edytor-drop-backdrop-color', bd);
				placeEl(bd, pr, o);
				bd.dataset.shown = 'true';
			};
		};
		if (layer) measure(rect(layer))();
		indOff = edytor.overlay.add(measure);
	};

	const rowAt = (drag: Drag, target: Block, node: HTMLElement, { clientX, clientY }: Input) => {
		const lift = (r: Block) => {
			const p = carrierOf(drag, r)?.parent;
			if (!p?.node || p.isRoot || !targetOf(p.node)) return r;
			const s = shownOf(p, targetOf);
			return s.length && s.every((c) => drag.group.includes(c)) ? p : r;
		};
		if (clientY < getOwnRowBottom(node)) return lift(target);
		const { facade } = edytor;
		let row = target;
		let aside: HTMLElement | null = null;
		for (const inner of node.querySelectorAll<HTMLElement>(BLOCK_SEL)) {
			if (aside?.contains(inner)) continue;
			const block = targetOf(inner);
			if (!block || inner.closest(HIDDEN)) continue;
			const r = rect(inner);
			if (facade.isLayoutItem(block.id) && (clientX < r.left || clientX > r.right)) {
				aside = inner;
				continue;
			}
			if (r.top > clientY) break;
			if (r.height > 0) row = block;
		}
		return lift(row);
	};

	const beside = (
		drag: Drag,
		row: Block,
		{ clientX: x, clientY: y }: Input,
		band?: 'left' | 'right'
	): DropPlacement | null | undefined => {
		if (!row.node || !hasLayouts(edytor) || carrierOf(drag, row)) return;
		const f = edytor.facade;
		let p: DropPlacement | undefined;
		if (f.isLayout(row.id)) {
			const r = rect(row.node);
			if (y < r.top || y > r.bottom || stacks(r.width)) return;
			const items = row.children.filter((i) => i.node && targetOf(i.node));
			for (let i = 0; i < items.length - 1; i++) {
				const own = rect(items[i]!.node!);
				const next = rect(items[i + 1]!.node!);
				if (x >= own.right && x <= next.left)
					p = { target: items[i]!, node: items[i]!.node!, position: 'right' };
			}
		} else {
			const r = ownRow(row.node);
			if (y < r.top || y > r.bottom) return;
			const outer = besideOf(row);
			const w = (layoutOf(outer)?.layout ?? outer).node;
			const width = w && rect(w).width;
			if (width === undefined || stacks(width)) return;
			let cur = row;
			while (
				cur.parent &&
				!cur.parent.isRoot &&
				cur.parent.isContainer &&
				!f.isLayoutItem(cur.parent.id)
			)
				cur = cur.parent;
			const par = cur.parent;
			const level = !par || par.isRoot || f.isLayoutItem(par.id);
			const root = edytor.node;
			const inside = root ? gutterOf(root, handle()).start : r.left;
			if (band === 'right' || (!band && x >= r.right - Math.max(32, r.width * 0.15)))
				p = { target: row, node: row.node, position: 'right' };
			else if (
				level &&
				(band === 'left' || (!band && x < r.left && x >= r.left - SLOP_X && x >= inside))
			)
				p = { target: row, node: row.node, position: 'left' };
		}
		if (!p) return;
		return drag.fits(p) ? p : null;
	};

	const zones = (drag: Drag, row: Block, { clientX, clientY }: Input) => {
		if (carrierOf(drag, row)) return { before: [], after: [] };
		const grp = drag.group;
		const at = (t: Block | undefined, position: BlockMovePosition): DropPlacement[] =>
			t?.node ? [{ target: t, node: t.node, position }] : [];
		const before = at(row, 'before');
		const shown = shownOf(row, targetOf);
		const first = shown.find((c) => !grp.includes(c));
		if (first) return { before, after: at(first, 'before') };
		const next = (b: Block) => {
			let n = b.nextBlock;
			while (n && grp.includes(n)) n = n.nextBlock;
			return n;
		};
		const levels = [row];
		for (let l = row; !next(l) && l.parent?.node && !l.parent.isRoot; ) levels.push((l = l.parent));
		const after = levels
			.sort((a, b) => Math.abs(colOf(a) - clientX) - Math.abs(colOf(b) - clientX))
			.flatMap((l) => at(l, 'after'));
		const inside = shown.length && grp.every((m) => m.parent === row) ? [] : at(row, 'inside');
		if (overEmptyBody(row.node!, clientY))
			return { before: [...inside, ...before], after: [...inside, ...after] };
		const nests = clientX > colOf(row) + nestIndent(row.node!);
		return { before, after: nests ? [...inside, ...after] : [...after, ...inside] };
	};

	const at = (
		drag: Drag,
		row: Block,
		input: Input,
		before: boolean
	): DropPlacement | null | false => {
		const aside = beside(drag, row, input);
		if (aside !== undefined) return aside ?? false;
		const z = zones(drag, row, input);
		return pickOf(drag, before ? [z.before, z.after] : [z.after, z.before]);
	};

	const inHandleColumn = (x: number) => {
		const root = edytor.node;
		return !!root && marginAt(x, gutterOf(root, handle()))?.zone === 'handles';
	};

	const hitAt = (input: Input): HTMLElement | null => {
		const root = edytor.node;
		if (!root || inHandleColumn(input.clientX)) return null;
		for (const hit of root.ownerDocument.elementsFromPoint?.(input.clientX, input.clientY) ?? [])
			for (
				let cur = hit.closest<HTMLElement>(BLOCK_SEL);
				cur && root.contains(cur);
				cur = cur.parentElement?.closest<HTMLElement>(BLOCK_SEL) ?? null
			)
				if (targetOf(cur)) return cur;
		return null;
	};

	const over = (drag: Drag, node: HTMLElement, input: Input): DropPlacement | null | false => {
		const target = targetOf(node);
		if (!target) return null;
		const row = rowAt(drag, target, node, input);
		if (!row.node) return null;
		const r = ownRow(row.node);
		return at(drag, row, input, input.clientY < r.top + r.height / 2);
	};

	const margin = (drag: Drag, { clientX: x, clientY: y }: Input) => {
		const root = edytor.node;
		if (!root) return;
		const box = rect(root);
		if (y < box.top || y > box.bottom) return;
		const g = gutterOf(root, handle());
		const zone = marginAt(x, g);
		if (!zone) return;
		const right = zone.side === 'right';
		const band = zone.zone === 'beside' && hasLayouts(edytor);
		const edge = right ? g.end - 1 : g.start + 1;
		const hit = (root.ownerDocument.elementsFromPoint?.(edge, y) ?? []).find((el) => {
			const b = el.closest<HTMLElement>(BLOCK_SEL);
			return b && root.contains(b) && targetOf(b);
		});
		const node = hit?.closest<HTMLElement>(BLOCK_SEL);
		const target = node && targetOf(node);
		const held = !band && indTarget === root.ownerDocument.body ? indPlacement : null;
		const stay = held && !isBeside(held.position) ? held : undefined;
		if (!node || !target) return stay;
		const { facade } = edytor;
		let row = rowAt(drag, target, node, { clientX: edge, clientY: y });
		if (facade.isLayout(row.id)) {
			const items = row.children.filter((i) => i.node && targetOf(i.node));
			const pick = right ? items.at(-1) : items[0];
			const r = pick?.node && rect(pick.node);
			if (!r || !r.width) return;
			row = rowAt(drag, target, node, { clientX: right ? r.right - 1 : r.left + 1, clientY: y });
		}
		if (facade.isLayout(row.id) || !row.node) return stay;
		if (band) {
			const aside = beside(
				drag,
				row,
				{ clientX: right ? Infinity : -Infinity, clientY: y },
				zone.side
			);
			if (aside !== undefined) return aside ?? undefined;
		}
		const r = ownRow(row.node);
		const halves = (b: Block, inp: Input, rc: DOMRect, plain = false) => {
			const z = zones(drag, b, inp);
			const f = (h: DropPlacement[]) => (plain ? h.filter((p) => p.position !== 'inside') : h);
			return inp.clientY < rc.top + rc.height / 2
				? [f(z.before), f(z.after)]
				: [f(z.after), f(z.before)];
		};
		if (right)
			return (
				pickOf(drag, halves(row, { clientX: Math.min(x, r.right - 1), clientY: y }, r)) ?? undefined
			);
		let h = halves(row, { clientX: x, clientY: y }, r, true);
		for (
			let cur = row.parent;
			!h[0]!.some(drag.fits) && cur?.node && !cur.isRoot && cur.isContainer;
			cur = cur.parent
		)
			h = halves(cur, { clientX: x, clientY: y }, rect(cur.node), true);
		return pickOf(drag, h) ?? undefined;
	};

	const overOtherColumn = (block: Block, x: number) => {
		const f = edytor.facade;
		for (let cur: Block | undefined = block; cur && !cur.isRoot; cur = cur.parent) {
			if (!f.isLayoutItem(cur.id)) continue;
			if (
				cur.parent?.children.some((o) => {
					const r = o !== cur && o.node ? rect(o.node) : undefined;
					return r && r.width > 0 && x >= r.left && x <= r.right;
				})
			)
				return true;
		}
		return false;
	};

	const canDropOn = (drag: Drag, target: Block, node: HTMLElement, input: Input) => {
		if (inHandleColumn(input.clientX)) return false;
		const row = rowAt(drag, target, node, input);
		const z = zones(drag, row, input);
		return [...z.before, ...z.after].some(drag.fits) || Boolean(beside(drag, row, input));
	};

	return {
		get target() {
			return indTarget;
		},
		get placement() {
			return indPlacement;
		},
		begin,
		end,
		show,
		clear,
		at,
		hitAt,
		over,
		canDropOn,
		margin,
		rowAt,
		overOtherColumn
	};
};

export type DropSession = ReturnType<typeof createDropSession>;

const nestParentOf = (
	edytor: Edytor,
	group: readonly Block[],
	{ target, position }: DropPlacement
) => {
	if (isBeside(position)) return null;
	const p =
		position === 'inside'
			? (edytor.idToBlock.get(
					edytor.facade.nestParent(
						group.map((b) => b.id),
						target.id
					)
				) ?? target)
			: target.parent;
	if (!p?.node || p.isRoot || p.isContainer) return null;
	return position !== 'inside' && group.every((b) => b.parent === p) ? null : p;
};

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
	const s = styleOf(root);
	const r = rect(root);
	const px = (v: string | undefined) => parseFloat(v ?? '') || 0;
	const w = handle?.isConnected ? rect(handle).width : 0;
	return {
		start: r.left + root.clientLeft + px(s?.paddingLeft),
		end: r.right - px(s?.borderRightWidth) - px(s?.paddingRight),
		handles: w > 0 ? w : 50,
		reach: dropReach(s)
	};
};
