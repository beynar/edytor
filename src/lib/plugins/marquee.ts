import { blocksSelection, isBlocks } from '../core/selection.js';
import type { BlockId, Editor, Selection } from '../core/types.js';
import { elOf } from '../utils/dom.js';
import { BLOCK_ATTR, CONTENT_ATTR, ga, getSelectionFor } from '../view/domSelection.js';
import { createOverlay } from '../view/overlay.js';
import { domEl, flushFns, on, rect, stopEv } from './dom.js';

export type MarqueeOptions = {
	readonly container?: HTMLElement;
	readonly threshold?: number;
};

export type MarqueeHandle = {
	destroy(): void;
};

const isBlockTextTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	const el = elOf(target);
	if (!el) return false;
	if (el.closest('[data-edytor-drag-handle], input, textarea, button, select, a')) return true;
	const content = el.closest(`[${CONTENT_ATTR}]`);
	return !!content && host.contains(content);
};

const intersects = (
	a: { left: number; top: number; right: number; bottom: number },
	b: { left: number; top: number; right: number; bottom: number }
): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const ownRowBox = (el: HTMLElement, r: DOMRect) => {
	const kids = el.querySelector<HTMLElement>(':scope > [data-edytor-children]');
	if (!kids || kids.hidden || !kids.childElementCount) return r;
	const kr = rect(kids);
	return kr.top > r.top && kr.top < r.bottom
		? { left: r.left, top: r.top, right: r.right, bottom: kr.top }
		: r;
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
	const win = doc.defaultView;
	const surface = opts.container ?? host;
	const threshold = opts.threshold ?? 4;
	const overlay = createOverlay(host);
	const layer = overlay.layer('marquee');

	let armed = false;
	let active = false;
	let cancelled = false;
	let startPageX = 0;
	let startPageY = 0;
	let lastClientX = 0;
	let lastClientY = 0;
	let prevSelection: Selection = null;
	let shiftBaseIds: readonly BlockId[] = [];
	let boxEl: HTMLElement | null = null;
	let suppressClick = false;
	let scrollRaf: number | null = null;
	let destroyed = false;

	const sx = () => win?.scrollX ?? 0;
	const sy = () => win?.scrollY ?? 0;
	const stopScroll = () => {
		if (scrollRaf !== null) (win?.cancelAnimationFrame?.(scrollRaf), (scrollRaf = null));
	};
	const removeBox = () => {
		boxEl?.remove();
		boxEl = null;
	};

	const updateBoxAndSelection = (clientX: number, clientY: number) => {
		lastClientX = clientX;
		lastClientY = clientY;
		const anchorX = startPageX - sx();
		const anchorY = startPageY - sy();
		const left = Math.min(anchorX, clientX);
		const top = Math.min(anchorY, clientY);
		const right = Math.max(anchorX, clientX);
		const bottom = Math.max(anchorY, clientY);
		const box = { left, top, right, bottom, width: right - left, height: bottom - top };

		boxEl ??= layer.appendChild(domEl(doc, 'div', { 'data-edytor-marquee': '' }));
		const rel = overlay.rectRelative(box);
		boxEl.style.cssText =
			`position:absolute;left:${rel.left}px;top:${rel.top}px;width:${rel.width}px;height:${rel.height}px;` +
			'border:1px solid rgba(59,130,246,0.8);background:rgba(59,130,246,0.12);border-radius:2px;pointer-events:none;box-sizing:border-box;';

		const edDoc = editor.doc;
		const hitSet = new Set<BlockId>(shiftBaseIds);
		const blockElById = new Map<BlockId, HTMLElement>();
		for (const el of host.querySelectorAll<HTMLElement>(`[${BLOCK_ATTR}]`)) {
			const id = ga(el, BLOCK_ATTR);
			if (id) blockElById.set(id, el);
		}
		const isClosedToggle = (id: BlockId) => {
			const b = edDoc.block(id);
			return b?.type === 'toggle' && !b.data?.open;
		};
		const addShownSubtree = (id: BlockId) => {
			hitSet.add(id);
			if (isClosedToggle(id)) return;
			for (const cid of edDoc.children(id)) addShownSubtree(cid);
		};
		const walk = (parentId: BlockId | null) => {
			for (const id of edDoc.children(parentId)) {
				const el = blockElById.get(id);
				const b = edDoc.block(id);
				if (!el || !b) continue;
				const role = editor.roleOf(b.type);
				const r = rect(el);
				const hasBox = r.right > r.left || r.bottom > r.top;
				if (role?.layout || (role?.container && !role.table)) {
					if (!hasBox || intersects(r, box)) walk(id);
					continue;
				}
				if (!hasBox || !intersects(r, box)) continue;
				if (role?.table || role?.void || role?.island) {
					hitSet.add(id);
					continue;
				}
				if (intersects(ownRowBox(el, r), box)) addShownSubtree(id);
				else if (!isClosedToggle(id)) walk(id);
			}
		};
		walk(null);
		// Order matched IDs in canonical document display order
		editor.setSelection(blocksSelection(edDoc.order().filter((id) => hitSet.has(id))));
	};

	const tickScroll = () => {
		scrollRaf = null;
		if (!active || destroyed || !win) return;
		const vh = win.innerHeight || 0;
		const zone = 48;
		const dy =
			lastClientY < zone
				? -Math.ceil(((zone - lastClientY) / zone) * 14)
				: vh > 0 && lastClientY > vh - zone
					? Math.ceil(((lastClientY - (vh - zone)) / zone) * 14)
					: 0;
		if (dy) {
			win.scrollBy?.(0, dy);
			updateBoxAndSelection(lastClientX, lastClientY);
			scrollRaf = win.requestAnimationFrame?.(tickScroll) ?? null;
		}
	};

	const onPointerDown = (e: MouseEvent) => {
		if (
			destroyed ||
			e.button !== 0 ||
			e.defaultPrevented ||
			(e as PointerEvent).pointerType === 'touch' ||
			isBlockTextTarget(host, e.target)
		)
			return;
		armed = true;
		active = cancelled = false;
		prevSelection = editor.selection;
		shiftBaseIds = e.shiftKey && isBlocks(editor.selection) ? [...editor.selection.ids] : [];
		startPageX = (lastClientX = e.clientX) + sx();
		startPageY = (lastClientY = e.clientY) + sy();
	};

	const onDocPointerDown = (e: MouseEvent) => {
		const target = e.target;
		if (
			destroyed ||
			e.button !== 0 ||
			!isBlocks(editor.selection) ||
			!(target instanceof Node) ||
			host.contains(target)
		)
			return;
		if (e.shiftKey) {
			if (surface === host || !surface.contains(target)) e.preventDefault();
			return;
		}
		if (
			elOf(target)?.closest(
				'[data-edytor-keep-selection], [data-edytor-block-handle], [data-edytor-table-chrome], [role="menu"], [role="dialog"], [role="toolbar"]'
			) ||
			// Outside click clears block selection cleanly (unless a marquee drag starts on the outer surface)
			(surface !== host && surface.contains(target))
		)
			return;
		editor.setSelection(null);
	};

	const onPointerMove = (e: MouseEvent) => {
		if (cancelled) return e.preventDefault();
		if (!armed || destroyed) return;
		if (!active) {
			if (Math.hypot(e.clientX + sx() - startPageX, e.clientY + sy() - startPageY) < threshold)
				return;
			active = true;
			getSelectionFor(host)?.removeAllRanges();
		}
		e.preventDefault();
		updateBoxAndSelection(e.clientX, e.clientY);
		if (scrollRaf === null && win?.requestAnimationFrame)
			scrollRaf = win.requestAnimationFrame(tickScroll);
	};

	const finish = (cancel = false) => {
		stopScroll();
		if (!armed) return;
		armed = false;
		if (active) {
			active = false;
			removeBox();
			suppressClick = true;
			if (cancel) {
				cancelled = true;
				editor.setSelection(prevSelection);
			} else {
				if (isBlocks(editor.selection) && editor.selection.ids.length > 0)
					host.focus({ preventScroll: true });
				queueMicrotask(() => (suppressClick = false));
			}
		}
		shiftBaseIds = [];
	};

	const onPointerUp = (e: MouseEvent) => {
		if (cancelled) {
			cancelled = false;
			e.preventDefault();
			editor.setSelection(prevSelection);
			queueMicrotask(() => {
				suppressClick = false;
				editor.setSelection(prevSelection);
			});
			return;
		}
		finish(false);
	};

	const onClickCapture = (e: MouseEvent) => {
		if (suppressClick) ((suppressClick = false), stopEv(e));
	};

	const onKeyDown = (e: KeyboardEvent) => {
		if (active && e.key === 'Escape') (stopEv(e), finish(true));
	};

	const cleanups: (() => void)[] = [];
	const cap = { capture: true };
	on(surface, 'pointerdown', onPointerDown as EventListener, cleanups);
	for (const [ev, fn, opts] of [
		['pointerdown', onDocPointerDown as EventListener],
		['pointermove', onPointerMove as EventListener],
		['pointerup', onPointerUp as EventListener],
		['pointercancel', () => finish(true)],
		['click', onClickCapture as EventListener, cap],
		['keydown', onKeyDown as EventListener, cap]
	] as [string, EventListener, AddEventListenerOptions?][])
		on(doc, ev, fn, cleanups, opts);

	return {
		destroy() {
			if (destroyed) return;
			destroyed = true;
			stopScroll();
			armed = active = false;
			removeBox();
			flushFns(cleanups);
			overlay.destroy();
		}
	};
};
