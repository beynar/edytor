/**
 * The menus' placement: Floating UI places an element by a controller's
 * `anchor` (the caret, the selection, a handle, a button: the package's
 * `ChromeAnchor`, a virtual element read live), fixed in the viewport,
 * `gap` from it, flipping to the other side when there is no room, kept
 * 8px inside the viewport and below what a sticky header hides (the root's
 * `scroll-padding-top`), and following scrolls, resizes and the caret.
 */
import {
	autoUpdate,
	computePosition,
	flip,
	offset,
	shift,
	type OffsetOptions,
	type Placement,
	type VirtualElement
} from '@floating-ui/dom';
import type { Attachment } from 'svelte/attachments';

export type FloatOptions = {
	placement?: Placement;
	/** The distance from the anchor (Floating UI's `offset`). */
	gap?: OffsetOptions;
	/** Where it goes when `placement` has no room (default: the opposite side). */
	fallback?: Placement[];
	/** Hide the floating node when the anchor rectangle has zero width or height (e.g. scrolled out of view). */
	clip?: boolean;
};

export type RectLike = {
	readonly top: number;
	readonly left: number;
	readonly right: number;
	readonly bottom: number;
	readonly width: number;
	readonly height: number;
};

const ZERO_RECT: DOMRect = {
	x: 0,
	y: 0,
	top: 0,
	left: 0,
	right: 0,
	bottom: 0,
	width: 0,
	height: 0,
	toJSON: () => ({})
};

/** Wrap a live rect getter into a Floating UI `VirtualElement`. */
export const virtualAnchor = (getRect: () => RectLike | null | undefined): VirtualElement => ({
	getBoundingClientRect: () => {
		const r = getRect();
		if (!r) return ZERO_RECT;
		return {
			x: r.left,
			y: r.top,
			top: r.top,
			left: r.left,
			right: r.right,
			bottom: r.bottom,
			width: r.width,
			height: r.height,
			toJSON: () => r
		};
	}
});

/** Virtual element tracking the live browser caret / selection range inside `host` (if any). */
export const caretAnchor = (host?: () => HTMLElement | null | undefined): VirtualElement =>
	virtualAnchor(() => {
		if (typeof document === 'undefined') return null;
		const dom = document.getSelection();
		if (!dom || dom.rangeCount === 0) return null;
		const root = host?.();
		if (root && dom.anchorNode && !root.contains(dom.anchorNode)) return null;
		try {
			const range = dom.getRangeAt(0);
			const rect = range.getBoundingClientRect();
			if (rect && (rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0)) {
				return rect;
			}
			const first = range.getClientRects()[0];
			if (first) return first;
			const node = dom.focusNode;
			const el = node?.nodeType === 1 ? (node as HTMLElement) : node?.parentElement;
			return el?.getBoundingClientRect() ?? null;
		} catch {
			return null;
		}
	});

/** `{@attach float(() => anchor, options)}` on the menu's outer element. */
export const float =
	(
		anchor: () => VirtualElement | Element | null | undefined,
		{ placement = 'bottom-start', gap = 8, fallback, clip = false }: FloatOptions = {}
	): Attachment<HTMLElement> =>
	(node) => {
		const reference = anchor();
		if (!reference) return;
		Object.assign(node.style, {
			position: 'fixed',
			left: '0px',
			top: '0px',
			visibility: '',
			pointerEvents: ''
		});
		const root = node.ownerDocument.documentElement;
		const header = parseFloat(getComputedStyle(root).scrollPaddingTop) || 0;
		const padding = { top: 8 + header, right: 8, bottom: 8, left: 8 };
		let disposed = false;
		let lastX = '';
		let lastY = '';
		let hidden = false;
		const update = () => {
			if (disposed) return;
			if (clip) {
				const rr = reference.getBoundingClientRect();
				if (rr.width <= 0 || rr.height <= 0) {
					if (!hidden) {
						hidden = true;
						node.style.visibility = 'hidden';
						node.style.pointerEvents = 'none';
					}
					return;
				}
				if (hidden) {
					hidden = false;
					node.style.visibility = '';
					node.style.pointerEvents = '';
				}
			}
			void computePosition(reference, node, {
				strategy: 'fixed',
				placement,
				middleware: [
					offset(gap),
					flip({ fallbackPlacements: fallback, padding }),
					shift({ padding, crossAxis: true })
				]
			}).then(({ x, y }) => {
				if (disposed) return;
				const lx = `${Math.round(x)}px`;
				const ly = `${Math.round(y)}px`;
				if (lx !== lastX) node.style.left = lastX = lx;
				if (ly !== lastY) node.style.top = lastY = ly;
			});
		};
		// Real DOM Elements already fire scroll/resize/ResizeObserver in autoUpdate;
		// only VirtualElements (caret, selection, virtual anchors) need frame polling.
		const isVirtual = typeof Element === 'undefined' || !(reference instanceof Element);
		const stop = autoUpdate(reference, node, update, {
			animationFrame: isVirtual
		});
		return () => {
			disposed = true;
			node.style.visibility = '';
			node.style.pointerEvents = '';
			stop();
		};
	};
