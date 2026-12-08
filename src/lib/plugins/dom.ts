import { blocksSelection, orderedRange } from '../core/selection.js';
import type { BlockId, BlockSpec, Editor, Tx } from '../core/types.js';
import { observeResize, startDrag } from '../utils/dom.js';
import { domEl } from '../view/render.js';
export { domEl };

export const flushFns = (list: (() => void)[]) => {
	for (const fn of list.splice(0)) fn();
};
export const sumNums = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
export const rect = (el: Element) => el.getBoundingClientRect();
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
	doc: Document,
	cls: string,
	observeEl: HTMLElement,
	ed: Editor,
	onChangeFilter: (c: Parameters<Parameters<Editor['onChange']>[0]>[0]) => boolean,
	sync: (
		force: boolean,
		clear: () => void,
		layer: HTMLElement,
		cleanups: (() => void)[],
		addHandle: (attrs: Record<string, string | null>, setup: ResizeSetup) => HTMLElement
	) => void,
	extraDestroy?: () => void
) => {
	const layer = domEl(doc, 'div', {
		class: cls,
		'data-edytor-control': '',
		contenteditable: 'false'
	});
	const drag: { c: (() => void) | null } = { c: null };
	const cleanups: (() => void)[] = [];
	const clear = () => {
		flushFns(cleanups);
		if (layer.childElementCount) layer.replaceChildren();
	};
	const addHandle = (attrs: Record<string, string | null>, setup: ResizeSetup) => {
		const el = domEl(doc, 'div', {
			'data-edytor-control': '',
			role: 'separator',
			'aria-orientation': 'vertical',
			...attrs
		});
		bindResize(el, ed, cleanups, drag, el, 'data-dragging', setup);
		return layer.appendChild(el);
	};
	const run = (force = false) => {
		if (!drag.c) sync(force, clear, layer, cleanups, addHandle);
	};
	const offResize = observeResize(observeEl, () => run());
	const offChange = ed.onChange((c) => onChangeFilter(c) && run(true));
	queueMicrotask(() => run(true));
	return {
		layer,
		run,
		isDragging: () => !!drag.c,
		cancel: () => drag.c?.(),
		lifecycle: {
			update: () => (ed.readonly && drag.c?.(), run(true)),
			destroy: () => (drag.c?.(), clear(), extraDestroy?.(), offResize(), offChange())
		}
	};
};

/** Strip control chars and outer whitespace from a candidate URL/href string. */
export const cleanHref = (value: unknown): string =>
	typeof value === 'string'
		? // eslint-disable-next-line no-control-regex
			value.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
		: '';

/** Attach a horizontal pointer-drag resize handler with live preview, Escape cancel, and cleanup registration. */
export const bindResize = (
	handle: HTMLElement,
	editor: Editor,
	cleanups: (() => void)[],
	drag: { c: (() => void) | null },
	dragHost: HTMLElement,
	dragAttr: string,
	setup: ResizeSetup
): void => {
	handle.style.touchAction = 'none';
	on(
		handle,
		'pointerdown',
		((e: PointerEvent) => {
			if (drag.c || e.button !== 0 || editor.readonly) return;
			e.preventDefault();
			e.stopPropagation();
			const s = setup(e);
			if (!s) return;
			dragHost.setAttribute(dragAttr, 'true');
			drag.c = startDrag(handle, e, s.onMove, (commit) => {
				drag.c = null;
				dragHost.removeAttribute(dragAttr);
				s.onEnd(commit);
			});
		}) as EventListener,
		cleanups
	);
};

/** Dispatch a bubbling custom event on the enclosing `[data-edytor]` host. */
export const dispatchHost = (
	ev: Event | undefined,
	name: string,
	detail?: Record<string, unknown>,
	cancelable = false
): boolean => {
	const host = (ev?.target as HTMLElement | null)?.closest?.('[data-edytor]') as HTMLElement | null;
	if (!host) return false;
	const ok = host.dispatchEvent(new CustomEvent(name, { bubbles: true, cancelable, detail }));
	return cancelable ? !ok : true;
};

/** Escape special RegExp characters in a literal string. */
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Resolve a legal flow insertion slot after the current selection, climbing out of disallowed containers. */
export const flowInsertPos = (
	editor: Editor,
	tx: Tx,
	climb: (blockType: string | undefined, parentType: string | undefined) => boolean = () => false
): { parent: BlockId | null; index: number } => {
	const sel = editor.selection;
	const r = sel?.kind === 'range' ? orderedRange(editor.doc, sel) : null;
	let id: BlockId | null =
		r?.end.block ?? (sel?.kind === 'blocks' ? (sel.ids.at(-1) ?? null) : null);
	while (id) {
		const p = tx.doc.parentOf(id);
		if (!climb(tx.doc.block(id)?.type, p ? tx.doc.block(p)?.type : undefined)) break;
		id = p;
	}
	const pos = id ? tx.doc.positionOf(id) : undefined;
	return pos
		? { parent: pos.parent, index: pos.index + 1 }
		: { parent: null, index: tx.doc.children(null).length };
};

/** Insert a void block after the current selection and select it. */
export const insertVoidAfterSelection = (editor: Editor, spec: BlockSpec): BlockId | undefined =>
	editor.transact((tx) => {
		const { parent, index } = flowInsertPos(editor, tx);
		const [id] = tx.insert(parent, index, [spec]);
		if (id) tx.select(blocksSelection([id]));
		return id;
	});
