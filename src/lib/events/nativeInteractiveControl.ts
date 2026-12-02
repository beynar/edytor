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

export const isNativeInteractiveControl = (t: EventTarget | null) =>
	Boolean(closest(t, INTERACTIVE_SEL));
export const isNativeInteractiveEvent = (e: Event) => Boolean(inEvent(e, INTERACTIVE_SEL));
export const isNativeTextControl = (t: EventTarget | null) => Boolean(closest(t, TEXT_SEL));
export const isNativeTextControlEvent = (e: Event) => Boolean(inEvent(e, TEXT_SEL));

/**
 * The control of a block's chrome holding `target` inside the host, by
 * `selector`: never the host, nor an element inside the editor's text or an
 * inline atom (a link mark, a mention: the text's own presses).
 */
const chromeControl = (
	root: Element | null | undefined,
	target: EventTarget | null,
	sel = CHROME_SEL
) => {
	const c = closest(target, sel);
	return c &&
		root &&
		c !== root &&
		root.contains(c) &&
		!c.closest('[data-edytor-text],[data-edytor-inline-block]')
		? c
		: null;
};

/**
 * Whether a press inside the host, and its whole gesture (its clicks and
 * multi-clicks, its `selectstart`, its drag), is its target's own
 * (`sel.press.void`): a control of a block's chrome, a link there (a
 * bookmark's card, a file's row: its click opens it), or an element that
 * keeps the selection (`data-edytor-keep-selection`). The one rule every
 * press handler asks.
 */
export const ownsPress = (root: Element | null | undefined, event: Event) =>
	Boolean(chromeControl(root, event.target, `${CHROME_SEL},[data-edytor-keep-selection],a[href]`));

/**
 * A kind's own control: a form control (`input` of any type, `textarea`,
 * `select`, `button`), a control of a block's chrome (an interactive role,
 * a focusable element, `data-edytor-control`) or a nested editable island inside the host (a plugin
 * chrome editor, an embedded code field: it owns its input and composition
 * lifecycle), never the root nor the editor's own text elements (they carry
 * their own `contentEditable="true"`). It owns its focus, selection and
 * events; the projector never writes the editor's caret over it, and the
 * editor never snapshots it nor commits its composition text.
 */
export const isKindControl = (root: Element | null | undefined, target: EventTarget | null) => {
	const ed = closest(target, EDITABLE_SEL);
	const c =
		closest(target, ACTIVE_SEL) ??
		chromeControl(root, target) ??
		(ed?.hasAttribute('data-edytor-text') ? null : ed);
	return Boolean(c && root && c !== root && root.contains(c));
};

/**
 * The one rule for a kind's markup: an event with a kind's own
 * control on its composed path is the control's. Its keys, `beforeinput`,
 * paste, copy, cut, drops and selection gestures pass the editor untouched,
 * whatever the control's type and whatever the editor's selection (a block or
 * atom selection included: Backspace there never deletes the selected
 * blocks). `onKeyDown`, `onBeforeInput`, `onPaste`, `copySelection` and
 * `onDrop` all ask this.
 */
export const ownsEvent = (root: Element | null | undefined, event: Event) =>
	event.composedPath().some((t) => isKindControl(root, t));

/**
 * An event of a native control anywhere (a link, the chrome's buttons beside
 * the host) or of a kind's own: never the view's own composition or input.
 */
export const isControlEvent = (root: Element | null | undefined, event: Event) =>
	isNativeInteractiveEvent(event) || ownsEvent(root, event);

/** A DOM point of the view's own: inside the host and in no kind's own control. */
export const isOwnPoint = (root: Element | null | undefined, node: Node | null | undefined) =>
	Boolean(node && root?.contains(node) && !isKindControl(root, node));
