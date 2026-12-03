import type { Snippet } from 'svelte';
import type { Edytor } from '$lib/edytor.svelte.js';
import { onPress } from '$lib/events/onFocus.js';
import { mountChrome, virtualAnchor } from './chrome.js';

export const createAnchored = (
	edytor: Edytor,
	name: string,
	element: () => Element | null | undefined,
	dismiss: () => void
) => {
	const sel = `[data-${name}]`;
	const outside = (at: EventTarget | null, host: Element | null | undefined) => {
		if (at instanceof Node && !host?.contains(at) && !element()?.contains(at)) dismiss();
	};
	return {
		anchor: virtualAnchor(
			() => element()?.getBoundingClientRect(),
			() => element()
		),
		blurred: (e: FocusEvent) =>
			outside(e.relatedTarget, (e.currentTarget as Element | null)?.closest(sel)),
		mount: <T>(
			node: HTMLElement,
			snippet: Snippet<[T]>,
			payload: T,
			shown: () => unknown,
			zIndex = 7
		) => {
			const offPress = onPress(
				edytor,
				node.ownerDocument,
				(e) =>
					element() !== undefined &&
					outside(e.target, (e.target as Element | null)?.closest?.(sel)),
				true
			);
			const unmount = mountChrome(
				edytor,
				snippet,
				payload,
				shown,
				{ name, zIndex, measure: () => (element() === null ? dismiss : undefined) },
				dismiss
			);
			return () => {
				offPress();
				unmount();
				dismiss();
			};
		}
	};
};

export type Anchored = ReturnType<typeof createAnchored>;
