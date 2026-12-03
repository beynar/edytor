import type { Block } from '$lib/block/block.svelte.js';
import type { Edytor } from '$lib/edytor.svelte.js';
import { pin } from '$lib/surface/overlay.js';
import { BLOCK_SEL, rect } from '$lib/utils/dom.js';
import { jsonEquals } from '$lib/utils/json.js';
import { createBandDrag, bandKey } from '../bands.svelte.js';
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

export const createColumnResize = (edytor: Edytor, minWidth: number) => {
	let hovered = $state<string | null>(null);
	let focused = $state<string | null>(null);
	let dragging = $state(false);
	let strips = $state.raw<Strip[]>([]);
	let guide = $state<{ x: number; top: number; height: number } | null>(null);
	let preview = $state.raw<Readonly<Record<string, number>> | null>(null);
	const band = createBandDrag<Drag>(edytor);

	const layoutOf = (): string | null => {
		const l = band.drag?.left.parent?.id ?? hovered ?? focused;
		if (l) return l;
		const start = edytor.selection.projection.start?.block;
		for (let at = start && edytor.idToBlock.get(start); at && !at.isRoot; at = at.parent)
			if (at.id && edytor.facade.isLayout(at.id)) return at.id;
		return null;
	};

	const shown = () => band.drag !== null || (!edytor.readonly && !dragging && !!layoutOf());
	const weight = (id: string | undefined, data: Record<string, unknown> | undefined) =>
		(id === undefined ? undefined : preview?.[id]) ?? weightOf(data);

	const releaseOf = (d: Drag) => {
		const ws = weightsOf(d);
		if (!ws || !d.left.isInTree || !d.right.isInTree) return;
		edytor.transact(() => {
			for (const c of [d.left, d.right])
				edytor.patchData(c.id, [{ path: ['width'], value: ws[c.id]! }]);
		});
	};

	const pairOf = (strip: Strip, from: number): Drag | null => {
		const left = edytor.idToBlock.get(strip.left);
		const right = edytor.idToBlock.get(strip.right);
		const [a, b, box] = [left, right, left?.parent].map((x) => x?.node && rect(x.node));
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

	return {
		band,
		weight,
		get hovered() {
			return hovered;
		},
		set hovered(v) {
			hovered = v;
		},
		get focused() {
			return focused;
		},
		set focused(v) {
			focused = v;
		},
		get dragging() {
			return dragging;
		},
		set dragging(v) {
			dragging = v;
		},
		get strips() {
			return strips;
		},
		get guide() {
			return guide;
		},
		get labels() {
			return labelsOf(edytor, 'columns', columnsEnglish);
		},
		get readonly() {
			return edytor.readonly;
		},
		get shown() {
			return shown();
		},
		hover: (target: EventTarget | null) => {
			const { facade } = edytor;
			let layout: string | null = null;
			for (
				let n = (target as Element | null)?.closest?.<HTMLElement>(BLOCK_SEL);
				n && !layout;
				n = n.parentElement?.closest<HTMLElement>(BLOCK_SEL)
			) {
				const id = n.dataset.edytorId;
				if (id && facade.isLayout(id)) layout = id;
			}
			if (layout === hovered) return;
			hovered = layout;
			edytor.overlay.invalidate();
		},
		leave: () => {
			if (!band.drag) hovered = null;
		},
		measure: (host: HTMLElement, o: DOMRect) => {
			let next: Strip[] = [];
			if (shown()) {
				const id = layoutOf();
				const layout = id ? edytor.idToBlock.get(id) : undefined;
				const box = layout?.node?.isConnected ? rect(layout.node) : undefined;
				if (layout && box && !stacks(box.width)) {
					const cols = layout.children.filter((i) => (i.node ? rect(i.node).width : 0) > 0);
					next = cols.slice(1).flatMap((item, idx) => {
						const g = gapBefore(item);
						if (!g) return [];
						const b = bandOf(g);
						const before = cols[idx]!;
						const l = weight(before.id, before.data);
						const r = weight(item.id, item.data);
						return [
							{
								layout: layout.id,
								left: before.id,
								right: item.id,
								value: Math.round((100 * l) / (l + r)),
								x: b.left - o.left,
								top: box.top - o.top,
								width: b.width,
								height: box.height
							}
						];
					});
				}
			}
			const d = band.drag;
			const mid = d && bandOf({ left: 0, right: d.gap });
			const nextGuide = d && {
				x: d.start + widthAt(d) + mid!.left + mid!.width / 2 - GUIDE / 2 - o.left,
				top: d.top - o.top,
				height: d.height
			};
			return () => {
				pin(host);
				if (!jsonEquals(next, strips)) strips = next;
				guide = nextGuide;
			};
		},
		start: (event: PointerEvent | MouseEvent, strip: Strip) => {
			const p = band.drag ? null : pairOf(strip, event.clientX);
			if (!p) return;
			band.start(
				event,
				p,
				(d) => {
					guide = null;
					if (d) releaseOf(d);
					preview = null;
				},
				() => (preview = weightsOf(band.drag!))
			);
		},
		key: (event: KeyboardEvent, strip: Strip) => {
			const step = bandKey(edytor, band, event, {
				ArrowLeft: -1,
				ArrowRight: 1,
				Home: -Infinity,
				End: Infinity
			});
			const p = step && pairOf(strip, 0);
			if (!p) return;
			p.at = Number.isFinite(step) ? step! * (event.shiftKey ? 0.1 : 0.01) * p.span : step!;
			releaseOf(p);
			edytor.overlay.invalidate();
		},
		focus: (strip: Strip, on: boolean) => {
			focused = on ? strip.layout : null;
			edytor.overlay.invalidate();
		}
	};
};

export type ColumnResize = ReturnType<typeof createColumnResize>;
