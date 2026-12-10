import { blocksSelection } from '../core/selection.js';
import type { BlockId, Editor, Selection } from '../core/types.js';
import { BLOCK_ATTR, CONTENT_ATTR } from '../view/domSelection.js';
import { getSelectionFor } from '../view/domSelection.js';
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
): boolean => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const ownRowBox = (el: HTMLElement, r: DOMRect) => {
	const kids = el.querySelector<HTMLElement>(':scope > [data-edytor-children]');
	if (!kids || kids.hidden || !kids.childElementCount) return r;
	const kr = kids.getBoundingClientRect();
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

	const win = doc.defaultView;
	const scrollX = () => win?.scrollX ?? 0;
	const scrollY = () => win?.scrollY ?? 0;

	const stopScroll = () => {
		if (scrollRaf !== null) {
			win?.cancelAnimationFrame?.(scrollRaf);
			scrollRaf = null;
		}
	};

	const removeBox = () => {
		boxEl?.remove();
		boxEl = null;
	};

	const updateBoxAndSelection = (clientX: number, clientY: number) => {
		lastClientX = clientX;
		lastClientY = clientY;
		const anchorX = startPageX - scrollX();
		const anchorY = startPageY - scrollY();
		const left = Math.min(anchorX, clientX);
		const top = Math.min(anchorY, clientY);
		const right = Math.max(anchorX, clientX);
		const bottom = Math.max(anchorY, clientY);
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

		const hitSet = new Set<BlockId>(shiftBaseIds);
		const blockElById = new Map<BlockId, HTMLElement>();
		for (const el of host.querySelectorAll<HTMLElement>(`[${BLOCK_ATTR}]`)) {
			const id = el.getAttribute(BLOCK_ATTR);
			if (id) blockElById.set(id, el);
		}
		const addShownSubtree = (id: BlockId) => {
			hitSet.add(id);
			const b = editor.doc.block(id);
			if (b?.type === 'toggle' && !b.data?.open) return;
			for (const cid of editor.doc.children(id)) addShownSubtree(cid);
		};
		const walk = (parentId: BlockId | null) => {
			for (const id of editor.doc.children(parentId)) {
				const el = blockElById.get(id);
				const b = editor.doc.block(id);
				if (!el || !b) continue;
				const role = editor.roleOf(b.type);
				const r = el.getBoundingClientRect();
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
				const closedToggle = b.type === 'toggle' && !b.data?.open;
				if (intersects(ownRowBox(el, r), box)) addShownSubtree(id);
				else if (!closedToggle) walk(id);
			}
		};
		walk(null);
		// Order matched IDs in canonical document display order
		const ids = editor.doc.order().filter((id) => hitSet.has(id));
		editor.setSelection(blocksSelection(ids));
	};

	const tickScroll = () => {
		scrollRaf = null;
		if (!active || destroyed || !win) return;
		const vh = win.innerHeight || 0;
		const zone = 48;
		let dy = 0;
		if (lastClientY < zone) dy = -Math.ceil(((zone - lastClientY) / zone) * 14);
		else if (vh > 0 && lastClientY > vh - zone)
			dy = Math.ceil(((lastClientY - (vh - zone)) / zone) * 14);
		if (dy) {
			win.scrollBy?.(0, dy);
			updateBoxAndSelection(lastClientX, lastClientY);
			scrollRaf = win.requestAnimationFrame?.(tickScroll) ?? null;
		}
	};

	const onPointerDown = (e: MouseEvent) => {
		if (destroyed || e.button !== 0 || e.defaultPrevented) return;
		if (isBlockTextTarget(host, e.target)) return;
		armed = true;
		active = false;
		cancelled = false;
		prevSelection = editor.selection;
		shiftBaseIds =
			e.shiftKey && editor.selection?.kind === 'blocks' ? [...editor.selection.ids] : [];
		startPageX = e.clientX + scrollX();
		startPageY = e.clientY + scrollY();
		lastClientX = e.clientX;
		lastClientY = e.clientY;
	};

	const onDocPointerDown = (e: MouseEvent) => {
		if (destroyed || e.button !== 0) return;
		if (editor.selection?.kind !== 'blocks') return;
		const target = e.target;
		if (!(target instanceof Node)) return;
		if (host.contains(target)) return;
		if (e.shiftKey) {
			if (surface === host || !surface.contains(target)) e.preventDefault();
			return;
		}
		const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
		if (
			el?.closest(
				'[data-edytor-keep-selection], [data-edytor-block-handle], [data-edytor-table-chrome], [role="menu"], [role="dialog"], [role="toolbar"]'
			)
		) {
			return;
		}
		// Outside click clears block selection cleanly (unless a marquee drag starts on the outer surface)
		if (surface !== host && surface.contains(target)) return;
		editor.setSelection(null);
	};

	const onPointerMove = (e: MouseEvent) => {
		if (cancelled) {
			e.preventDefault();
			return;
		}
		if (!armed || destroyed) return;
		if (!active) {
			const dx = e.clientX + scrollX() - startPageX;
			const dy = e.clientY + scrollY() - startPageY;
			if (Math.hypot(dx, dy) < threshold) return;
			active = true;
			getSelectionFor(host)?.removeAllRanges();
		}
		e.preventDefault();
		updateBoxAndSelection(e.clientX, e.clientY);
		if (scrollRaf === null && win?.requestAnimationFrame) {
			scrollRaf = win.requestAnimationFrame(tickScroll);
		}
	};

	const finish = (cancel = false) => {
		stopScroll();
		if (!armed) return;
		armed = false;
		if (active) {
			active = false;
			removeBox();
			if (cancel) {
				cancelled = true;
				suppressClick = true;
				editor.setSelection(prevSelection);
			} else {
				if (editor.selection?.kind === 'blocks' && editor.selection.ids.length > 0) {
					host.focus({ preventScroll: true });
				}
				suppressClick = true;
				queueMicrotask(() => {
					suppressClick = false;
				});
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
			e.stopPropagation();
			finish(true);
		}
	};

	surface.addEventListener('pointerdown', onPointerDown as EventListener);
	doc.addEventListener('pointerdown', onDocPointerDown as EventListener);
	doc.addEventListener('pointermove', onPointerMove as EventListener);
	doc.addEventListener('pointerup', onPointerUp);
	doc.addEventListener('pointercancel', onPointerCancel);
	doc.addEventListener('click', onClickCapture, true);
	doc.addEventListener('keydown', onKeyDown, true);

	return {
		destroy() {
			if (destroyed) return;
			destroyed = true;
			stopScroll();
			armed = false;
			active = false;
			removeBox();
			surface.removeEventListener('pointerdown', onPointerDown as EventListener);
			doc.removeEventListener('pointerdown', onDocPointerDown as EventListener);
			doc.removeEventListener('pointermove', onPointerMove as EventListener);
			doc.removeEventListener('pointerup', onPointerUp);
			doc.removeEventListener('pointercancel', onPointerCancel);
			doc.removeEventListener('click', onClickCapture, true);
			doc.removeEventListener('keydown', onKeyDown, true);
			overlay.destroy();
		}
	};
};
