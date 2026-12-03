import type { Scrollers } from './autoScroll.js';
import {
	dndState,
	inputOf,
	makeDropTargets,
	makeScrollers,
	onWin,
	startLifecycle,
	type DragInput,
	type DragLocationHistory,
	type DropTargetArgs,
	type DropTargetEventPayload
} from './core.js';

export type ElementDragPayload = {
	element: HTMLElement;
	data: Record<string | symbol, unknown>;
};

export type ElementDropTargetEventPayloadMap = {
	onDragEnter: DropTargetEventPayload<ElementDragPayload>;
	onDrag: DropTargetEventPayload<ElementDragPayload>;
	onDragLeave: DropTargetEventPayload<ElementDragPayload>;
	onDrop: DropTargetEventPayload<ElementDragPayload>;
};

type DraggableArgs = {
	element: HTMLElement;
	canDrag?: (a: { element: HTMLElement; input: DragInput }) => boolean;
	getInitialData?: (a: { element: HTMLElement; input: DragInput }) => Record<string | symbol, unknown>;
	getInitialDataForExternal?: (a: { element: HTMLElement; input: DragInput }) => Record<string, string>;
	onGenerateDragPreview?: (a: {
		source: ElementDragPayload;
		location: DragLocationHistory;
		nativeSetDragImage: DataTransfer['setDragImage'] | null;
	}) => void;
	onDragStart?: (a: { source: ElementDragPayload; location: DragLocationHistory }) => void;
	onDrop?: (a: { source: ElementDragPayload; location: DragLocationHistory }) => void;
};

const targets = makeDropTargets<ElementDragPayload>('element', 'move');
const draggables = new WeakMap<Element, DraggableArgs>();
let count = 0;
let offWin: (() => void) | null = null;

const onStart = (event: DragEvent) => {
	dndState.localDrag = true;
	if (event.defaultPrevented || dndState.active) return;
	let cur: Element | null =
		event.target instanceof Element
			? event.target
			: event.target instanceof Node
				? event.target.parentElement
				: null;
	let entry: DraggableArgs | undefined;
	while (cur && !(entry = draggables.get(cur))) cur = cur.parentElement;
	if (!entry) return;
	const fb = { element: entry.element, input: inputOf(event) };
	if (entry.canDrag && !entry.canDrag(fb)) return event.preventDefault();
	const data = entry.getInitialData?.(fb) ?? {};
	if (event.dataTransfer)
		for (const [k, v] of Object.entries(entry.getInitialDataForExternal?.(fb) ?? {}))
			try {
				event.dataTransfer.setData(k, v);
			} catch {
				/* ignore */
			}
	startLifecycle({
		event,
		source: { element: entry.element, data },
		isExternal: false,
		targets,
		onPreview: entry.onGenerateDragPreview,
		onStart: entry.onDragStart,
		onDrop: entry.onDrop
	});
};

export const draggable = (args: DraggableArgs) => {
	const el = args.element;
	const prev = el.getAttribute('draggable');
	el.setAttribute('draggable', 'true');
	draggables.set(el, args);
	if (count++ === 0)
		offWin = onWin([
			['dragstart', onStart],
			['dragend', () => (dndState.localDrag = false)]
		]);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		if (draggables.get(el) === args) draggables.delete(el);
		if (prev === null) el.removeAttribute('draggable');
		else el.setAttribute('draggable', prev);
		if (--count === 0) {
			offWin?.();
			offWin = null;
		}
	};
};

export const dropTargetForElements = (args: DropTargetArgs<ElementDragPayload>) =>
	targets.register(args);

export const setCustomNativeDragPreview = ({
	render,
	nativeSetDragImage,
	getOffset
}: {
	render: (a: { container: HTMLElement }) => (() => void) | void;
	nativeSetDragImage: DataTransfer['setDragImage'] | null;
	getOffset: (a: { container: HTMLElement }) => { x: number; y: number };
}) => {
	const container = document.createElement('div');
	container.setAttribute('popover', 'manual');
	container.style.cssText =
		'position:fixed;top:0;left:0;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none';
	document.body.append(container);
	try {
		container.showPopover?.();
	} catch {
		/* jsdom */
	}
	const unmount = render({ container });
	queueMicrotask(() => {
		const o = getOffset({ container });
		nativeSetDragImage?.(container, o.x, o.y);
	});
	const cleanup = () => {
		dndState.onBegin.delete(cleanup);
		dndState.onEnd.delete(cleanup);
		unmount?.();
		container.remove();
	};
	dndState.onBegin.add(cleanup);
	dndState.onEnd.add(cleanup);
};

export const elementScrollers = (
	ours: (data: Record<string | symbol, unknown>) => boolean
): Scrollers =>
	makeScrollers(() => {
		const src = dndState.source as ElementDragPayload | null;
		return !!src?.data && ours(src.data);
	});
