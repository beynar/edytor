import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { pin } from '$lib/surface/overlay.js';
import { BandDrag, bandKey } from '../bands.svelte.js';
import { bandOf, gapBefore } from './gaps.js';
import { stacks } from '$lib/dnd/stacking.js';
import { columnsEnglish, labelsOf } from '$lib/labels.js';
import { weightOf } from '$lib/export/forms.js';

export const GUIDE = 2;
export { weightOf };

export type Strip = {
	layout: string;
	left: string;
	right: string;
	value: number;
	x: number;
	top: number;
	width: number;
	height: number;
};

type Drag = {
	left: Block;
	right: Block;
	from: number;
	at: number;
	width: number;
	span: number;
	sum: number;
	min: number;
	start: number;
	gap: number;
	top: number;
	height: number;
};

const widthAt = ({ width, sum, min, from, at }: Drag) =>
	Math.min(Math.max(sum - min, width), Math.max(Math.min(min, width), width + at - from));

const weightsOf = (d: Drag): Record<string, number> | null => {
	const w = widthAt(d);
	if (Math.abs(w - d.width) < 0.5 || d.sum <= 0) return null;
	const pair = weightOf(d.left.data) + weightOf(d.right.data);
	const lw = (pair * w) / d.sum;
	return { [d.left.id]: lw, [d.right.id]: pair - lw };
};

const releaseOf = (edytor: Edytor, d: Drag) => {
	const ws = weightsOf(d);
	if (!ws || !d.left.isInTree || !d.right.isInTree) return;
	edytor.transact(() => {
		for (const c of [d.left, d.right]) edytor.patchData(c.id, [{ path: ['width'], value: ws[c.id]! }]);
	});
};

const pairOf = (edytor: Edytor, minWidth: number, strip: Strip, from: number): Drag | null => {
	const left = edytor.idToBlock.get(strip.left);
	const right = edytor.idToBlock.get(strip.right);
	const [a, b, box] = [left, right, left?.parent].map((x) => x?.node?.getBoundingClientRect());
	if (!left || !right || !a || !b || !box) return null;
	return {
		left,
		right,
		from,
		at: from,
		width: a.width,
		span: box.width,
		sum: a.width + b.width,
		min: minWidth * box.width,
		start: a.left,
		gap: b.left - a.right,
		top: box.top,
		height: box.height
	};
};

const layoutOf = (c: ColumnResize, e: Edytor): string | null => {
	const l = c.band.drag?.left.parent?.id ?? c.hovered ?? c.focused;
	if (l) return l;
	const start = e.selection.projection.start?.block;
	for (let at = start && e.idToBlock.get(start); at && !at.isRoot; at = at.parent)
		if (at.id && e.facade.isLayout(at.id)) return at.id;
	return null;
};

export class ColumnResize {
	hovered = $state<string | null>(null);
	focused = $state<string | null>(null);
	dragging = $state(false);
	strips = $state.raw<Strip[]>([]);
	band: BandDrag<Drag>;
	guide = $state<{ x: number; top: number; height: number } | null>(null);
	preview = $state.raw<Readonly<Record<string, number>> | null>(null);

	constructor(
		private edytor: Edytor,
		private minWidth: number
	) {
		this.band = new BandDrag(edytor);
	}

	get labels() {
		return labelsOf(this.edytor, 'columns', columnsEnglish);
	}
	get readonly() {
		return this.edytor.readonly;
	}
	get shown() {
		return this.band.drag !== null || (!this.edytor.readonly && !this.dragging && !!layoutOf(this, this.edytor));
	}

	weight = (id: string | undefined, data: Record<string, unknown> | undefined) =>
		(id === undefined ? undefined : this.preview?.[id]) ?? weightOf(data);

	hover = (target: EventTarget | null) => {
		const { facade } = this.edytor;
		let layout: string | null = null;
		for (
			let n = (target as Element | null)?.closest?.<HTMLElement>('[data-edytor-block="true"]');
			n && !layout;
			n = n.parentElement?.closest<HTMLElement>('[data-edytor-block="true"]')
		) {
			const id = n.dataset.edytorId;
			if (id && facade.isLayout(id)) layout = id;
		}
		if (layout === this.hovered) return;
		this.hovered = layout;
		this.edytor.overlay.invalidate();
	};

	leave = (to: EventTarget | null) => {
		const n = to instanceof Node ? to : null;
		if (this.band.drag || (n && (this.edytor.overlay.layer?.contains(n) || this.edytor.node?.contains(n))))
			return;
		this.hovered = null;
	};

	measure = (host: HTMLElement, o: DOMRect) => {
		let strips: Strip[] = [];
		if (this.shown) {
			const id = layoutOf(this, this.edytor);
			const layout = id ? this.edytor.idToBlock.get(id) : undefined;
			const box = layout?.node?.isConnected ? layout.node.getBoundingClientRect() : undefined;
			if (layout && box && !stacks(box.width)) {
				const shown = layout.children.filter((i) => (i.node?.getBoundingClientRect().width ?? 0) > 0);
				strips = shown.slice(1).flatMap((item, idx) => {
					const g = gapBefore(item);
					if (!g) return [];
					const band = bandOf(g);
					const before = shown[idx]!;
					const l = this.weight(before.id, before.data);
					const r = this.weight(item.id, item.data);
					return [
						{
							layout: layout.id,
							left: before.id,
							right: item.id,
							value: Math.round((100 * l) / (l + r)),
							x: band.left - o.left,
							top: box.top - o.top,
							width: band.width,
							height: box.height
						}
					];
				});
			}
		}
		const d = this.band.drag;
		const mid = d && bandOf({ left: 0, right: d.gap });
		const guide = d && {
			x: d.start + widthAt(d) + mid!.left + mid!.width / 2 - GUIDE / 2 - o.left,
			top: d.top - o.top,
			height: d.height
		};
		return () => {
			pin(host);
			if (JSON.stringify(strips) !== JSON.stringify(this.strips)) this.strips = strips;
			this.guide = guide;
		};
	};

	start = (event: PointerEvent | MouseEvent, strip: Strip) => {
		const p = this.band.drag ? null : pairOf(this.edytor, this.minWidth, strip, event.clientX);
		if (!p) return;
		this.band.start(
			event,
			p,
			(d) => {
				this.guide = null;
				if (d) releaseOf(this.edytor, d);
				this.preview = null;
			},
			() => (this.preview = weightsOf(this.band.drag!))
		);
	};

	key = (event: KeyboardEvent, strip: Strip) => {
		const step = bandKey(this.edytor, this.band, event, {
			ArrowLeft: -1,
			ArrowRight: 1,
			Home: -Infinity,
			End: Infinity
		});
		const p = step && pairOf(this.edytor, this.minWidth, strip, 0);
		if (!p) return;
		p.at = Number.isFinite(step) ? step! * (event.shiftKey ? 0.1 : 0.01) * p.span : step!;
		releaseOf(this.edytor, p);
		this.edytor.overlay.invalidate();
	};

	focus = (strip: Strip, focused: boolean) => {
		this.focused = focused ? strip.layout : null;
		this.edytor.overlay.invalidate();
	};
}
