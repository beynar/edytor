export const isElementNode = (node?: Node | null): node is Element => node?.nodeType === 1;
export const isTextNode = (node?: Node | null): node is Text => node?.nodeType === 3;
export const parentOf = (n?: Node | null) => n?.parentNode ?? null;
export const kidsOf = (n: Node) => n.childNodes;
export const firstOf = (n?: Node | null) => n?.firstChild ?? null;
export const textOfNode = (n: Node) => n.textContent ?? '';
export const defPrev = (e: Event) => e.defaultPrevented;
export const focusNoScroll = (el: HTMLElement) => el.focus({ preventScroll: true });
export const BLOCK_SEL = '[data-edytor-block="true"]';
export const contains = <N extends Node>(
	host: Node | null | undefined,
	node: N | null | undefined
): node is N => !!node && !!host?.contains(node);
export const closestAttr = (el: Element | null | undefined, attr: string) =>
	el?.closest<HTMLElement>(`[${attr}]`) ?? null;
export const docOf = (n: Node) => n.ownerDocument!;
export const qs = <T extends Element = HTMLElement>(
	el: ParentNode | null | undefined,
	sel: string
): T | null => el?.querySelector<T>(sel) ?? null;
export const cmpPos = (a: Node, b: Node) => a.compareDocumentPosition(b);
export const rect = (el: Element) => el.getBoundingClientRect();
const noop = () => {};
const winOf = (n: Node) => docOf(n).defaultView;
export const styleOf = (el: Element) => winOf(el)?.getComputedStyle?.(el);
export const prevent = (e: Event) => e.preventDefault();
export const stopEv = (e: Event) => (prevent(e), e.stopPropagation());
export const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
export const elOf = (t: EventTarget | null | undefined): Element | null =>
	globalThis.Node && t instanceof Node ? (isElementNode(t) ? t : t.parentElement) : null;
export const closest = <T extends Element = HTMLElement>(
	t: EventTarget | null | undefined,
	sel: string
): T | null => elOf(t)?.closest<T>(sel) ?? null;
export const selfAndAll = (el: Element, sel: string): Element[] => [
	...(el.matches(sel) ? [el] : []),
	...el.querySelectorAll(sel)
];
export const hasMod = (
	e: { metaKey: boolean; ctrlKey: boolean; altKey?: boolean; shiftKey?: boolean },
	shift?: boolean
) => !!(e.metaKey || e.ctrlKey || e.altKey || (shift && e.shiftKey));
export const uaMatches = (yes: RegExp, no?: RegExp) => {
	const ua = globalThis.navigator?.userAgent ?? '';
	return yes.test(ua) && !no?.test(ua);
};

/** Shared pointer-drag session with capture, pointercancel/lostpointercapture, Escape cancel, and idempotent finish. */
export const startDrag = (
	el: HTMLElement,
	e: PointerEvent,
	onMove: (me: PointerEvent) => void,
	onEnd: (commit: boolean) => void
): (() => void) => {
	const win = winOf(el);
	if (!win) return noop;
	let done: boolean | undefined;
	const pid = e.pointerId,
		cancel = () => finish(false),
		onEv = (ev: Event) => {
			const t = ev.type;
			if (t === 'keydown') (ev as KeyboardEvent).key === 'Escape' && (prevent(ev), cancel());
			else if ((ev as PointerEvent).pointerId === pid)
				t === 'pointermove' ? onMove(ev as PointerEvent) : finish(t === 'pointerup');
		},
		toggle = (on?: boolean) => {
			const m = (on ? 'add' : 'remove') + 'EventListener';
			for (const k of ['pointermove', 'pointerup', 'pointercancel', 'keydown'])
				(win as unknown as Record<string, (...a: unknown[]) => void>)[m]!(k, onEv, true);
			(el as unknown as Record<string, (...a: unknown[]) => void>)[m]!(
				'lostpointercapture',
				cancel
			);
			try {
				(el as unknown as Record<string, ((id: number) => void) | undefined>)[
					(on ? 'set' : 'release') + 'PointerCapture'
				]?.(pid);
			} catch {
				/* synthetic pointer */
			}
		},
		finish = (commit: boolean) => {
			if (done) return;
			done = true;
			toggle();
			onEnd(commit);
		};
	toggle(true);
	return cancel;
};

/** Observe `el` resizes coalesced to at most one callback per animation frame. */
export const observeResize = (el: Element, fn: () => void): (() => void) => {
	const RO = globalThis.ResizeObserver;
	if (!RO) return noop;
	const win = winOf(el);
	let raf = 0;
	const ro = new RO(() => {
		if (raf) return;
		if (!win?.requestAnimationFrame) return fn();
		raf = -1;
		const id = win.requestAnimationFrame(() => ((raf = 0), fn()));
		if (raf < 0) raf = id;
	});
	ro.observe(el);
	return () => {
		if (raf > 0) win?.cancelAnimationFrame?.(raf);
		raf = 0;
		ro.disconnect();
	};
};
