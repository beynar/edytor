export const BLOCK_SEL = '[data-edytor-block="true"]';
export const rect = (el: Element) => el.getBoundingClientRect();
export const styleOf = (el: Element) => el.ownerDocument.defaultView?.getComputedStyle(el);
export const stopEv = (e: Event) => {
	e.preventDefault();
	e.stopPropagation();
};
