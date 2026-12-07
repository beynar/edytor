export const BLOCK_SEL = '[data-edytor-block="true"]';
export const rect = (el: Element) => el.getBoundingClientRect();
export const styleOf = (el: Element) => el.ownerDocument.defaultView?.getComputedStyle(el);
export const stopEv = (e: Event) => {
	e.preventDefault();
	e.stopPropagation();
};
export const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
export const elOf = (t: EventTarget | null | undefined): Element | null =>
	typeof Element !== 'undefined' && t instanceof Node
		? t instanceof Element
			? t
			: t.parentElement
		: null;
type SelectorHost = {
	closest(s: string): Element | null;
	matches(s: string): boolean;
	querySelectorAll(s: string): NodeListOf<Element>;
};

export const closest = <T extends Element = HTMLElement>(
	t: EventTarget | null | undefined,
	sel: string
): T | null => ((elOf(t) as SelectorHost | null)?.closest(sel) as T | null) ?? null;
export const selfAndAll = (el: Element, sel: string): Element[] => {
	const host = el as SelectorHost;
	return [...(host.matches(sel) ? [el] : []), ...host.querySelectorAll(sel)];
};
export const hasMod = (
	e: { metaKey: boolean; ctrlKey: boolean; altKey?: boolean; shiftKey?: boolean },
	shift = false
) => e.metaKey || e.ctrlKey || !!e.altKey || (shift && !!e.shiftKey);
export const uaMatches = (yes: RegExp, no?: RegExp) => {
	const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
	return yes.test(ua) && (!no || !no.test(ua));
};

/** Shared pointer-drag session with capture, pointercancel/lostpointercapture, Escape cancel, and idempotent finish. */
export const startDrag = (
	el: HTMLElement,
	e: PointerEvent,
	onMove: (me: PointerEvent) => void,
	onEnd: (commit: boolean) => void
): (() => void) => {
	const win = el.ownerDocument.defaultView;
	if (!win) return () => {};
	let done = false;
	try {
		el.setPointerCapture?.(e.pointerId);
	} catch {
		// Synthetic PointerEvent without an active pointer (e.g. jsdom)
	}
	const samePtr = (ev: Event) => (ev as PointerEvent).pointerId === e.pointerId;
	const evs: [string, EventListener][] = [
		['pointermove', (ev) => samePtr(ev) && onMove(ev as PointerEvent)],
		['pointerup', (ev) => samePtr(ev) && finish(true)],
		['pointercancel', (ev) => samePtr(ev) && finish(false)],
		[
			'keydown',
			(ev) => {
				if ((ev as KeyboardEvent).key === 'Escape') {
					ev.preventDefault();
					finish(false);
				}
			}
		]
	];
	const cancel = () => finish(false);
	const toggle = (on: boolean) => {
		const m = on ? 'addEventListener' : 'removeEventListener';
		for (const [k, h] of evs) win[m](k, h, true);
		el[m]('lostpointercapture', cancel);
	};
	const finish = (commit: boolean) => {
		if (done) return;
		done = true;
		toggle(false);
		try {
			if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture?.(e.pointerId);
		} catch {
			// Ignore
		}
		onEnd(commit);
	};
	toggle(true);
	return cancel;
};

/** Observe `el` resizes coalesced to at most one callback per animation frame. */
export const observeResize = (el: Element, fn: () => void): (() => void) => {
	if (typeof ResizeObserver === 'undefined') return () => {};
	const win = el.ownerDocument.defaultView;
	let raf: number | null = null;
	const ro = new ResizeObserver(() => {
		if (raf !== null) return;
		if (win?.requestAnimationFrame) {
			raf = win.requestAnimationFrame(() => {
				raf = null;
				fn();
			});
		} else {
			fn();
		}
	});
	ro.observe(el);
	return () => {
		if (raf !== null) win?.cancelAnimationFrame?.(raf);
		raf = null;
		ro.disconnect();
	};
};
