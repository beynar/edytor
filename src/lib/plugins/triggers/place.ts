import type { Edytor } from '$lib/edytor.svelte.js';
import { rect as boxOf } from '$lib/utils/dom.js';

export const caretRect = (edytor: Edytor): DOMRect | undefined => {
	const editor = edytor.node;
	if (!editor) return undefined;
	const selection = editor.ownerDocument.getSelection();
	let r: DOMRect | undefined;
	if (selection?.rangeCount && editor.contains(selection.anchorNode)) {
		const range = selection.getRangeAt(0).cloneRange();
		range.collapse(false);
		r = range.getBoundingClientRect();
	}
	if (!r || (!r.width && !r.height)) {
		const n = edytor.selection.textRange().startText?.node;
		r = n && boxOf(n);
	}
	return r ?? boxOf(editor);
};
