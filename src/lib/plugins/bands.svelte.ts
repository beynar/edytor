import type { Attachment } from 'svelte/attachments';
import type { Edytor } from '$lib/edytor.svelte.js';
import { trackDrag } from '$lib/dnd/track.js';
import { isLonePress, takeKeys } from '$lib/events/onFocus.js';
import { all, listen } from '$lib/utils/listen.js';

export const hoverChrome = (
	edytor: Edytor,
	node: HTMLElement,
	over: (target: EventTarget | null) => void,
	leave: (to: EventTarget | null) => void,
	drag: (event: Event) => void
) => {
	const out = (e: PointerEvent) => {
		const n = e.relatedTarget instanceof Node ? e.relatedTarget : null;
		if (!n || (!edytor.overlay.layer?.contains(n) && !edytor.node?.contains(n))) leave(n);
	};
	return all(
		listen(node, 'pointerover', (e) => over(e.target)),
		listen(node, 'pointerleave', out),
		listen(edytor.overlay.layer, 'pointerleave', out),
		listen(node.ownerDocument, 'dragstart dragend drop', drag, true)
	);
};

export const createBandDrag = <D extends { at: number }>(edytor: Edytor) => {
	let drag = $state<D | null>(null);
	let cancel: (() => void) | null = null;
	return {
		get drag() {
			return drag;
		},
		set drag(v) {
			drag = v;
		},
		get selecting() {
			return drag === null && edytor.selection.dragging;
		},
		press:
			(start: (event: PointerEvent | MouseEvent) => void): Attachment<HTMLElement> =>
			(node) =>
				all(
					listen(node, 'pointerdown', start),
					listen(node, 'mousedown', (e: MouseEvent) => {
						e.preventDefault();
						if (isLonePress(edytor, e)) start(e);
					})
				),
		start: (
			event: PointerEvent | MouseEvent,
			d: D,
			end: (drag: D | null) => void,
			moved?: () => void
		) => {
			if (event.button !== 0 || edytor.readonly || drag) return;
			drag = d;
			cancel = trackDrag(
				edytor,
				event,
				(x) => {
					if (!drag) return;
					drag.at = x;
					moved?.();
				},
				(x) => {
					const cur = drag;
					drag = null;
					cancel = null;
					end(cur && x !== null ? { ...cur, at: x } : null);
				}
			);
		},
		lock: () => {
			if (drag && !edytor.dispatcher.permits()) cancel?.();
		}
	};
};

export type BandDrag<D extends { at: number }> = ReturnType<typeof createBandDrag<D>>;

export const bandKey = (
	edytor: Edytor,
	band: { readonly drag: unknown },
	event: KeyboardEvent,
	steps: Record<string, number>
): number | undefined => {
	event.stopPropagation();
	if (event.key === 'Escape') {
		event.preventDefault();
		takeKeys(edytor);
		return;
	}
	const step = steps[event.key];
	if (step === undefined) return;
	event.preventDefault();
	return band.drag || !edytor.dispatcher.permits() ? undefined : step;
};
