import type { Edytor } from '$lib/edytor.svelte.js';
import type { SelectionValue } from '$lib/session/selection.js';
import { blockSelection, noSelection } from '$lib/session/selection.js';
import type { MarginPoint } from '$lib/selection/pointer.svelte.js';
import { takeKeys } from '$lib/events/onFocus.js';
import { scrollAncestors } from '$lib/dnd/core.js';
import { rect as boxOf, stopEv } from '$lib/utils/dom.js';
import { sameItems } from '$lib/utils/json.js';
import { marqueeBlocks } from './marquee.js';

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

const scrollerOf = (node: HTMLElement): Element | null =>
	scrollAncestors(node.parentElement, 'y').find((el) => el.scrollHeight > el.clientHeight) ?? null;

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
		const x = box.left + p.x;
		const y = box.top + p.y;
		const { x: px, y: py } = pointer;
		const left = Math.min(x, px);
		const top = Math.min(y, py);
		const w = Math.max(1, Math.abs(px - x));
		const h = Math.max(1, Math.abs(py - y));
		const base = new Set(p.base);
		const next = [
			...p.base,
			...marqueeBlocks(edytor, { left, top, right: left + w, bottom: top + h }).flatMap((b) =>
				base.has(b.id) ? [] : [b.id]
			)
		];
		boxRect = new DOMRectReadOnly(left, top, w, h);
		if (!sameItems(next, ids)) {
			ids = next;
			edytor.selection.select(next.length ? blockSelection(next) : noSelection);
		}
		edytor.overlay.invalidate();
	};

	const step = (view: Window): number => {
		const box = scroller && boxOf(scroller);
		const top = Math.max(box?.top ?? 0, 0);
		const bottom = Math.min(box?.bottom ?? view.innerHeight, view.innerHeight);
		const y = pointer.y;
		const near = (d: number) => Math.ceil(SPEED * Math.min(1, (EDGE - d) / EDGE));
		return y < top + EDGE ? -near(y - top) : y > bottom - EDGE ? near(bottom - y) : 0;
	};

	const autoScroll = () => {
		const view = edytor.node?.ownerDocument.defaultView;
		if (frame !== null || !active || !view?.requestAnimationFrame || !step(view)) return;
		frame = view.requestAnimationFrame(() => {
			frame = null;
			const by = active ? step(view) : 0;
			const target = by ? (scroller ?? view.document.scrollingElement) : null;
			if (!target) return;
			const before = target.scrollTop;
			target.scrollTop += by;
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
		for (const [type, fn] of [
			['pointermove', moved],
			['mousemove', moved],
			['pointerup', released],
			['mouseup', released],
			['pointercancel', cancel],
			['mousedown', (e: MouseEvent) => e.button === 0 && e.preventDefault()],
			['selectstart', stop],
			['dragstart', stop],
			['scroll', () => active && update()]
		] as [string, (e: never) => void][])
			on(doc, type, fn);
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
