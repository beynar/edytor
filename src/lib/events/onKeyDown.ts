import type { Edytor } from '$lib/edytor.svelte.js';
import {
	isNativeInteractiveEvent,
	isNativeTextControl,
	isNativeTextControlEvent,
	ownsEvent
} from './nativeInteractiveControl.js';
import { replaceSelectedAtom } from '$lib/session/bindings.js';
import { admitKeyAttempt, isTrailingSoftBreakBackward } from './onBeforeInput.js';
import { INTENTS, intentSnapshot, keyIntentOf, targetless } from '$lib/session/attempt.js';
import { selectionIsInside } from './onFocus.js';

const hasMod = (e: KeyboardEvent) => e.metaKey || e.ctrlKey || e.altKey;
const preventNativeDel = (e: KeyboardEvent) =>
	isNativeInteractiveEvent(e) &&
	!isNativeTextControlEvent(e) &&
	/^(backspace|delete)$/i.test(e.key);
const isPrintable = (e: KeyboardEvent) => !hasMod(e) && e.key.length === 1;

const isEventFromEditor = (edytor: Edytor, e: KeyboardEvent) => {
	const { node, selection } = edytor;
	if (!node) return true;
	const active = node.ownerDocument.activeElement;
	if (active instanceof HTMLElement && !node.contains(active) && isNativeTextControl(active))
		return false;
	const focused =
		active === node.ownerDocument.body || (active instanceof Node && node.contains(active));
	return (
		(focused &&
			Boolean(
				selection.selectedBlocks.size ||
					selection.selectedInlineBlock.size ||
					((e.metaKey || e.ctrlKey) && selection.textRange().startText?.node)
			)) ||
		e.composedPath().includes(node) ||
		(e.target instanceof Node && node.contains(e.target)) ||
		selectionIsInside(node)
	);
};

const fallbackOf = (edytor: Edytor, e: KeyboardEvent) => {
	const intent = keyIntentOf(e.key, e.shiftKey);
	const dir = intent && INTENTS[intent]!.dir;
	const { isCollapsed, isAtStartOfBlock, isAtStartOfText, isAtEndOfBlock, isAtEndOfText } =
		edytor.selection.projection;
	const back = dir === 'back';
	const atBlockEdge = back ? isAtStartOfBlock : isAtEndOfBlock;
	if (hasMod(e)) return dir && isCollapsed && !e.shiftKey && atBlockEdge ? intent : null;
	if (!dir) return intent;
	return !isCollapsed ||
		atBlockEdge ||
		(back ? isAtStartOfText : isAtEndOfText) ||
		(back && isTrailingSoftBreakBackward(intentSnapshot(edytor, intent!)))
		? intent
		: null;
};

export function onKeyDown(this: Edytor, e: KeyboardEvent) {
	this.keymap.offered = this.attempts.ran = null;
	if (e.defaultPrevented || !isEventFromEditor(this, e)) return;
	if (ownsEvent(this.node, e)) {
		if (preventNativeDel(e)) e.preventDefault();
		return;
	}
	if (this.readonly) {
		if (
			/^(.|backspace|delete|enter|tab)$/i.test(e.key) &&
			!((e.metaKey || e.ctrlKey) && /^[acf]$/i.test(e.key)) &&
			!isNativeTextControlEvent(e)
		)
			e.preventDefault();
		return;
	}
	if (this.selection.voidField) return;
	if (isNativeInteractiveEvent(e) && !this.selection.selectedBlocks.size) {
		if (preventNativeDel(e)) e.preventDefault();
		return;
	}
	if (this.composition.keydown(e)) return;
	if (this.projector.unobserved()) this.selection.onSelectionChange();
	const keyed =
		e.isComposing || hasMod(e)
			? null
			: (keyIntentOf(e.key, e.shiftKey) ?? (isPrintable(e) ? 'insertText' : null));
	const refused = keyed !== null && targetless(this, keyed);
	this.markUserGesture();
	if (refused) {
		e.preventDefault();
		this.dispatcher.record({ operation: keyed, status: 'refused' });
		this.projector.parked();
		return;
	}
	if (
		!/^(Alt|Control|Meta|Shift)$/.test(e.key) &&
		hasMod(e) &&
		this.selection.projection.isCollapsed &&
		!isNativeInteractiveEvent(e)
	)
		this.selection.onSelectionChange();
	this.dispatcher.scope(() => {
		if (this.keymap.handle(e) || e.defaultPrevented) return;
		if (isPrintable(e) && replaceSelectedAtom(this, e.key)) {
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		const fb = fallbackOf(this, e);
		if (fb) admitKeyAttempt(this, fb);
		else if (isPrintable(e) && this.selection.selectedBlocks.size > 0)
			admitKeyAttempt(this, 'insertText', e.key);
	});
}
