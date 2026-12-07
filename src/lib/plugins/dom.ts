/** Batch `setAttribute` calls on plugin-mounted DOM nodes. */
export const setAttrs = (el: Element, attrs: Record<string, string>): void => {
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
};
