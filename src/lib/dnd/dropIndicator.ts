import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import {
	cssVar,
	getOwnRowBottom,
	isBeside,
	nestIndent,
	ownRow,
	ownTextRow,
	type DropPlacement
} from './geometry.js';

const BAR = 4;
const boxOf = (el: Element) => el.getBoundingClientRect();

type Box = { left: number; top: number; width: number; height?: number };

const place = (el: HTMLElement, box: Box, o: DOMRect) =>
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

type IndicatorContext = {
	group: () => readonly Block[];
	besideOf: (block: Block) => Block;
	layoutOf: (outer: Block) => { item: Block; layout: Block | null } | null;
};

export class DropIndicator {
	target: HTMLElement | null = null;
	placement: DropPlacement | null = null;
	#node: HTMLElement | null = null;
	#overlay: HTMLElement | null = null;
	#off: (() => void) | null = null;
	#backdrop: HTMLElement | null = null;

	constructor(
		private readonly edytor: Edytor,
		private readonly ctx: IndicatorContext
	) {}

	begin = (doc: Document) => {
		this.#backdrop?.remove();
		const b = (this.#backdrop = doc.createElement('div'));
		b.dataset.edytorDropBackdrop = 'true';
		b.setAttribute('aria-hidden', 'true');
		this.edytor.overlay.layer?.prepend(b);
	};

	end = () => {
		this.clear();
		this.#backdrop?.remove();
		this.#backdrop = null;
	};

	show = (node: HTMLElement, placement: DropPlacement) => {
		const s = this.placement;
		if (
			this.target === node &&
			s?.target === placement.target &&
			s.position === placement.position &&
			s.blocked === placement.blocked
		)
			return this.edytor.overlay.invalidate();
		this.clear();
		this.target = node;
		this.placement = placement;
		this.#node = placement.node;
		placement.node.dataset.edytorBlockDropPosition = placement.position;
		const ov = (this.#overlay = placement.node.ownerDocument.createElement('div'));
		ov.dataset.edytorDropIndicator = 'true';
		ov.dataset.position = placement.position;
		if (placement.blocked) ov.dataset.blocked = 'true';
		ov.setAttribute('aria-hidden', 'true');
		const n = this.ctx.group().length;
		if (n > 1) ov.dataset.count = String(n);
		setTheme(placement.node, '--edytor-drop-indicator-color', ov);
		const layer = this.edytor.overlay.layer;
		layer?.append(ov);
		const measure = (o: DOMRect) => {
			const bar = barOf(placement, this.ctx);
			const bd = this.#backdrop;
			const parent = bd ? nestParentOf(this.edytor, this.ctx.group(), placement) : null;
			const pNode = parent?.node;
			const rect = pNode?.isConnected ? ownRow(pNode) : null;
			return () => {
				if (bar) place(ov, bar, o);
				if (!bd) return;
				if (!parent || !rect || !pNode) return void delete bd.dataset.shown;
				bd.dataset.blockId = parent.id;
				setTheme(pNode, '--edytor-drop-backdrop-color', bd);
				place(bd, rect, o);
				bd.dataset.shown = 'true';
			};
		};
		if (layer) measure(boxOf(layer))();
		this.#off = this.edytor.overlay.add(measure);
	};

	clear = () => {
		if (this.#node) {
			delete this.#node.dataset.edytorBlockDropPosition;
			this.#node = null;
		}
		this.#off?.();
		this.#off = null;
		if (this.#backdrop) delete this.#backdrop.dataset.shown;
		this.#overlay?.remove();
		this.#overlay = null;
		this.target = this.placement = null;
	};
}

const nestParentOf = (edytor: Edytor, group: readonly Block[], { target, position }: DropPlacement) => {
	if (isBeside(position)) return null;
	const p =
		position === 'inside'
			? (edytor.idToBlock.get(edytor.facade.nestParent(group.map((b) => b.id), target.id)) ?? target)
			: target.parent;
	if (!p?.node || p.isRoot || p.isContainer) return null;
	return position !== 'inside' && group.every((b) => b.parent === p) ? null : p;
};

const barOf = (p: DropPlacement, ctx: IndicatorContext): Box | undefined => {
	if (isBeside(p.position)) {
		const outer = ctx.besideOf(p.target);
		if (!outer.node) return;
		const right = p.position === 'right';
		const at = ctx.layoutOf(outer);
		let edge: number;
		let box: DOMRect;
		if (at?.layout?.node && at.item.node) {
			box = boxOf(at.layout.node);
			const own = boxOf(at.item.node);
			const near = (right ? at.item.nextBlock : at.item.previousBlock)?.node;
			const next = near && boxOf(near);
			edge =
				next && next.width > 0
					? right
						? (own.right + next.left) / 2
						: (next.right + own.left) / 2
					: right
						? box.right
						: box.left;
		} else {
			box = boxOf(outer.node);
			edge = right ? box.right : box.left;
		}
		return { left: edge - BAR / 2, top: box.top, width: BAR, height: box.height };
	}
	const rect = boxOf(p.node);
	const at = (left: number, width: number, c: number) => ({ left, width, top: c - BAR / 2 });
	if (p.position === 'inside') {
		const row = ownTextRow(p.node);
		const t = p.target;
		const lastNode = t.children.at(-1)?.node;
		const last = lastNode && boxOf(lastNode);
		const shown = last && last.height > 0 ? last : null;
		const next = t.parent?.children[t.index + 1]?.node;
		const nextR = next && boxOf(next);
		const end = shown ? shown.bottom : getOwnRowBottom(p.node);
		const land = nextR && nextR.top >= end ? (end + nextR.top) / 2 : end + 4;
		const left = shown && lastNode ? ownTextRow(lastNode).left : row.left + nestIndent(p.node);
		return at(left, Math.max(16, rect.right - left), land);
	}
	const sibs = p.target.parent?.children;
	const idx = p.target.index + (p.position === 'after' ? 1 : 0);
	const prev = sibs?.[idx - 1]?.node && boxOf(sibs[idx - 1]!.node!);
	const next = sibs?.[idx]?.node && boxOf(sibs[idx]!.node!);
	if (prev && next && prev.bottom <= next.top) {
		const left = Math.min(prev.left, next.left);
		return at(left, Math.max(prev.right, next.right) - left, (prev.bottom + next.top) / 2);
	}
	return at(rect.left, rect.width, p.position === 'before' ? rect.top : rect.bottom);
};
