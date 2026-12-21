import { isString } from '../utils/collections.js';
import { isReadonly } from '../core/editor.js';
import { blocksSelection, isBlocks, orderedRange } from '../core/selection.js';
import { controlEnglish } from '../labels.js';
import { portsOf } from '../core/local.js';
import type { BlockDef, BlockId, BlockSpec, Editor, Plugin, Tx } from '../core/types.js';
import { closest, observeResize, rect, startDrag, stopEv } from '../utils/dom.js';
import { CONTROL_ATTR } from '../view/domSelection.js';
import { attr, domEl } from '../view/render.js';
export { domEl, rect, stopEv };

export type ControlLabels = Partial<typeof controlEnglish> & {
	/** Override a registered kind's placeholder for this editor only. */
	placeholders?: Readonly<Record<string, BlockDef['placeholder']>>;
};
export const controlText = (ed: Editor, english: string) =>
	(portsOf(ed).controls as Map<string, string> | undefined)?.get(english) ?? english;

/** Install after the block plugins to localize control text and per-kind placeholders. */
export const controlLabelsPlugin =
	(labels: ControlLabels): Plugin =>
	(editor) => {
		const words = new Map<string, string>();
		for (const key of Object.keys(controlEnglish) as (keyof typeof controlEnglish)[]) {
			const value = labels[key];
			if (value !== undefined) words.set(controlEnglish[key], value);
		}
		portsOf(editor).controls = words;
		for (const [id, placeholder] of Object.entries(labels.placeholders ?? {})) {
			const def = editor.blocks.get(id);
			if (def && placeholder !== undefined) editor.blocks.set(id, { ...def, placeholder });
		}
	};

export const hostOf = (t: EventTarget | null | undefined) =>
	closest<HTMLElement>(t, '[data-edytor]');
export const EXT_REL = 'noopener noreferrer';
export { stopCap } from '../commands/text.js';
export const setKids = (el: Element, ...kids: (Node | string)[]) => el.replaceChildren(...kids);
export const addEl = <K extends keyof HTMLElementTagNameMap>(
	parent: Element,
	tag: K,
	attrs?: Record<string, string | null>,
	text?: string
): HTMLElementTagNameMap[K] => parent.appendChild(domEl(parent.ownerDocument, tag, attrs, text));

export const createEmitter = <T>(snap: () => T) => {
	const ls = new Set<(v: T) => void>();
	return [
		() => {
			const s = snap();
			for (const fn of ls) fn(s);
		},
		(fn: (v: T) => void) => (ls.add(fn), () => ls.delete(fn)),
		() => ls.clear()
	] as const;
};

export const flushFns = (list: (() => void)[]) => {
	for (const fn of list.splice(0)) fn();
};
export const sumNums = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
export const on = (
	el: EventTarget,
	ev: string,
	fn: EventListener,
	cleanups?: (() => void)[],
	opts?: AddEventListenerOptions
): (() => void) => {
	el.addEventListener(ev, fn, opts);
	const off = () => el.removeEventListener(ev, fn, opts);
	cleanups?.push(off);
	return off;
};

export type ResizeSetup = (
	e: PointerEvent
) => { onMove: (me: PointerEvent) => void; onEnd: (commit: boolean) => void } | null;

