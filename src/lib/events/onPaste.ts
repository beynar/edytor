import type { Edytor } from '../edytor.svelte.js';
import { vetoable } from '$lib/utils.js';
import { readEdytorClipboardFragment } from '$lib/clipboard/clipboard.js';
import {
	flowOfFragment,
	flowOfMarkdown,
	pasteFlow
} from '$lib/clipboard/insertClipboardFragment.js';
import { inCodeLines } from '$lib/session/inputRules.js';
import { flowOfHtml } from '$lib/clipboard/htmlFlow.js';
import { getDomSelectionSnapshot } from '$lib/selection/domSelection.js';
import { getYIndex } from '$lib/selection/selection.utils.js';
import { runOccurrence } from './onBeforeInput.js';
import { firstUriListEntry } from './dataTransferPayload.js';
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
	const dom = getDomSelectionSnapshot(edytor.node);
	const node = dom?.isCollapsed && dom.anchorNode;
	if (!dom || !node || !edytor.node?.contains(node)) return;
	const text = edytor.selection.getTextOfNode(node, dom.anchorOffset);
	for (let b = text?.parent; b; b = b.parent) if (selectedBlocks.has(b)) return;
	if (text) edytor.selection.selectText(text, getYIndex(text, node, dom.anchorOffset));
};

export async function onPaste(this: Edytor, e: ClipboardEvent) {
	if (this.readonly || this.selection.voidField || ownsEvent(this.node, e) || this.isComposing)
		return;
	syncCaretForPaste(this);
	const data = e.clipboardData;
	const plain = data?.getData('text/plain') ?? '';
	let flow = null;
	if (!(shiftPaste && plain)) {
		const fragment = readEdytorClipboardFragment(data);
		if (!fragment) {
			const claimed = (first: boolean) => (p: (typeof this.plugins)[number]) =>
				!!p.pasteFirst === first && vetoable((prevent) => p.onPaste?.({ prevent, e }));
			const stop = () => e.preventDefault();
			if (this.dispatcher.intercept(claimed(true), stop) || this.dispatcher.intercept(claimed(false), stop))
				return;
			if (data?.files?.length) return e.preventDefault();
		}
		const start = this.idToBlock.get(this.selection.projection.start?.block ?? '');
		flow = fragment
			? flowOfFragment(fragment)
			: (flowOfHtml(this, data?.getData('text/html')) ??
				(start && inCodeLines(this, start) ? null : flowOfMarkdown(this, plain)));
	}
	if (!flow && !plain && !firstUriListEntry(data?.getData('text/uri-list'))) return;
	e.preventDefault();
	return flow
		? this.dispatcher.run('insertFromPaste', () => pasteFlow(this, flow))
		: runOccurrence(this, { inputType: 'insertFromPaste', data: plain, dataTransfer: data, cancelable: true });
}
