import type { Attachment } from 'svelte/attachments';
import type { Snippet } from 'svelte';
import type { Plugin } from '$lib/plugins.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { imageAlignOf, imageAltOf, type ImageAlign } from './image.js';
import { imageControls, type ImageControls } from './controls.svelte.js';
import {
	identify,
	keepFocus,
	onPressOutside,
	virtualAnchor,
	type ChromeAnchor
} from '../chrome.js';
import { all, listen } from '$lib/utils/listen.js';
import { keysOf } from '../list.svelte.js';

export type ImageToolbar = {
	readonly controls: ImageControls;
	readonly snippet: Snippet<[ImageToolbar]>;
	readonly anchor: ChromeAnchor;
	readonly box: ImageControls['box'];
	readonly readonly: boolean;
	editing: string | null;
	align: (a: ImageAlign) => void;
	readonly alt: string;
	setAlt: (alt: string) => void;
	toggleAlt: () => void;
	blurred: (e: FocusEvent) => void;
	readonly bar: Attachment<HTMLElement>;
	readonly altField: Attachment<HTMLInputElement>;
	closeAlt: (keys?: boolean) => void;
};

const ALT_CHROME =
	'[data-edytor-image-alt-panel], [data-edytor-image-toolbar], [data-edytor-image-alt]';

const createImageToolbar = (
	controls: ImageControls,
	snippet: Snippet<[ImageToolbar]>
): ImageToolbar => {
	const edytor = controls.edytor;
	const block = () => {
		const id = controls.box?.id;
		const b = id ? edytor.idToBlock.get(id) : undefined;
		return b?.isInTree ? b : undefined;
	};
	const image = () => block()?.node?.querySelector('[data-edytor-image] img');
	const closeAlt = (keys = false) => {
		if (controls.held === null) return;
		controls.held = null;
		edytor.overlay.invalidate();
		if (keys) takeKeys(edytor);
	};
	const blurred = (e: FocusEvent) => {
		const to = e.relatedTarget;
		const field = e.currentTarget as Element | null;
		const panel = field?.closest('[data-edytor-image-alt-panel]') ?? field;
		if (!(to instanceof Node) || panel?.contains(to)) return;
		closeAlt();
	};
	return {
		controls,
		snippet,
		anchor: virtualAnchor(
			() => image()?.getBoundingClientRect(),
			() => image()
		),
		get box() {
			return controls.box;
		},
		get readonly() {
			return controls.readonly;
		},
		get editing() {
			return controls.held;
		},
		set editing(id: string | null) {
			controls.held = id;
		},
		align: (a: ImageAlign) => {
			const b = block();
			if (b && imageAlignOf(b.data) !== a)
				b.edytor.patchData(b.id, [{ path: ['align'], value: a }]);
		},
		get alt() {
			return imageAltOf(block()?.data);
		},
		setAlt: (alt: string) => {
			const b = block();
			if (b && imageAltOf(b.data) !== alt)
				b.edytor.patchData(b.id, [{ path: ['alt'], value: alt }]);
		},
		toggleAlt: () => {
			controls.held = controls.held ? null : (controls.box?.id ?? null);
			edytor.overlay.invalidate();
		},
		blurred,
		bar: ((node) => {
			if (!node.hasAttribute('role')) node.setAttribute('role', 'toolbar');
			node.setAttribute('data-edytor-image-toolbar', '');
			return listen(node, 'mousedown', keepFocus);
		}) as Attachment<HTMLElement>,
		altField: ((node) => {
			identify(node, edytor.popups.idOf('image-alt'));
			node.setAttribute('data-edytor-image-alt', '');
			node.focus({ preventScroll: true });
			const close = () => closeAlt(true);
			return all(
				listen(node, 'keydown', keysOf({ Enter: close, Escape: close })),
				listen(node, 'focusout', blurred)
			);
		}) as Attachment<HTMLInputElement>,
		closeAlt
	};
};

export type ImageToolbarOptions = { toolbar: Snippet<[ImageToolbar]> };

export const createImageToolbarPlugin =
	({ toolbar }: ImageToolbarOptions): Plugin =>
	(edytor) => ({
		onEdytorAttached: ({ node }) => {
			const controls = imageControls.get(edytor);
			if (!controls || controls.toolbar) return;
			const bar = createImageToolbar(controls, toolbar);
			controls.toolbar = bar;
			return all(
				onPressOutside(edytor, node.ownerDocument, ALT_CHROME, () => bar.closeAlt()),
				() => {
					controls.toolbar = undefined;
				}
			);
		}
	});
