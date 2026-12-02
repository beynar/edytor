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
/**
 * The private MIME an editor's own chrome drag (a block handle's, a table
 * row's or column's grip) tags its payload with, the dragged block's id
 * (the table's for a column): no view takes it as a foreign drop.
 */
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

/** The drag started inside the host. */
const fromHost = (root: Element) =>
	internalDragSource !== null && root.contains(internalDragSource);
const typesOf = (dt: DataTransfer | null) => Array.from(dt?.types ?? []);

/**
 * A `dragstart` in the host over a selected text range (a press inside it,
 * then a drag): the view's text drag. Its data is the range as a clipboard
 * fragment (a copy's: the private MIME, HTML and plain text), so a drop in
 * another editor or app takes it as a paste; in this view, `dropText` moves
 * it. A drag from a kind's own control is the control's, and one that starts
 * outside the selected range (another draggable in the host) is its own.
 */
export const onTextDragStart = (edytor: Edytor, e: DragEvent) => {
	endTextDrag(edytor);
	const root = edytor.node;
	const { value } = edytor.selection;
	if (
		!root ||
		ownsEvent(root, e) ||
		value.kind !== 'text' ||
		edytor.selection.projection.isCollapsed ||
		edytor.isComposing
	)
		return;
	const sel = getDomSelection(root);
	let inSel = false;
	if (sel?.rangeCount && e.target instanceof Node)
		try {
			inSel = sel.getRangeAt(0).intersectsNode(e.target);
		} catch {
			// detached range or target
		}
	if (!inSel) return;
	const fragment = createEdytorClipboardFragment(edytor);
	if (!fragment) return;
	writeEdytorClipboardData(e.dataTransfer, fragment, edytor);
	if (e.dataTransfer) e.dataTransfer.effectAllowed = edytor.readonly ? 'copy' : 'copyMove';
	startTextDrag(edytor, { range: value, fragment });
	edytor.selection.pointer.release();
};

/** The drag ended, dropped or not: no text drag. */
export const onTextDragEnd = (edytor: Edytor) => endTextDrag(edytor);

const insertFromDrop = (
	edytor: Edytor,
	root: Element,
	e: DragEvent,
	placement: DropAt | null = null
) => {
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

/**
 * Root `dragover`/`drop` handler (registered for both event types in
 * `edytor.svelte.ts`).
 *
 * - `dragover`: prevented only when the payload is an accepted foreign drop —
 *   that is what enables the drop. Internal drags (block-handle mime or an
 *   editor-sourced dragstart) and unsupported payloads are left unprevented.
 * - `drop`: consumed — a native drop would mutate the DOM outside the
 *   model. Accepted foreign payloads are funneled into the beforeinput
 *   pipeline as `insertFromDrop`; everything else is swallowed. The one
 *   exception is a foreign drop other than a file on a kind's own control,
 *   which is the control's (`isControlDrop`).
 */
export const preventUnsupportedDrop = (e: DragEvent, edytor: Edytor) => {
	const root = e.currentTarget as Element;
	const types = typesOf(e.dataTransfer);
	const over = e.type === 'dragover';
	if (
		textDragOf(edytor) !== undefined &&
		!types.includes(EDYTOR_BLOCK_DRAG_MIME) &&
		fromHost(root)
	) {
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
	if (
		!accepted ||
		(files && (edytor.readonly || !drop)) ||
		own ||
		isNativeInteractiveControl(e.target)
	)
		return;
	if (!edytor.isComposing) return insertFromDrop(edytor, root, e, placed);
};
