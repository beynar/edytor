export const mkEl = <K extends keyof HTMLElementTagNameMap = 'div'>(
	doc: Document,
	tag: K = 'div' as K,
	css?: string,
	attrs?: Record<string, string>
): HTMLElementTagNameMap[K] => {
	const el = doc.createElement(tag);
	if (css) el.style.cssText = css;
	if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
	return el;
};
import {
	autoScrollFor,
	dndState,
	inputOf,
	makeDropTargets,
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
	getInitialData?: (a: {
		element: HTMLElement;
		input: DragInput;
	}) => Record<string | symbol, unknown>;
	getInitialDataForExternal?: (a: {
		element: HTMLElement;
		input: DragInput;
	}) => Record<string, string>;
	onGenerateDragPreview?: (a: {
		source: ElementDragPayload;
		location: DragLocationHistory;
		nativeSetDragImage: DataTransfer['setDragImage'] | null;
	}) => void;
	onDragStart?: (a: { source: ElementDragPayload; location: DragLocationHistory }) => void;
	onDrop?: (a: { source: ElementDragPayload; location: DragLocationHistory }) => void;
};

const targets = makeDropTargets<ElementDragPayload>('move');
const draggables = new WeakMap<Element, DraggableArgs>();
let count = 0;
let offWin: (() => void) | null = null;

const onStart = (event: DragEvent) => {
	if (event.defaultPrevented || dndState.active) return;
	let cur: Element | null =
		event.target instanceof Element
			? event.target
			: event.target instanceof Node
				? event.target.parentElement
				: null;
	let entry: DraggableArgs | undefined;
	while (cur) {
		if ((entry = draggables.get(cur))) break;
		if (
			(cur instanceof HTMLAnchorElement && cur.hasAttribute('href')) ||
			cur instanceof HTMLImageElement ||
			cur.getAttribute('draggable') === 'true'
		)
			return;
		cur = cur.parentElement;
	}
	if (!entry) return;
	const fb = { element: entry.element, input: inputOf(event) };
	if (entry.canDrag && !entry.canDrag(fb)) return event.preventDefault();
	dndState.localDrag = true;
	const data = entry.getInitialData?.(fb) ?? {};
	const dt = event.dataTransfer;
	if (dt) {
		for (const [k, v] of Object.entries(entry.getInitialDataForExternal?.(fb) ?? {}))
			try {
				dt.setData(k, v);
			} catch {
				/* ignore */
			}
		try {
			const types = Array.from(dt.types ?? []);
			if (
				typeof navigator !== 'undefined' &&
				/Android/i.test(navigator.userAgent) &&
				!types.includes('text/plain') &&
				!types.includes('text/uri-list')
			)
				dt.setData('text/plain', ' ');
			dt.setData('application/vnd.edytor.drag', '');
		} catch {
			/* ignore */
		}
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
	if (count++ === 0) {
		const offDoc = onWin([['dragstart', onStart]], false, document);
		const offEnd = onWin([['dragend', () => (dndState.localDrag = false)]]);
		offWin = () => {
			offDoc();
			offEnd();
		};
	}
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
	const container = mkEl(
		document,
		'div',
		'position:fixed;top:0;left:0;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none',
		{ popover: 'manual' }
	);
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

export const autoScrollElement = (
	root: HTMLElement,
	ours: (data: Record<string | symbol, unknown>) => boolean
) =>
	autoScrollFor(root, () => {
		const src = dndState.source as ElementDragPayload | null;
		return !!src?.data && ours(src.data);
	});
