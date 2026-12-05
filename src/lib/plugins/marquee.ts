import { blocksSelection } from '../core/selection.js';
import type { BlockId, Editor } from '../core/types.js';
import { BLOCK_ATTR, CONTENT_ATTR } from '../view/domSelection.js';
import { createOverlay } from '../view/overlay.js';

export type MarqueeOptions = {
	readonly container?: HTMLElement;
	readonly threshold?: number;
};

export type MarqueeHandle = {
	destroy(): void;
};

const isBlockTextTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (!(target instanceof Node)) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	if (!el) return false;
	if (el.closest('[data-edytor-drag-handle], input, textarea, button, select, a')) return true;
	const content = el.closest(`[${CONTENT_ATTR}]`);
	return !!content && host.contains(content);
};

const intersects = (
	a: { left: number; top: number; right: number; bottom: number },
	b: { left: number; top: number; right: number; bottom: number }
): boolean => {
	if (a.right - a.left === 0 && a.bottom - a.top === 0) return false;
	return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
};

/**
 * Attaches rubber-band marquee multi-block selection:
 * dragging from outside block text draws a `[data-edytor-marquee]` box on the overlay
 * and selects all intersecting `[data-edytor-block]` elements via `blocksSelection(ids)`.
 */
export const attachMarquee = (
	editor: Editor,
	host: HTMLElement,
	opts: MarqueeOptions = {}
): MarqueeHandle => {
	const doc = host.ownerDocument;
	const surface = opts.container ?? host;
	const threshold = opts.threshold ?? 4;
	const overlay = createOverlay(host);
	const layer = overlay.layer('marquee');

	let armed = false;
	let active = false;
	let startX = 0;
	let startY = 0;
	let boxEl: HTMLElement | null = null;
	let suppressClick = false;
	let destroyed = false;

	const removeBox = () => {
		boxEl?.remove();
		boxEl = null;
	};

	const updateBoxAndSelection = (x: number, y: number) => {
		const left = Math.min(startX, x);
		const top = Math.min(startY, y);
		const right = Math.max(startX, x);
		const bottom = Math.max(startY, y);
		const box = { left, top, right, bottom, width: right - left, height: bottom - top };

		if (!boxEl) {
			boxEl = doc.createElement('div');
			boxEl.setAttribute('data-edytor-marquee', '');
			layer.appendChild(boxEl);
		}
		const rel = overlay.rectRelative(box);
		boxEl.style.cssText =
			`position:absolute;left:${rel.left}px;top:${rel.top}px;width:${rel.width}px;height:${rel.height}px;` +
			'border:1px solid rgba(59,130,246,0.8);background:rgba(59,130,246,0.12);border-radius:2px;pointer-events:none;box-sizing:border-box;';

		const hitSet = new Set<BlockId>();
		const els = host.querySelectorAll(`[${BLOCK_ATTR}]`);
		for (let i = 0; i < els.length; i++) {
			const el = els[i] as HTMLElement;
			const id = el.getAttribute(BLOCK_ATTR);
			if (!id) continue;
			const r = el.getBoundingClientRect();
			if (intersects(r, box)) hitSet.add(id);
		}
		// Order matched IDs in canonical document display order
		const ids = editor.doc.order().filter((id) => hitSet.has(id));
		editor.setSelection(blocksSelection(ids));
	};

	const onPointerDown = (e: MouseEvent) => {
		if (destroyed || e.button !== 0 || e.defaultPrevented) return;
		if (isBlockTextTarget(host, e.target)) return;
		armed = true;
		active = false;
		startX = e.clientX;
		startY = e.clientY;
	};

	const onPointerMove = (e: MouseEvent) => {
		if (!armed || destroyed) return;
		if (!active) {
			if (Math.hypot(e.clientX - startX, e.clientY - startY) < threshold) return;
			active = true;
			doc.getSelection()?.removeAllRanges();
		}
		e.preventDefault();
		updateBoxAndSelection(e.clientX, e.clientY);
	};

	const finish = (cancel = false) => {
		if (!armed) return;
		armed = false;
		if (active) {
			active = false;
			removeBox();
			if (!cancel) {
				if (editor.selection?.kind === 'blocks' && editor.selection.ids.length > 0) {
					host.focus({ preventScroll: true });
				}
				suppressClick = true;
				queueMicrotask(() => {
					suppressClick = false;
				});
			}
		}
	};

	const onPointerUp = () => finish(false);
	const onPointerCancel = () => finish(true);

	const onClickCapture = (e: MouseEvent) => {
		if (!suppressClick) return;
		suppressClick = false;
		e.preventDefault();
		e.stopPropagation();
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (active && e.key === 'Escape') {
			e.preventDefault();
			finish(true);
		}
	};

	surface.addEventListener('pointerdown', onPointerDown as EventListener);
	doc.addEventListener('pointermove', onPointerMove as EventListener);
	doc.addEventListener('pointerup', onPointerUp);
	doc.addEventListener('pointercancel', onPointerCancel);
	doc.addEventListener('click', onClickCapture, true);
	doc.addEventListener('keydown', onKeyDown);

	return {
		destroy() {
			if (destroyed) return;
			destroyed = true;
			armed = false;
			active = false;
			removeBox();
			surface.removeEventListener('pointerdown', onPointerDown as EventListener);
			doc.removeEventListener('pointermove', onPointerMove as EventListener);
			doc.removeEventListener('pointerup', onPointerUp);
			doc.removeEventListener('pointercancel', onPointerCancel);
			doc.removeEventListener('click', onClickCapture, true);
			doc.removeEventListener('keydown', onKeyDown);
			overlay.destroy();
		}
	};
};
