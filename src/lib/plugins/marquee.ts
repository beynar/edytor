import { selectionOf, roleFor } from '../core/access.js';
import { blocksSelection, isBlocks } from '../core/selection.js';
import type { BlockId, Editor, Selection } from '../core/types.js';
import { prevent, elOf } from '../utils/dom.js';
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

const E = 'data-edytor-';
const { min, max } = Math;

const isBlockTextTarget = (host: HTMLElement, target: EventTarget | null): boolean => {
	const el = elOf(target);
	if (!el) return false;
	if (
		el.closest(`[${E}drag-handle],[${E}table-scroll],[${E}control],input,textarea,button,select,a`)
	)
		return true;
	const c = el.closest(`[${CONTENT_ATTR}]`);
	return !!c && host.contains(c);
};

type Box = { left: number; top: number; right: number; bottom: number };
const intersects = (a: Box, b: Box) =>
	a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

const ownRowBox = (el: HTMLElement, r: DOMRect) => {
	const k = el.querySelector<HTMLElement>(`:scope>[${E}children]`);
	if (!k || k.hidden || !k.childElementCount) return r;
	const { left, top, right, bottom } = r,
		kt = rect(k).top;
	return kt > top && kt < bottom ? { left, top, right, bottom: kt } : r;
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
	const doc = host.ownerDocument,
		win = doc.defaultView,
		surface = opts.container ?? host,
		threshold = opts.threshold ?? 4,
		overlay = createOverlay(host),
		layer = overlay.layer('marquee');

	let armed = false,
		active = false,
		cancelled = false,
		sx0 = 0,
		sy0 = 0,
		lx = 0,
		ly = 0,
		prevSel: Selection = null,
		shiftIds: readonly BlockId[] = [],
		boxEl: HTMLElement | null = null,
		suppressClick = false,
		raf: number | null = null,
		destroyed = false;

	const sx = () => win?.scrollX ?? 0,
		sy = () => win?.scrollY ?? 0,
		stopScroll = () => {
			if (raf !== null) (win?.cancelAnimationFrame?.(raf), (raf = null));
		},
		removeBox = () => (boxEl?.remove(), (boxEl = null));

	const updateBoxAndSelection = (cx: number, cy: number) => {
		lx = cx;
		ly = cy;
		const ax = sx0 - sx(),
			ay = sy0 - sy(),
			left = min(ax, cx),
			top = min(ay, cy),
			right = max(ax, cx),
			bottom = max(ay, cy),
			box = { left, top, right, bottom, width: right - left, height: bottom - top };

		boxEl ??= layer.appendChild(domEl(doc, 'div', { [`${E}marquee`]: '' }));
		const rel = overlay.rectRelative(box);
		boxEl.style.cssText =
			`position:absolute;left:${rel.left}px;top:${rel.top}px;width:${rel.width}px;height:${rel.height}px;` +
			'border:1px solid rgba(59,130,246,.8);background:rgba(59,130,246,.12);border-radius:2px;pointer-events:none;box-sizing:border-box';

		const edDoc = editor.doc,
			hitSet = new Set<BlockId>(shiftIds),
			els = new Map<BlockId, HTMLElement>();
		for (const el of host.querySelectorAll<HTMLElement>(`[${BLOCK_ATTR}]`)) {
			const id = ga(el, BLOCK_ATTR);
			if (id) els.set(id, el);
		}
		const closed = (id: BlockId) => {
			const b = edDoc.block(id);
			return b?.type === 'toggle' && !b.data?.open;
		};
		const addSub = (id: BlockId) => {
			hitSet.add(id);
			if (!closed(id)) for (const cid of edDoc.children(id)) addSub(cid);
		};
		const walk = (pid: BlockId | null) => {
			for (const id of edDoc.children(pid)) {
				const el = els.get(id),
					b = edDoc.block(id);
				if (!el || !b) continue;
				const role = roleFor(editor, b.type),
					r = rect(el),
					has = r.right > r.left || r.bottom > r.top;
				if (role?.layout || (role?.container && !role.table)) {
					if (!has || intersects(r, box)) walk(id);
					continue;
				}
				if (!has || !intersects(r, box)) continue;
				if (role?.table || role?.void || role?.island) hitSet.add(id);
				else if (intersects(ownRowBox(el, r), box)) addSub(id);
				else if (!closed(id)) walk(id);
			}
		};
		walk(null);
		editor.setSelection(blocksSelection(edDoc.order().filter((id) => hitSet.has(id))));
	};

	const tickScroll = () => {
		raf = null;
		if (!active || destroyed || !win) return;
		const vh = win.innerHeight || 0,
			z = 48,
			dy =
				ly < z
					? -Math.ceil(((z - ly) / z) * 14)
					: vh > 0 && ly > vh - z
						? Math.ceil(((ly - (vh - z)) / z) * 14)
						: 0;
		if (dy)
			(win.scrollBy?.(0, dy),
				updateBoxAndSelection(lx, ly),
				(raf = win.requestAnimationFrame?.(tickScroll) ?? null));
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
		prevSel = selectionOf(editor);
		shiftIds = e.shiftKey && isBlocks(prevSel) ? [...prevSel.ids] : [];
		sx0 = (lx = e.clientX) + sx();
		sy0 = (ly = e.clientY) + sy();
	};

	const onDocPointerDown = (e: MouseEvent) => {
		const t = e.target;
		if (
			destroyed ||
			e.button !== 0 ||
			!isBlocks(selectionOf(editor)) ||
			!(t instanceof Node) ||
			host.contains(t)
		)
			return;
		if (e.shiftKey) return void ((surface === host || !surface.contains(t)) && prevent(e));
		if (
			elOf(t)?.closest(
				`[${E}keep-selection],[${E}block-handle],[${E}table-chrome],[role="menu"],[role="dialog"],[role="toolbar"]`
			) ||
			(surface !== host && surface.contains(t))
		)
			return;
		editor.setSelection(null);
	};

	const onPointerMove = (e: MouseEvent) => {
		if (cancelled) return prevent(e);
		if (!armed || destroyed) return;
		if (!active) {
			if (Math.hypot(e.clientX + sx() - sx0, e.clientY + sy() - sy0) < threshold) return;
			active = true;
			getSelectionFor(host)?.removeAllRanges();
		}
		prevent(e);
		updateBoxAndSelection(e.clientX, e.clientY);
		if (raf === null && win?.requestAnimationFrame) raf = win.requestAnimationFrame(tickScroll);
	};

	const finish = (cancel = false) => {
		stopScroll();
		if (!armed) return;
		armed = false;
		if (active) {
			active = false;
			removeBox();
			suppressClick = true;
			if (cancel) ((cancelled = true), editor.setSelection(prevSel));
			else {
				if (isBlocks(editor.selection) && editor.selection.ids.length)
					host.focus({ preventScroll: true });
				queueMicrotask(() => (suppressClick = false));
			}
		}
		shiftIds = [];
	};

	const onPointerUp = (e: MouseEvent) => {
		if (!cancelled) return finish();
		cancelled = false;
		prevent(e);
		editor.setSelection(prevSel);
		queueMicrotask(() => ((suppressClick = false), editor.setSelection(prevSel)));
	};

	const cleanups: (() => void)[] = [],
		cap = { capture: true };
	on(surface, 'pointerdown', onPointerDown as EventListener, cleanups);
	for (const [ev, fn, o] of [
		['pointerdown', onDocPointerDown],
		['pointermove', onPointerMove],
		['pointerup', onPointerUp],
		['pointercancel', () => finish(true)],
		['click', (e: MouseEvent) => suppressClick && ((suppressClick = false), stopEv(e)), cap],
		[
			'keydown',
			(e: KeyboardEvent) => active && e.key === 'Escape' && (stopEv(e), finish(true)),
			cap
		]
	] as unknown as [string, EventListener, AddEventListenerOptions?][])
		on(doc, ev, fn, cleanups, o);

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
