import type { Edytor } from '$lib/edytor.svelte.js';
import type { ImageToolbar } from './toolbar.svelte.js';
import { createBandDrag } from '../bands.svelte.js';
import { layerBox, pin, sameValues } from '$lib/surface/overlay.js';
import { BLOCK_SEL, rect } from '$lib/utils/dom.js';
import {
	imageAlignOf,
	imageWidthOf,
	MIN_IMAGE_WIDTH,
	oversizedInlineImage,
	safeImageSrc,
	type ImageAlign
} from './image.js';
import type { Block } from '$lib/block/block.svelte.js';
import type { MediaEmptyFailure } from '../media/empty.svelte.js';

export type ImageBox = {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
	align: ImageAlign;
};

type Drag = {
	id: string;
	side: 'left' | 'right';
	from: number;
	at: number;
	width: number;
	max: number;
	factor: number;
};

const imageOf = (node: Element | null | undefined) =>
	node?.querySelector<HTMLImageElement>('[data-edytor-image] > img') ?? null;

const widthAt = ({ side, from, at, width, max, factor }: Drag) => {
	const lo = Math.min(MIN_IMAGE_WIDTH, width);
	const hi = Math.max(max, width);
	return Math.min(hi, Math.max(lo, width + (side === 'right' ? 1 : -1) * factor * (at - from)));
};

export const createImageControls = (edytor: Edytor) => {
	let hovered = $state<string | null>(null);
	let held = $state<string | null>(null);
	let box = $state<ImageBox | null>(null);
	let preview = $state.raw<{ id: string; width: number } | null>(null);
	let toolbar = $state<ImageToolbar | undefined>();
	const band = createBandDrag<Drag>(edytor);

	const selected = () => {
		const v = edytor.selection.value;
		return v.kind === 'blocks' &&
			v.ids.length === 1 &&
			edytor.facade.blockTypeOf(v.ids[0]!) === 'image'
			? v.ids[0]!
			: null;
	};
	const target = () => band.drag?.id ?? held ?? hovered ?? selected();

	const hover = (t: EventTarget | null) => {
		const frame = (t as Element | null)?.closest?.('[data-edytor-image]');
		const block = frame?.closest<HTMLElement>(BLOCK_SEL);
		const id = block && imageOf(block) ? (block.dataset.edytorId ?? null) : null;
		if (id === hovered) return;
		hovered = id;
		edytor.overlay.invalidate();
	};

	const release = (d: Drag) => {
		const b = edytor.idToBlock.get(d.id);
		const w = Math.round(widthAt(d));
		if (!b?.isInTree || Math.abs(widthAt(d) - d.width) < 1) return;
		if (imageWidthOf(b.data) !== w) b.edytor.patchData(b.id, [{ path: ['width'], value: w }]);
	};

	return {
		edytor,
		band,
		hover,
		get hovered() {
			return hovered;
		},
		set hovered(v) {
			hovered = v;
		},
		get held() {
			return held;
		},
		set held(v) {
			held = v;
		},
		get box() {
			return box;
		},
		set box(v) {
			box = v;
		},
		get preview() {
			return preview;
		},
		set preview(v) {
			preview = v;
		},
		get toolbar() {
			return toolbar;
		},
		set toolbar(v) {
			toolbar = v;
		},
		store: (b: Block, value: string): MediaEmptyFailure | null => {
			const src = safeImageSrc(value);
			if (!src) return 'invalid';
			if (oversizedInlineImage(src)) return 'inline';
			b.edytor.patchData(b.id, [{ path: ['src'], value: src }]);
			return null;
		},
		get drag() {
			return band.drag;
		},
		get readonly() {
			return edytor.readonly;
		},
		get selecting() {
			return band.selecting;
		},
		get selected() {
			return selected();
		},
		get target() {
			return target();
		},
		get shown() {
			return box !== null && (band.drag !== null || !edytor.readonly);
		},
		width: (id: string | undefined, data: Record<string, unknown> | undefined) =>
			(id !== undefined && preview?.id === id ? preview.width : undefined) ?? imageWidthOf(data),
		leave: (to: EventTarget | null) => {
			const n = to instanceof Node ? to : null;
			if (n && edytor.overlay.layer?.contains(n)) return;
			if (n && edytor.node?.contains(n)) return hover(n);
			hovered = null;
			edytor.overlay.invalidate();
		},
		measure: (host: HTMLElement, origin: DOMRect) => {
			const id = target();
			const b = id ? edytor.idToBlock.get(id) : undefined;
			const r = layerBox(imageOf(b?.node), origin);
			const next: ImageBox | null = id && b && r ? { id, ...r, align: imageAlignOf(b.data) } : null;
			return () => {
				pin(host);
				if (!sameValues(next, box)) box = next;
				if (!next && held === id) held = null;
			};
		},
		invalidate: () => edytor.overlay.invalidate(),
		start: (event: PointerEvent | MouseEvent, side: Drag['side']) => {
			if (!edytor.dispatcher.permits() || !box) return;
			const img = imageOf(edytor.idToBlock.get(box.id)?.node);
			const frame = img?.parentElement;
			if (!img || !frame) return;
			band.start(
				event,
				{
					id: box.id,
					side,
					from: event.clientX,
					at: event.clientX,
					width: rect(img).width,
					max: rect(frame).width,
					factor: box.align === 'center' ? 2 : 1
				},
				(done) => {
					if (done) release(done);
					preview = null;
				},
				() => {
					const m = band.drag;
					if (m) preview = { id: m.id, width: widthAt(m) };
				}
			);
		},
		lock: () => {
			band.lock();
			held = null;
		}
	};
};

export type ImageControls = ReturnType<typeof createImageControls>;
export const imageControls = new WeakMap<object, ImageControls>();
