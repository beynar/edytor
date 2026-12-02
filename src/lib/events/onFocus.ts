import { on } from 'svelte/events';
import type { Edytor } from '../edytor.svelte.js';
import {
	clearDomSelection,
	focusIn,
	getActiveElement,
	getDomSelection,
	getDomSelectionSnapshot
} from '../selection/domSelection.js';
import { getYIndex } from '../selection/selection.utils.js';
import { noSelection } from '../session/selection.js';
import { observeInternalDragSources } from './onDrop.js';

/** The DOM selection has an endpoint inside `node`. */
export const selectionIsInside = (node: HTMLElement) => {
	const sel = getDomSelection(node);
	return Boolean(
		sel?.anchorNode &&
		(node.contains(sel.anchorNode) || (sel.focusNode && node.contains(sel.focusNode)))
	);
};

/**
 * The editor takes the keys back: after a pointer gesture on its chrome (a
 * block drop, a column resize, a grip click no menu answers), a menu, panel,
 * toolbar or field of the chrome giving them back, or `edytor.focus()`. The
 * one way to focus the host from code: its host gets the
 * focus, without scrolling, as the editor's own focus (`focusin` restores
 * no cached caret and counts no gesture), so Mod+Z, Mod+Shift+Z and the
 * block-selection keys act at once, whatever the selection (a block
 * selection, or none: an undo giving back "no selection" keeps them). The
 * caret the browser parks for that focus (at the host's start) is drift,
 * never adopted, and the value is displayed over it: a key typed right
 * after lands at the selection, not at the host's start. The projector
 * stays the only DOM-selection writer. Nothing when the host already has
 * the focus (a kind's own control inside it does not), or the view is gone.
 */
export const takeKeys = (edytor: Edytor) => {
	const { node } = edytor;
	if (!node?.isConnected || edytor.destroyed || getActiveElement(node) === node) return;
	edytor.expectInternalFocus(node);
	edytor.projector.parked();
	edytor.selection.display();
};

const lonePresses = new WeakMap<Edytor, MouseEvent>();
/**
 * Whether `event` is the press of a primary `mousedown` no `pointerdown`
 * came before (WebKit's first press after a drag). Asked during the
 * event's dispatch, after the document's capture phase saw it: by a
 * listener the view's attach installs later (a plugin's `onEdytorAttached`)
 * or by an element's own (bubbling, target phase), such as the chrome in the
 * overlay, which starts from it as from a `pointerdown`.
 */
export const isLonePress = (edytor: Edytor, event: MouseEvent) => lonePresses.get(edytor) === event;

/**
 * Every press on `target` (`isLonePress`): its `pointerdown`, or the lone
 * `mousedown` standing for a missing one, never both for one press. For a
 * listener installed after the view's attach (a plugin's press outside its
 * menu). Answers the teardown.
 */
export const onPress = (
	edytor: Edytor,
	target: EventTarget,
	listener: (event: MouseEvent) => void,
	options?: boolean | AddEventListenerOptions
) => {
	const lone = (e: Event) => isLonePress(edytor, e as MouseEvent) && listener(e as MouseEvent);
	target.addEventListener('pointerdown', listener as EventListener, options);
	target.addEventListener('mousedown', lone, options);
	return () => {
		target.removeEventListener('pointerdown', listener as EventListener, options);
		target.removeEventListener('mousedown', lone, options);
	};
};

