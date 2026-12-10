import { insertDefaultInTx, isVoidBlock } from '../commands/text.js';
import {
	blocksInRange,
	blocksSelection,
	caret,
	isCollapsed,
	isRange,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type { BlockId, Editor, Point, Selection } from '../core/types.js';
import { rect as rectOf } from '../utils/dom.js';
import {
	ATOM_ATTR,
	bindEvents,
	BLOCK_ATTR,
	blockIdOf,
	CONTENT_ATTR,
	CONTROL_ATTR,
	domToPoint,
	edAttr,
	elOf,
	EMPTY_ATTR,
	ga,
	isInEditableCaption,
	isMacPlatform,
	readDomSelection,
	shadowRootsOf
} from './domSelection.js';

type DocCaret = Document & {
	caretPositionFromPoint?: (
		x: number,
		y: number,
		opts?: { shadowRoots?: ShadowRoot[] }
	) => { offsetNode: Node; offset: number } | null;
	caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

const INTERACTIVE_SEL = `button,input,select,textarea,[${CONTROL_ATTR}],[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[role="slider"]`;

const isInteractiveControl = (host: HTMLElement, target: EventTarget | null): boolean => {
	const el = elOf(target);
	if (!el) return false;
	if (el.closest(INTERACTIVE_SEL)) return true;
	const a = el.closest('a[href]');
	if (!a || isInEditableCaption(host, a)) return false;
	const c = a.closest(`[${CONTENT_ATTR}]`);
	return !c || !host.contains(c) || !!a.closest('[contenteditable="false"]');
};

export const caretPointFromEvent = (host: HTMLElement, e: MouseEvent): Point | null => {
	const doc = host.ownerDocument as DocCaret;
	const roots = shadowRootsOf(host);
	let pos: { offsetNode: Node; offset: number } | null | undefined;
	try {
		pos = doc.caretPositionFromPoint?.(
			e.clientX,
			e.clientY,
			roots.length ? { shadowRoots: roots } : undefined
		);
	} catch {
		pos = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
	}
	const p1 = pos && domToPoint(host, pos.offsetNode, pos.offset);
	if (p1) return p1;
	const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
	return (
		(r && domToPoint(host, r.startContainer, r.startOffset)) ||
		((pos || r) && e.target === host
			? null
			: e.target instanceof Node
				? domToPoint(host, e.target, 0)
				: null)
	);
};

const isBelowLastBlock = (
	host: HTMLElement,
	lastEl: HTMLElement | null,
	e: MouseEvent
): boolean => {
	const el = elOf(e.target);
	if (!el) return false;
	if (el.closest(`[${EMPTY_ATTR}]`)) return true;
	if (el.closest(`[${BLOCK_ATTR}]`) || (el !== host && !host.contains(el))) return false;
	const r = lastEl && rectOf(lastEl);
	return !r || (!r.height && !r.bottom) || e.clientY >= r.bottom;
};

/** Attach pointer & mouse interaction handling (void blocks, triple-click, shift-click, bottom click, multi-block drag). */
export const attachPointer = (
	editor: Editor,
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined
): (() => void) => {
	const { doc } = editor;
	let dragging = false;
	let justDragged = false;
	let dragAnchor: Point | null = null;

	const inHost = (el: Element | null | undefined) => !!el && host.contains(el);
	const isVoid = (id: BlockId) => isVoidBlock(editor, id);
	const hitVoid = (id: BlockId | null, target: EventTarget | null) =>
		!!id && isVoid(id) && !isInEditableCaption(host, target);
	const lastBlockEl = () => {
		const lastId = doc.order().at(-1);
		return lastId ? (contentOf(lastId)?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null) : null;
	};
	const belowLast = (e: MouseEvent) => isBelowLastBlock(host, lastBlockEl(), e);
	const insertDefault = (parent: BlockId | null, index: number, origin?: string) =>
		editor.transact((tx) => !!insertDefaultInTx(editor, tx, parent, index), origin);

	const handleSpecial = (e: MouseEvent, allowShift: boolean): boolean => {
		if (isInteractiveControl(host, e.target)) return false;
		const finish = (sel?: Selection): true => {
			editor.backend.stopCapturing();
			if (sel !== undefined) editor.setSelection(sel);
			e.preventDefault();
			host.focus({ preventScroll: true });
			return true;
		};
		const targetEl = elOf(e.target);

		const emptyBody = targetEl?.closest(`[${edAttr('empty-body')}]`);
		if (inHost(emptyBody) && !editor.readonly) {
			const parentId = ga(emptyBody!.closest(`[${BLOCK_ATTR}]`), BLOCK_ATTR);
			if (parentId) {
				const existing = doc.children(parentId);
				if (existing.length) return finish(caret(existing[0]!, 0));
				return (insertDefault(parentId, 0), finish());
			}
		}

		if (e.type === 'click' && (e.metaKey || (!isMacPlatform() && e.ctrlKey))) {
			const link = targetEl?.closest<HTMLAnchorElement>('a[href]');
			if (link?.href && inHost(link)) {
				e.preventDefault();
				host.ownerDocument.defaultView?.open?.(link.href, '_blank', 'noopener,noreferrer');
				return true;
			}
		}

		const id = blockIdOf(host, e.target);
		if (hitVoid(id, e.target)) return finish(blocksSelection([id!]));
		if (id && e.detail < 2) {
			const atomEl = targetEl?.closest(`[${ATOM_ATTR}]`);
			const pt = inHost(atomEl) ? domToPoint(host, atomEl!, 0) : null;
			if (pt) {
				if (!allowShift && e.shiftKey) return true;
				return finish(
					rangeSelection(
						allowShift && e.shiftKey && isRange(editor.selection) ? editor.selection.anchor : pt,
						{ block: pt.block, offset: pt.offset + 1 }
					)
				);
			}
		}
		if (e.detail >= 3 && id)
			return finish(
				rangeSelection({ block: id, offset: 0 }, { block: id, offset: doc.lengthOf(id) })
			);

		if (belowLast(e)) {
			const ord = doc.order();
			if (!ord.length) {
				if (!editor.readonly) insertDefault(null, 0, 'materialize');
			} else {
				const topKids = doc.children(null);
				const lastTop = topKids.at(-1);
				const isDef =
					!!lastTop &&
					doc.block(lastTop)?.type === editor.defaultBlockType &&
					!doc.children(lastTop).length;
				if (!isDef && !editor.readonly && !e.shiftKey) insertDefault(null, topKids.length);
				else {
					const lastId = ord.at(-1)!;
					if (isVoid(lastId)) return finish(blocksSelection([lastId]));
					const endPt: Point = { block: lastId, offset: doc.lengthOf(lastId) };
					return finish(
						e.shiftKey && isRange(editor.selection)
							? rangeSelection(editor.selection.anchor, endPt)
							: caret(endPt.block, endPt.offset)
					);
				}
			}
			return finish();
		}
		if (allowShift && e.shiftKey && isRange(editor.selection)) {
			const pt = caretPointFromEvent(host, e);
			if (pt) return finish(rangeSelection(editor.selection.anchor, pt));
		}
		return false;
	};

	const cancelDrag = () => ((dragging = false), (dragAnchor = null));

	const offHost = bindEvents(host, [
		[
			'pointerdown',
			((e: PointerEvent) => {
				if (e.button !== 0) return;
				if (isInteractiveControl(host, e.target)) return void (dragging = false);
				justDragged = false;
				const id = blockIdOf(host, e.target);
				const special = hitVoid(id, e.target) || (e.detail >= 3 && !!id);
				if (special || belowLast(e)) {
					dragging = false;
					if (special) handleSpecial(e, false);
					return;
				}
				dragging = true;
				dragAnchor =
					caretPointFromEvent(host, e) ??
					(isRange(editor.selection) ? editor.selection.anchor : null);
			}) as EventListener
		],
		['pointercancel', cancelDrag],
		['dragstart', cancelDrag],
		[
			'mousedown',
			((e: MouseEvent) =>
				void (e.button === 0 && handleSpecial(e, true) && (dragging = false))) as EventListener
		],
		[
			'click',
			((e: MouseEvent) => {
				if (e.button === 0) {
					if (justDragged) justDragged = false;
					else handleSpecial(e, false);
				}
			}) as EventListener
		],
		[
			'dblclick',
			((e: MouseEvent) => {
				if (e.button !== 0 || isInteractiveControl(host, e.target)) return;
				const domSel = readDomSelection(host) ?? editor.selection;
				if (!isRange(domSel) || domSel.anchor.block === domSel.focus.block) return;
				const r = orderedRange(doc, domSel);
				if (
					!r ||
					r.start.offset !== doc.lengthOf(r.start.block) ||
					r.end.offset ||
					blocksInRange(doc, r.start, r.end)
						.slice(1, -1)
						.some((bid) => doc.lengthOf(bid) > 0)
				)
					return;
				const trimmed = doc.textOf(r.start.block).replace(/\s+$/, '');
				const m = trimmed.match(/[\p{L}\p{N}_]+$/u);
				if (m) {
					editor.setSelection(
						rangeSelection(
							{ block: r.start.block, offset: trimmed.length - m[0].length },
							{ block: r.start.block, offset: trimmed.length }
						)
					);
				}
			}) as EventListener
		]
	]);

	const offDoc = bindEvents(host.ownerDocument, [
		[
			'pointerup',
			((e: PointerEvent) => {
				if (!dragging) return;
				dragging = false;
				const anchor = dragAnchor;
				dragAnchor = null;
				editor.backend.stopCapturing();
				const domSel = readDomSelection(host);
				if (isRange(domSel) && !isCollapsed(domSel)) {
					editor.setSelection(domSel);
					if (domSel.anchor.block !== domSel.focus.block) justDragged = true;
					return;
				}
				const endPt = anchor ? caretPointFromEvent(host, e) : null;
				if (anchor && endPt && endPt.block !== anchor.block) {
					editor.setSelection(rangeSelection(anchor, endPt));
					justDragged = true;
				} else if (domSel) editor.setSelection(domSel);
				else if (editor.readonly && isRange(editor.selection)) editor.setSelection(null);
			}) as EventListener
		]
	]);

	return () => (offHost(), offDoc());
};
