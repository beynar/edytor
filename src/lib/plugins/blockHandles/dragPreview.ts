import { draggable, setCustomNativeDragPreview } from '$lib/dnd/pragmatic.js';
import { EDYTOR_BLOCK_DRAG_MIME } from '$lib/events/onDrop.js';
import { mkEl } from '$lib/dnd/pragmatic.js';
import { rect, styleOf } from '$lib/utils/dom.js';

const MAX_W = 600;
const MAX_H = 300;
const SCALE = 0.8;

const VIEW_ONLY =
	'render-anchor,empty-body,text-suggestion,suggestion,remote-cursor,remote-selection,remote-presence,block-handle-host,overlay'
		.split(',')
		.map((s) => `[data-edytor-${s}]`)
		.join(',');

const LIVE = new Set([
	'id',
	'contenteditable',
	'tabindex',
	'draggable',
	'data-placeholder',
	...`id,block,text,text-empty,inline-block,mark,mark-void,void,selected,focused,suggestion-replaced,block-drop-position,composition-rest,trailing-newline`
		.split(',')
		.map((s) => `data-edytor-${s}`)
]);

const BOX =
	'paddingTop,paddingRight,paddingBottom,paddingLeft,marginTop,marginRight,marginBottom,marginLeft'.split(
		','
	) as (keyof CSSStyleDeclaration)[];
const TEXT =
	'color,fontFamily,fontSize,fontStyle,fontWeight,lineHeight,letterSpacing,wordSpacing,direction,textAlign,whiteSpace,wordBreak,overflowWrap'.split(
		','
	) as (keyof CSSStyleDeclaration)[];
const RESET =
	'display:block;position:static;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;outline:0;background:none;box-shadow:none;transform:none;filter:none;opacity:1;overflow:visible';

const copyCss = (
	src: CSSStyleDeclaration,
	dst: HTMLElement,
	props: (keyof CSSStyleDeclaration)[]
) => {
	for (const p of props)
		(dst.style as unknown as Record<string, string>)[p as string] = src[p] as string;
};

const cloneBlock = (node: HTMLElement) => {
	const clone = node.cloneNode(true) as HTMLElement;
	const bs = [node, ...node.querySelectorAll<HTMLElement>('[data-edytor-block]')];
	const cs = [clone, ...clone.querySelectorAll<HTMLElement>('[data-edytor-block]')];
	bs.forEach((b, i) => {
		const s = styleOf(b);
		if (s && cs[i]) copyCss(s, cs[i]!, BOX);
	});
	for (const el of clone.querySelectorAll(VIEW_ONLY)) el.remove();
	for (const el of [clone, ...clone.querySelectorAll('*')])
		for (const a of [...el.attributes]) if (LIVE.has(a.name)) el.removeAttribute(a.name);
	return clone;
};

const themed = (root: HTMLElement, content: HTMLElement) => {
	const doc = root.ownerDocument;
	const classes = new Set<string>();
	for (
		let up = root.parentElement;
		up && up !== doc.body && up !== doc.documentElement;
		up = up.parentElement
	)
		up.classList.forEach((n) => classes.add(n));
	const scope = mkEl(doc, 'div', RESET);
	scope.className = [...classes].join(' ');
	const shell = mkEl(doc, 'div', RESET, { 'data-edytor': '' });
	shell.className = root.className;
	const s = styleOf(root);
	if (s) {
		copyCss(s, shell, TEXT);
		for (let i = 0; i < s.length; i++) {
			const n = s[i]!;
			if (n.startsWith('--')) shell.style.setProperty(n, s.getPropertyValue(n));
		}
	}
	shell.append(content);
	scope.append(shell);
	return scope;
};

export type DragPreview = { element: HTMLElement; offset: () => { x: number; y: number } };

export const dragPreview = (
	root: HTMLElement,
	nodes: HTMLElement[],
	pointer: { clientX: number; clientY: number },
	columns?: number[]
): DragPreview => {
	const doc = root.ownerDocument;
	const first = nodes[0] && rect(nodes[0]);
	const dx = first ? pointer.clientX - first.left : 0;
	const dy = first ? pointer.clientY - first.top : 0;
	const own = columns
		? columns.reduce((s, w) => s + w, 0)
		: Math.max(0, ...nodes.map((n) => rect(n).width));
	const w = Math.min(own || MAX_W, MAX_W);
	const div = (style?: string, attrs?: Record<string, string>) => mkEl(doc, 'div', style, attrs);
	const list = div(
		columns && `display:grid;grid-template-columns:${columns.map((c) => `${c}px`).join(' ')}`
	);
	let shown = 0;
	for (const n of nodes) {
		if (shown * SCALE > MAX_H) break;
		const c = cloneBlock(n);
		if (!list.childElementCount) c.style.marginTop = '0';
		list.append(c);
		shown += rect(n).height;
	}
	const scaled = div(`width:${w}px;transform:scale(${SCALE});transform-origin:top left`);
	scaled.append(themed(root, list));
	const box = div(`position:relative;width:${w * SCALE}px;max-height:${MAX_H}px;overflow:hidden`);
	box.append(scaled);
	const element = div(
		`width:max-content;padding-left:${Math.max(0, -dx)}px;padding-top:${Math.max(0, -dy)}px;pointer-events:none`,
		{
			'data-edytor-drag-preview': 'true',
			'data-count': String(nodes.length),
			'aria-hidden': 'true',
			inert: ''
		}
	);
	element.append(box);
	const clamp = (v: number, hi: number) => Math.min(Math.max(0, v), hi);
	return {
		element,
		offset: () => {
			const h = Math.min(rect(scaled).height, MAX_H);
			if (h > 0) box.style.height = `${h}px`;
			return { x: clamp(dx * SCALE, w * SCALE), y: clamp(dy * SCALE, h || MAX_H) };
		}
	};
};

type Pointer = { clientX: number; clientY: number };

export const dragSource = (
	element: HTMLElement,
	{
		canDrag,
		data,
		id,
		begin,
		start,
		end
	}: {
		canDrag: () => boolean;
		data: () => Record<string | symbol, unknown>;
		id: () => string;
		begin: (pointer: Pointer, setImage: DataTransfer['setDragImage'] | null) => void;
		start?: () => void;
		end: (dropped: boolean) => void;
	}
) =>
	draggable({
		element,
		canDrag,
		getInitialData: data,
		getInitialDataForExternal: () => ({ [EDYTOR_BLOCK_DRAG_MIME]: id() }),
		onGenerateDragPreview: ({ nativeSetDragImage, location }) =>
			begin(location.current.input, nativeSetDragImage),
		onDragStart: start,
		onDrop: ({ location }) => queueMicrotask(() => end(location.current.dropTargets.length > 0))
	});

export const ghost = (
	setImage: DataTransfer['setDragImage'] | null,
	root: HTMLElement | null | undefined,
	nodes: HTMLElement[],
	pointer: Pointer,
	columns?: number[]
) => {
	if (!setImage || !root || !nodes.length) return;
	const p = dragPreview(root, nodes, pointer, columns);
	setCustomNativeDragPreview({
		nativeSetDragImage: setImage,
		getOffset: p.offset,
		render: ({ container }) => container.append(p.element)
	});
};
