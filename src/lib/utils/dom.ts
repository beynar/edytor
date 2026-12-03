export const BLOCK_SEL = '[data-edytor-block="true"]';
export const rect = (el: Element) => el.getBoundingClientRect();
export const styleOf = (el: Element) => el.ownerDocument.defaultView?.getComputedStyle(el);
export const setAttr = (el: Element, k: string, v: string | undefined | null) =>
	v == null ? el.removeAttribute(k) : el.setAttribute(k, v);
export const stopEv = (e: Event) => {
	e.preventDefault();
	e.stopPropagation();
};
export const mkEl = <K extends keyof HTMLElementTagNameMap = 'div'>(
	doc: Document,
	tag: K = 'div' as K,
	css?: string,
	attrs?: Record<string, string>
): HTMLElementTagNameMap[K] => {
	const el = doc.createElement(tag);
	if (css) el.style.cssText = css;
	if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
	return el;
};