export const createResizeLayer = (
	cls: string,
	observeEl: HTMLElement,
	ed: Editor,
	onChangeFilter: (c: Parameters<Parameters<Editor['onChange']>[0]>[0]) => boolean,
	sync: (
		force: boolean | number | undefined,
		clear: () => void,
		layer: HTMLElement,
		cleanups: (() => void)[],
		addHandle: (attrs: Record<string, string | null>, setup: ResizeSetup) => HTMLElement
	) => void,
	extraDestroy?: () => void
) => {
	const layer = domEl(observeEl.ownerDocument, 'div', {
		class: cls,
		[CONTROL_ATTR]: '',
		contenteditable: 'false'
	});
	const drag: { c: (() => void) | null } = { c: null };
	const cleanups: (() => void)[] = [];
	const clear = () => {
		flushFns(cleanups);
		setKids(layer);
	};
	const addHandle = (attrs: Record<string, string | null>, setup: ResizeSetup) =>
		addResizeHandle(layer, { 'aria-orientation': 'vertical', ...attrs }, ed, cleanups, drag, setup);
	const cancel = () => drag.c?.(),
		run = (force?: boolean | number) => {
			if (!drag.c) sync(force, clear, layer, cleanups, addHandle);
		},
		offResize = observeResize(observeEl, () => run()),
		offChange = ed.onChange((c) => onChangeFilter(c) && run(1));
	queueMicrotask(() => run(1));
	return {
		layer,
		run,
		isDragging: () => !!drag.c,
		cancel,
		lifecycle: {
			update: () => (isReadonly(ed) && cancel(), run(1)),
			destroy: () => (cancel(), clear(), extraDestroy?.(), offResize(), offChange())
		}
	};
};

/** Strip control chars and outer whitespace from a candidate URL/href string. */
export const cleanHref = (value: unknown): string =>
	isString(value)
		? // eslint-disable-next-line no-control-regex
			value.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '')
		: '';

/** Create a separator resize handle and attach horizontal pointer-drag resize behavior with Escape cancel and cleanup registration. */
export const addResizeHandle = (
	parent: Element,
	attrs: Record<string, string | null>,
	editor: Editor,
	cleanups: (() => void)[],
	drag: { c: (() => void) | null },
	setup: ResizeSetup,
	dragHost?: HTMLElement,
	dragAttr = 'data-dragging'
): HTMLElement => {
	const handle = addEl(parent, 'div', { [CONTROL_ATTR]: '', role: 'separator', ...attrs }),
		host = dragHost ?? handle;
	handle.style.touchAction = 'none';
	on(
		handle,
		'pointerdown',
		((e: PointerEvent) => {
			if (drag.c || e.button || editor.readonly) return;
			stopEv(e);
			const s = setup(e);
			if (!s) return;
			attr(host, dragAttr, 'true');
			drag.c = startDrag(handle, e, s.onMove, (commit) => {
				drag.c = null;
				attr(host, dragAttr, null);
				s.onEnd(commit);
			});
		}) as EventListener,
		cleanups
	);
	return handle;
};

/** Dispatch a bubbling custom event on the enclosing `[data-edytor]` host. */
export const dispatchHost = (
	ev: Event | undefined,
	name: string,
	detail?: Record<string, unknown>,
	cancelable?: boolean
): boolean => {
	const host = hostOf(ev?.target);
	return (
		!!host &&
		(!host.dispatchEvent(new CustomEvent(name, { bubbles: true, cancelable, detail })) ||
			!cancelable)
	);
};

/** Escape special RegExp characters in a literal string. */
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Resolve a legal flow insertion slot after the current selection, climbing out of disallowed containers. */
export const flowInsertPos = (
	editor: Editor,
	tx: Tx,
	climb?: (blockType: string | undefined, parentType: string | undefined) => boolean
): { parent: BlockId | null; index: number } => {
	const sel = editor.selection,
		d = tx.doc,
		r = orderedRange(d, sel);
	let id: BlockId | null = r?.end.block ?? (isBlocks(sel) ? (sel.ids.at(-1) ?? null) : null);
	while (id && climb) {
		const p = d.parentOf(id);
		if (!climb(d.block(id)?.type, p ? d.block(p)?.type : undefined)) break;
		id = p;
	}
	const pos = id ? d.positionOf(id) : undefined;
	return pos
		? { parent: pos.parent, index: pos.index + 1 }
		: { parent: null, index: d.children(null).length };
};

/** Insert a void block after the current selection and select it. */
export const insertVoidAfterSelection = (editor: Editor, spec: BlockSpec): BlockId | undefined =>
	editor.transact((tx) => {
		const { parent, index } = flowInsertPos(editor, tx);
		const [id] = tx.insert(parent, index, [spec]);
		if (id) tx.select(blocksSelection([id]));
		return id;
	});
