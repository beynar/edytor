import type { Edytor } from '../edytor.svelte.js';
import { vetoable } from '$lib/utils.js';
import { pasteFlow } from '$lib/clipboard/insertClipboardFragment.js';
import { collapsedDomPoint } from '$lib/selection/selection.utils.js';
import { runOccurrence } from './onBeforeInput.js';
import { transferFlow } from './beforeInputCommands.js';
import { ownsEvent } from './nativeInteractiveControl.js';

let shiftPaste = false;
if (typeof document !== 'undefined') {
	const track = (e: Event) => (shiftPaste = (e as KeyboardEvent).shiftKey === true);
	document.addEventListener('keydown', track, true);
	document.addEventListener('keyup', track, true);
	window.addEventListener('blur', track);
}

const syncCaretForPaste = (edytor: Edytor) => {
	const { selectedBlocks } = edytor.selection;
	if (!selectedBlocks.size || edytor.selection.placedOver !== edytor.selection.value) return;
	const pt = collapsedDomPoint(edytor, 'y');
	if (!pt) return;
	for (let b: typeof pt.text.parent | undefined = pt.text.parent; b; b = b.parent)
		if (selectedBlocks.has(b)) return;
	edytor.selection.selectText(pt.text, pt.offset);
};

/**
 * A paste: the browser's in a readonly view, a void's field, a kind's own
 * control (a field bound to `block.data`, a nested editable island:
 * `ownsEvent` — inserting the fragment at the model selection would write
 * the document AND cancel its paste) or under a live composition (its
 * preview owns the write path: the browser pastes, the observer reconciles
 * it after the end, as PM input.ts:656-660). Else, unless Shift asks for
 * plain text: an Edytor fragment; what an extension's `onPaste` claims (the
 * `pasteFirst` ones first, then list order); a
 * file nothing claimed inserts nothing (the Files → image seam), never its
 * name; external HTML (HTML that carries nothing falls through); markdown
 * text as its blocks (`paste.markdown`), except in a code block's lines.
 * The plain text (or a URI) left is the paste occurrence's.
 */
export async function onPaste(this: Edytor, e: ClipboardEvent) {
	if (this.readonly || this.selection.voidField || ownsEvent(this.node, e) || this.isComposing)
		return;
	syncCaretForPaste(this);
	const data = e.clipboardData;
	const res = transferFlow(this, data, !(shiftPaste && data?.getData('text/plain')), () => {
		const claimed = (first: boolean) => (p: (typeof this.plugins)[number]) =>
			!!p.pasteFirst === first && vetoable((prevent) => p.onPaste?.({ prevent, e }));
		const stop = () => e.preventDefault();
		if (
			this.dispatcher.intercept(claimed(true), stop) ||
			this.dispatcher.intercept(claimed(false), stop)
		)
			return true;
		if (data?.files?.length) return (e.preventDefault(), true);
		return false;
	});
	if (!res || (!res.flow && !res.plain && !res.uri)) return;
	e.preventDefault();
	return res.flow
		? this.dispatcher.run('insertFromPaste', () => pasteFlow(this, res.flow!))
		: runOccurrence(this, {
				inputType: 'insertFromPaste',
				data: res.plain,
				dataTransfer: data,
				cancelable: true
			});
}
