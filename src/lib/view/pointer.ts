import { blocksSelection, caret, isCollapsed, rangeSelection } from '../core/selection.js';
import type { BlockId, Editor, Point } from '../core/types.js';
import { BLOCK_ATTR, CONTENT_ATTR, domToPoint, readDomSelection } from './domSelection.js';

type DocCaret = Document & {
	caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
	caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

const isInEditableCaption = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (!(target instanceof Node) || !host.contains(target)) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	const content = el?.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null;
	return !!content && host.contains(content) && content.getAttribute('contenteditable') === 'true';
};

const isInteractiveControl = (target: EventTarget | null): boolean => {
	if (!(target instanceof Node)) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	return !!el?.closest('button, input, select, textarea, [role="button"]');
};
const blockIdOf = (host: HTMLElement, target: EventTarget | null): BlockId | null => {
	if (!(target instanceof Node) || !host.contains(target)) return null;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	const b = el?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null;
	return b && host.contains(b) ? b.getAttribute(BLOCK_ATTR) : null;
};

const caretPointFromEvent = (host: HTMLElement, e: MouseEvent): Point | null => {
	const doc = host.ownerDocument as DocCaret;
	const pos = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
	if (pos) {
		const pt = domToPoint(host, pos.offsetNode, pos.offset);
		if (pt) return pt;
	}
	const r = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
	if (r) {
		const pt = domToPoint(host, r.startContainer, r.startOffset);
		if (pt) return pt;
	}
	return e.target instanceof Node ? domToPoint(host, e.target, 0) : null;
};

const isBelowLastBlock = (
	host: HTMLElement,
	lastEl: HTMLElement | null,
	e: MouseEvent
): boolean => {
	const t = e.target;
	if (!(t instanceof Node)) return false;
	const el = t.nodeType === 1 ? (t as HTMLElement) : t.parentElement;
	if (el?.closest('[data-edytor-empty]')) return true;
	if (el?.closest(`[${BLOCK_ATTR}]`)) return false;
	if (t !== host && !host.contains(t)) return false;
	const rect = lastEl?.getBoundingClientRect?.();
	return !rect || (rect.height === 0 && rect.bottom === 0) || e.clientY >= rect.bottom;
};

/** Attach pointer & mouse interaction handling (void blocks, triple-click, shift-click, bottom click, multi-block drag). */
export const attachPointer = (
	editor: Editor,
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined
): (() => void) => {
	const doc = host.ownerDocument;
	let dragging = false;
	let justDragged = false;
	let dragAnchor: Point | null = null;

	const isVoid = (id: BlockId): boolean => !!editor.roleOf(editor.doc.block(id)?.type ?? '')?.void;
	const lastBlockEl = (): HTMLElement | null => {
		const lastId = editor.doc.order().at(-1);
		return lastId ? (contentOf(lastId)?.closest(`[${BLOCK_ATTR}]`) as HTMLElement | null) : null;
	};

	const focusHost = () => host.focus({ preventScroll: true });

	const handleSpecial = (e: MouseEvent, allowShift: boolean): boolean => {
		if (isInteractiveControl(e.target)) return false;
		const id = blockIdOf(host, e.target);
		if (id && isVoid(id) && !isInEditableCaption(host, e.target)) {
			e.preventDefault();
			focusHost();
			editor.setSelection(blocksSelection([id]));
			return true;
		}
		if (e.detail >= 3 && id) {
			e.preventDefault();
			editor.setSelection(
				rangeSelection({ block: id, offset: 0 }, { block: id, offset: editor.doc.lengthOf(id) })
			);
			focusHost();
			return true;
		}
		if (isBelowLastBlock(host, lastBlockEl(), e)) {
			e.preventDefault();
			const ord = editor.doc.order();
			if (!ord.length) {
				if (!editor.readonly) {
					editor.transact((tx) => {
						const first = tx.doc.order()[0];
						if (first) tx.select(caret(first, 0));
					}, 'materialize');
				}
			} else {
				const lastId = ord[ord.length - 1]!;
				if (isVoid(lastId)) {
					focusHost();
					editor.setSelection(blocksSelection([lastId]));
					return true;
				} else {
					const endPt: Point = { block: lastId, offset: editor.doc.lengthOf(lastId) };
					editor.setSelection(
						e.shiftKey && editor.selection?.kind === 'range'
							? rangeSelection(editor.selection.anchor, endPt)
							: caret(endPt.block, endPt.offset)
					);
				}
			}
			focusHost();
			return true;
		}
		if (allowShift && e.shiftKey && editor.selection?.kind === 'range') {
			const pt = caretPointFromEvent(host, e);
			if (pt) {
				e.preventDefault();
				editor.setSelection(rangeSelection(editor.selection.anchor, pt));
				focusHost();
				return true;
			}
		}
		return false;
	};

	const onPointerDown = (e: PointerEvent) => {
		if (e.button !== 0) return;
		if (isInteractiveControl(e.target)) {
			dragging = false;
			return;
		}
		justDragged = false;
		const id = blockIdOf(host, e.target);
		const voidHit = !!id && isVoid(id) && !isInEditableCaption(host, e.target);
		if (voidHit || (e.detail >= 3 && id) || isBelowLastBlock(host, lastBlockEl(), e)) {
			dragging = false;
			if (voidHit || (e.detail >= 3 && id)) handleSpecial(e, false);
			return;
		}
		dragging = true;
		dragAnchor =
			caretPointFromEvent(host, e) ??
			(editor.selection?.kind === 'range' ? editor.selection.anchor : null);
	};

	const onMouseDown = (e: MouseEvent) => {
		if (e.button === 0 && handleSpecial(e, true)) dragging = false;
	};

	const onClick = (e: MouseEvent) => {
		if (e.button !== 0) return;
		if (justDragged) {
			justDragged = false;
			return;
		}
		handleSpecial(e, false);
	};

	const onPointerUp = (e: PointerEvent) => {
		if (!dragging) return;
		dragging = false;
		const anchor = dragAnchor;
		dragAnchor = null;

		const domSel = readDomSelection(host);
		if (domSel?.kind === 'range' && !isCollapsed(domSel)) {
			editor.setSelection(domSel);
			if (domSel.anchor.block !== domSel.focus.block) justDragged = true;
			return;
		}
		const endPt = anchor ? caretPointFromEvent(host, e) : null;
		if (anchor && endPt && endPt.block !== anchor.block) {
			editor.setSelection(rangeSelection(anchor, endPt));
			justDragged = true;
		} else if (domSel) {
			editor.setSelection(domSel);
		}
	};

	host.addEventListener('pointerdown', onPointerDown);
	host.addEventListener('mousedown', onMouseDown);
	host.addEventListener('click', onClick);
	doc.addEventListener('pointerup', onPointerUp);

	return () => {
		host.removeEventListener('pointerdown', onPointerDown);
		host.removeEventListener('mousedown', onMouseDown);
		host.removeEventListener('click', onClick);
		doc.removeEventListener('pointerup', onPointerUp);
	};
};
