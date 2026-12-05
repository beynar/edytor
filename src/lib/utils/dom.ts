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
