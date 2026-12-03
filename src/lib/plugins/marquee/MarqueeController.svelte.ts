import type { Edytor } from '$lib/edytor.svelte.js';
import type { SelectionValue } from '$lib/session/selection.js';
import { blockSelection, noSelection } from '$lib/session/selection.js';
import type { MarginPoint } from '$lib/selection/pointer.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { rect as boxOf, stopEv, styleOf } from '$lib/utils/dom.js';
import { sameItems } from '$lib/utils/json.js';
import { marqueeBlocks, type MarqueeRect } from './marquee.js';

const EDGE = 48;
const SPEED = 24;

export type MarqueeBoxPayload = {
	rect: DOMRectReadOnly;
	count: number;
	ids: readonly string[];
	adding: boolean;
};

type Press = {
	x: number;
	y: number;
	point: MarginPoint;
	host: boolean;
	before: SelectionValue;
	base: readonly string[];
	listening: AbortController;
};

const scrollerOf = (node: HTMLElement): Element | null => {
	const { body, documentElement } = node.ownerDocument;
	for (
		let at = node.parentElement;
		at && at !== body && at !== documentElement;
		at = at.parentElement
	) {
		const s = styleOf(at);
		if (s && /auto|scroll|overlay/.test(s.overflowY) && at.scrollHeight > at.clientHeight)
			return at;
	}
	return null;
};

export const createMarqueeController = (edytor: Edytor, threshold: number) => {
	let boxRect = $state.raw<DOMRectReadOnly | null>(null);
	let ids = $state.raw<readonly string[]>([]);
	let adding = $state(false);

	let pressState: Press | null = null;
	let active = false;
	let pointer = { x: 0, y: 0 };
	let frame: number | null = null;
	let scroller: Element | null = null;

	const end = () => {
		const p = pressState;
		pressState = null;
		active = false;
		p?.listening.abort();
		if (frame !== null) edytor.node?.ownerDocument.defaultView?.cancelAnimationFrame(frame);
		frame = null;
		boxRect = null;
		ids = [];
		adding = false;
		edytor.overlay.invalidate();
	};

	const cancel = () => {
		const p = pressState;
		if (!p) return;
		const was = active;
		end();
		if (was) edytor.selection.select(p.before);
	};

	const update = () => {
		const p = pressState;
		const node = edytor.node;
		if (!p || !node) return;
		const box = boxOf(node);
		const [x, y] = [box.left + p.x, box.top + p.y];
		const { x: px, y: py } = pointer;
		const area: MarqueeRect = {
			left: Math.min(x, px),
			top: Math.min(y, py),
			right: Math.max(x, px, Math.min(x, px) + 1),
			bottom: Math.max(y, py, Math.min(y, py) + 1)
		};
		const base = new Set(p.base);
		const next = [
			...p.base,
			...marqueeBlocks(edytor, area).flatMap((b) => (base.has(b.id) ? [] : [b.id]))
		];
		boxRect = new DOMRectReadOnly(
			area.left,
			area.top,
			area.right - area.left,
			area.bottom - area.top
		);
		if (!sameItems(next, ids)) {
			ids = next;
			edytor.selection.select(next.length ? blockSelection(next) : noSelection);
		}
		edytor.overlay.invalidate();
	};

	const step = (): { scroller: Element | null; by: number } | null => {
		const view = edytor.node?.ownerDocument.defaultView;
		if (!view) return null;
		const box = scroller && boxOf(scroller);
		const top = Math.max(box?.top ?? 0, 0);
		const bottom = Math.min(box?.bottom ?? view.innerHeight, view.innerHeight);
		const y = pointer.y;
		const near = (d: number) => Math.ceil(SPEED * Math.min(1, (EDGE - d) / EDGE));
		const by = y < top + EDGE ? -near(y - top) : y > bottom - EDGE ? near(bottom - y) : 0;
		return by ? { scroller, by } : null;
	};

	const autoScroll = () => {
		const view = edytor.node?.ownerDocument.defaultView;
		if (frame !== null || !active || !view?.requestAnimationFrame || !step()) return;
		frame = view.requestAnimationFrame(() => {
			frame = null;
			const s = step();
			if (!s || !active) return;
			const target = s.scroller ?? view.document.scrollingElement;
			if (!target) return;
			const before = target.scrollTop;
			target.scrollTop += s.by;
			if (target.scrollTop === before) return;
			update();
			autoScroll();
		});
	};

	const moved = (event: MouseEvent) => {
		const p = pressState;
		if (!p) return;
		if (event.type === 'mousemove' && event.buttons === 0) return end();
		pointer = { x: event.clientX, y: event.clientY };
		if (!active) {
			const { clientX, clientY } = p.point;
			if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < threshold) return;
			active = true;
			scroller = edytor.node ? scrollerOf(edytor.node) : null;
			takeKeys(edytor);
		}
		update();
		autoScroll();
	};

	const released = () => {
		const p = pressState;
		if (!p) return;
		const click = !active;
		end();
		if (click && p.host) edytor.selection.pointer.marginClick(p.point);
	};

	const key = (event: KeyboardEvent) => {
		if (event.key !== 'Escape' || !pressState) return;
		stopEv(event);
		cancel();
	};

	const press = (event: MouseEvent, host: boolean): boolean => {
		const node = edytor.node;
		const doc = node?.ownerDocument;
		const view = doc?.defaultView;
		if (
			!node ||
			!doc ||
			!view ||
			event.button !== 0 ||
			(event as PointerEvent).pointerType === 'touch'
		)
			return false;
		end();
		const box = boxOf(node);
		const mod = edytor.keymap.isMac ? event.metaKey : event.ctrlKey;
		const add = event.shiftKey || mod;
		const before = edytor.selection.value;
		const { clientX, clientY, shiftKey, altKey, metaKey, ctrlKey } = event;
		if (event.type === 'mousedown') event.preventDefault();
		const stop = (e: Event) => e.preventDefault();
		const listening = new AbortController();
		const on = (t: EventTarget, type: string, fn: (e: never) => void) =>
			t.addEventListener(type, fn as EventListener, {
				capture: true,
				passive: type === 'scroll',
				signal: listening.signal
			});
		for (const type of ['pointermove', 'mousemove']) on(doc, type, moved);
		for (const type of ['pointerup', 'mouseup']) on(doc, type, released);
		on(doc, 'pointercancel', cancel);
		on(doc, 'mousedown', (e: MouseEvent) => e.button === 0 && e.preventDefault());
		on(doc, 'selectstart', stop);
		on(doc, 'dragstart', stop);
		on(doc, 'scroll', () => active && update());
		on(view, 'keydown', key);
		pressState = {
			x: clientX - box.left,
			y: clientY - box.top,
			point: { clientX, clientY, shiftKey, altKey, metaKey, ctrlKey },
			host,
			before,
			base: add && before.kind === 'blocks' ? before.ids : [],
			listening
		};
		pointer = { x: clientX, y: clientY };
		adding = add;
		return true;
	};

	return {
		get rect() {
			return boxRect;
		},
		get payload(): MarqueeBoxPayload | null {
			return boxRect && { rect: boxRect, count: ids.length, ids, adding };
		},
		press,
		destroy: end
	};
};
