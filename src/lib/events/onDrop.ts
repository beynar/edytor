import type { Edytor } from '$lib/edytor.svelte.js';
import { isNativeInteractiveControl, ownsEvent } from './nativeInteractiveControl.js';
import { runOccurrence } from './onBeforeInput.js';
import {
	createEdytorClipboardFragment,
	writeEdytorClipboardData
} from '$lib/clipboard/clipboard.js';
import { endTextDrag, startTextDrag, textDragOf } from '$lib/clipboard/moveText.js';
import { caretAtPoint, getDomSelection } from '$lib/selection/domSelection.js';
import { viewUploads } from '$lib/session/uploads.js';
import type { DropAt } from '$lib/session/attempt.js';

const ACCEPTED = ['Files', 'text/html', 'text/plain', 'text/uri-list'];
export const EDYTOR_BLOCK_DRAG_MIME = 'application/x-edytor-block-id';

let internalDragSource: Node | null = null;
const observedDragRoots = new WeakSet<Node>();

export const observeInternalDragSources = (rootNode: Node | null | undefined) => {
	if (!rootNode || observedDragRoots.has(rootNode)) return;
	observedDragRoots.add(rootNode);
	rootNode.addEventListener(
		'dragstart',
		(e) => (internalDragSource = e.target instanceof Node ? e.target : null),
		true
	);
	rootNode.addEventListener('dragend', () => (internalDragSource = null), true);
};

const fromHost = (root: Element) => internalDragSource !== null && root.contains(internalDragSource);
const typesOf = (dt: DataTransfer | null) => Array.from(dt?.types ?? []);

export const onTextDragStart = (edytor: Edytor, e: DragEvent) => {
	endTextDrag(edytor);
	const root = edytor.node;
	const { value } = edytor.selection;
	if (!root || ownsEvent(root, e) || value.kind !== 'text' || edytor.selection.projection.isCollapsed || edytor.isComposing)
		return;
	const sel = getDomSelection(root);
	let inSel = false;
	if (sel?.rangeCount && e.target instanceof Node)
		try {
			inSel = sel.getRangeAt(0).intersectsNode(e.target);
		} catch {}
	if (!inSel) return;
	const fragment = createEdytorClipboardFragment(edytor);
	if (!fragment) return;
	writeEdytorClipboardData(e.dataTransfer, fragment, edytor);
	if (e.dataTransfer) e.dataTransfer.effectAllowed = edytor.readonly ? 'copy' : 'copyMove';
	startTextDrag(edytor, { range: value, fragment });
	edytor.selection.pointer.release();
};

export const onTextDragEnd = (edytor: Edytor) => endTextDrag(edytor);

const insertFromDrop = (edytor: Edytor, root: Element, e: DragEvent, placement: DropAt | null = null) => {
	const at = caretAtPoint(root.ownerDocument, e.clientX, e.clientY);
	const pt =
		at &&
		new StaticRange({
			startContainer: at.node,
			startOffset: at.offset,
			endContainer: at.node,
			endOffset: at.offset
		});
	return runOccurrence(edytor, {
		inputType: 'insertFromDrop',
		dataTransfer: e.dataTransfer,
		declared: pt && root.contains(pt.startContainer) ? pt : null,
		placement,
		cancelable: true
	});
};

export const preventUnsupportedDrop = (e: DragEvent, edytor: Edytor) => {
	const root = e.currentTarget as Element;
	const types = typesOf(e.dataTransfer);
	const over = e.type === 'dragover';
	if (textDragOf(edytor) !== undefined && !types.includes(EDYTOR_BLOCK_DRAG_MIME) && fromHost(root)) {
		const takes =
			!edytor.readonly &&
			edytor.dispatcher.permits() &&
			!edytor.isComposing &&
			!ownsEvent(root, e) &&
			!isNativeInteractiveControl(e.target);
		if (over) {
			if (!takes) return;
			e.preventDefault();
			e.stopPropagation();
			if (e.dataTransfer) e.dataTransfer.dropEffect = e.altKey ? 'copy' : 'move';
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		if (!takes) return;
		const drag = textDragOf(edytor)!;
		drag.copy = e.altKey;
		drag.dropping = true;
		return insertFromDrop(edytor, root, e);
	}

	const files = types.includes('Files');
	const drop = files ? viewUploads(edytor)?.drop : undefined;
	const accepted =
		!types.includes(EDYTOR_BLOCK_DRAG_MIME) &&
		!fromHost(root) &&
		types.some((t) => ACCEPTED.includes(t));
	if (over) {
		if (!accepted) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.dataTransfer)
			e.dataTransfer.dropEffect = files && (edytor.readonly || !drop) ? 'none' : 'copy';
		return;
	}
	const placed = drop?.take() ?? null;
	const own = ownsEvent(root, e);
	if (accepted && !files && own) return;
	e.preventDefault();
	e.stopPropagation();
	if (!accepted || (files && (edytor.readonly || !drop)) || own || isNativeInteractiveControl(e.target))
		return;
	if (!edytor.isComposing) return insertFromDrop(edytor, root, e, placed);
};