export const attachFocus = (edytor: Edytor, node: HTMLElement): (() => void)[] => {
	observeInternalDragSources(node.getRootNode());
	let lastDownAt = -Infinity;
	let compat = false;
	const doc = node.ownerDocument;
	const { pointer } = edytor.selection;

	const onDocPress = (e: MouseEvent) => {
		edytor.markUserGesture();
		edytor.lastUserGestureOutsideEditor = Boolean(
			e.target instanceof Node && !edytor.node?.contains(e.target)
		);
		const { target } = e;
		if (
			edytor.selection.value.kind !== 'blocks' ||
			!(target instanceof Node) ||
			edytor.node?.contains(target) ||
			edytor.overlay.layer?.contains(target) ||
			e.shiftKey ||
			e.metaKey ||
			e.ctrlKey
		)
			return;
		const el = target instanceof Element ? target : target.parentElement;
		if (!el?.closest('[data-edytor-keep-selection]')) edytor.selection.commit(noSelection);
	};
	const placing = (e: MouseEvent) => {
		if (pointer.ownPress(e)) return void (pointer.claimed = false);
		if (!pointer.marginPress(e) && !pointer.belowPress(e)) pointer.chromePress(e);
	};
	const inside = (e: MouseEvent) => {
		edytor.composition.abandon();
		lastDownAt = e.timeStamp;
		if (pointer.claimed || pointer.ownPress(e)) return;
		edytor.projector.pressed();
		pointer.capture(e);
		edytor.selection.clearInlineBlockSelection();
		pointer.collapseBlocksAt(e);
	};

	return [
		on(
			doc,
			'pointerdown',
			(e: PointerEvent) => {
				if (e.isPrimary) compat = true;
				lonePresses.delete(edytor);
				onDocPress(e);
			},
			{ capture: true }
		),
		on(
			doc,
			'mousedown',
			(e: MouseEvent) => {
				const press = !compat && e.isTrusted && e.button === 0;
				compat = false;
				if (!press) return void lonePresses.delete(edytor);
				lonePresses.set(edytor, e);
				onDocPress(e);
			},
			{ capture: true }
		),
		on(node, 'pointerdown', placing, { capture: true }),
		on(
			node,
			'mousedown',
			(e: MouseEvent) => (isLonePress(edytor, e) ? placing(e) : pointer.marginMouse(e)),
			{ capture: true }
		),
		onPress(edytor, node, inside),
		on(node, 'pointerup', (e: PointerEvent) => {
			edytor.markUserGesture();
			pointer.restoreAtomRange(e);
		}),
		on(doc, 'pointerup', () => {
			edytor.markUserGesture();
			pointer.release();
		}),
		on(doc, 'pointercancel', () => pointer.release()),
		on(doc, 'pointermove', (e: PointerEvent) => {
			if (e.buttons === 0 && edytor.selection.dragging) pointer.release();
		}),
		on(node, 'focusin', (e: FocusEvent) => {
			edytor.lastUserGestureOutsideEditor = false;
			if (edytor.consumeInternalFocus()) return;
			const fromInside = e.relatedTarget instanceof Node && node.contains(e.relatedTarget);
			if (!fromInside) {
				edytor.markUserGesture();
				edytor.projector.pressed();
			}
			if (
				edytor.readonly ||
				e.target !== node ||
				fromInside ||
				e.timeStamp - lastDownAt < 250 ||
				!edytor.selection.projection.start
			)
				return;
			queueMicrotask(() => {
				if (getActiveElement(node) !== node) return;
				const dom = getDomSelectionSnapshot(node);
				const { anchorNode, focusNode } = dom ?? {};
				const text = anchorNode && edytor.selection.getTextOfNode(anchorNode);
				const own =
					text &&
					focusNode &&
					node.contains(anchorNode) &&
					node.contains(focusNode) &&
					edytor.selection.getTextOfNode(focusNode) &&
					!(
						dom!.isCollapsed &&
						text === edytor.root?.firstEditableText &&
						getYIndex(text, anchorNode, dom!.anchorOffset) === 0
					);
				if (own) edytor.selection.applySelectionSnapshot(dom);
				else edytor.selection.select(edytor.selection.value);
			});
		}),
		on(node, 'focusout', (e: FocusEvent) => {
			if (e.relatedTarget instanceof Node && node.contains(e.relatedTarget)) return;
			if (e.relatedTarget instanceof Node) {
				edytor.markUserGesture();
				edytor.lastUserGestureOutsideEditor = true;
			}
			edytor.composition.abandon();
			setTimeout(() => !focusIn(node) && selectionIsInside(node) && clearDomSelection(node));
		}),
		() => void lonePresses.delete(edytor)
	];
};
