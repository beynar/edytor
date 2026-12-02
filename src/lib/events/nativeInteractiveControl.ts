const TEXT_SEL = 'input,textarea';
const ACTIVE_SEL = `${TEXT_SEL},select,button`;
const INTERACTIVE_SEL = `${ACTIVE_SEL},a[href]`;
const CHROME_SEL = `${ACTIVE_SEL},[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="menuitem"],[role="tab"],[role="option"],[role="slider"],[role="textbox"],[role="combobox"],[tabindex]:not([tabindex^="-"]),[data-edytor-control]`;
const EDITABLE_SEL = '[contenteditable]:not([contenteditable="false" i])';

const elOf = (t: EventTarget | null) =>
	typeof Element !== 'undefined' && t instanceof Node
		? t instanceof Element
			? t
			: t.parentElement
		: null;
const closest = (t: EventTarget | null, sel: string) => elOf(t)?.closest(sel) ?? null;

const inEvent = (e: Event, sel: string) => {
	for (const t of e.composedPath()) {
		const c = closest(t, sel);
		if (c) return c;
	}
	const t = elOf(e.target);
	const a = (t?.ownerDocument ?? globalThis.document)?.activeElement;
	return a && (!t || a === t || a.contains(t) || t.contains(a))
		? closest(a, sel === INTERACTIVE_SEL ? ACTIVE_SEL : sel)
		: null;
};

export const isNativeInteractiveControl = (t: EventTarget | null) => Boolean(closest(t, INTERACTIVE_SEL));
export const isNativeInteractiveEvent = (e: Event) => Boolean(inEvent(e, INTERACTIVE_SEL));
export const isNativeTextControl = (t: EventTarget | null) => Boolean(closest(t, TEXT_SEL));
export const isNativeTextControlEvent = (e: Event) => Boolean(inEvent(e, TEXT_SEL));

const chromeControl = (
	root: Element | null | undefined,
	target: EventTarget | null,
	sel = CHROME_SEL
) => {
	const c = closest(target, sel);
	return c && root && c !== root && root.contains(c) && !c.closest('[data-edytor-text],[data-edytor-inline-block]')
		? c
		: null;
};

export const ownsPress = (root: Element | null | undefined, event: Event) =>
	Boolean(chromeControl(root, event.target, `${CHROME_SEL},[data-edytor-keep-selection],a[href]`));

export const isKindControl = (root: Element | null | undefined, target: EventTarget | null) => {
	const ed = closest(target, EDITABLE_SEL);
	const c =
		closest(target, ACTIVE_SEL) ??
		chromeControl(root, target) ??
		(ed?.hasAttribute('data-edytor-text') ? null : ed);
	return Boolean(c && root && c !== root && root.contains(c));
};

export const ownsEvent = (root: Element | null | undefined, event: Event) =>
	event.composedPath().some((t) => isKindControl(root, t));

export const isControlEvent = (root: Element | null | undefined, event: Event) =>
	isNativeInteractiveEvent(event) || ownsEvent(root, event);

export const isOwnPoint = (root: Element | null | undefined, node: Node | null | undefined) =>
	Boolean(node && root?.contains(node) && !isKindControl(root, node));
