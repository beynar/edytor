import {
	blocksInRange,
	blocksSelection,
	caret,
	isCollapsed,
	orderedRange,
	rangeSelection
} from '../core/selection.js';
import type { BlockId, Editor, Point } from '../core/types.js';
import {
	ATOM_ATTR,
	BLOCK_ATTR,
	CONTENT_ATTR,
	domToPoint,
	readDomSelection
} from './domSelection.js';

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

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

const INTERACTIVE_SELECTOR =
	'button, input, select, textarea, [data-edytor-control], [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [role="slider"]';

const isInteractiveControl = (host: HTMLElement, target: EventTarget | null): boolean => {
	if (!(target instanceof Node)) return false;
	const el = target.nodeType === 1 ? (target as HTMLElement) : target.parentElement;
	if (!el) return false;
	if (el.closest(INTERACTIVE_SELECTOR)) return true;
	// Links inside void/non-editable chrome (bookmarks, files, page blocks, etc.) stay native links;
	// links inside editable text stay editable unless Mod+clicked.
	const anchor = el.closest('a[href]') as HTMLAnchorElement | null;
	if (anchor && !isInEditableCaption(host, anchor)) {
		const content = anchor.closest(`[${CONTENT_ATTR}]`) as HTMLElement | null;
		const inEditableText =
			!!content &&
			host.contains(content) &&
			content.getAttribute('contenteditable') !== 'false' &&
			!anchor.closest('[contenteditable="false"]');
		if (!inEditableText) return true;
	}
	return false;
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
		if (isInteractiveControl(host, e.target)) return false;
		const targetEl =
			e.target instanceof Node
				? e.target.nodeType === 1
					? (e.target as HTMLElement)
					: e.target.parentElement
				: null;

		// Click on an open empty toggle/callout body hint inserts a first child paragraph.
		const emptyBody = targetEl?.closest('[data-edytor-empty-body]') as HTMLElement | null;
		if (emptyBody && host.contains(emptyBody)) {
			const parentId = emptyBody.closest(`[${BLOCK_ATTR}]`)?.getAttribute(BLOCK_ATTR);
			if (parentId && !editor.readonly) {
				e.preventDefault();
				editor.transact((tx) => {
					const existing = tx.doc.children(parentId);
					if (existing.length > 0) {
						tx.select(caret(existing[0]!, 0));
						return true;
					}
					const [newId] = tx.insert(parentId, 0, [{ type: editor.defaultBlockType }]);
					if (newId) tx.select(caret(newId, 0));
					return true;
				});
				focusHost();
				return true;
			}
		}

		// Mod+click on an inline link inside editable text opens it in a new tab.
		if (e.type === 'click' && (isMac ? e.metaKey : e.ctrlKey)) {
			const link = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
			if (link && host.contains(link) && link.href) {
				e.preventDefault();
				host.ownerDocument.defaultView?.open?.(link.href, '_blank', 'noopener,noreferrer');
				return true;
			}
		}

		const id = blockIdOf(host, e.target);
		if (id && isVoid(id) && !isInEditableCaption(host, e.target)) {
			e.preventDefault();
			focusHost();
			editor.setSelection(blocksSelection([id]));
			return true;
		}
		// Clicking an inline atom selects its 1-char range `[offset, offset + 1]`
		if (id && e.detail < 2) {
			const atomEl = targetEl?.closest(`[${ATOM_ATTR}]`) as HTMLElement | null;
			if (atomEl && host.contains(atomEl)) {
				const pt = domToPoint(host, atomEl, 0);
				if (pt) {
					e.preventDefault();
					const endPt: Point = { block: pt.block, offset: pt.offset + 1 };
					editor.setSelection(
						allowShift && e.shiftKey && editor.selection?.kind === 'range'
							? rangeSelection(editor.selection.anchor, endPt)
							: rangeSelection(pt, endPt)
					);
					focusHost();
					return true;
				}
			}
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
				const topKids = editor.doc.children(null);
				const lastTopId = topKids[topKids.length - 1];
				const lastTopBlk = lastTopId ? editor.doc.block(lastTopId) : undefined;
				const lastTopIsDefault =
					!!lastTopBlk &&
					lastTopBlk.type === editor.defaultBlockType &&
					editor.doc.children(lastTopId!).length === 0;
				if (!lastTopIsDefault && !editor.readonly && !e.shiftKey) {
					// Trailing non-paragraph (table, columns, code, toggle, callout, void): append a trailing top-level paragraph.
					editor.transact((tx) => {
						const kids = tx.doc.children(null);
						const [newId] = tx.insert(null, kids.length, [{ type: editor.defaultBlockType }]);
						if (newId) tx.select(caret(newId, 0));
						return true;
					});
				} else {
					const lastId = ord[ord.length - 1]!;
					if (isVoid(lastId)) {
						focusHost();
						editor.setSelection(blocksSelection([lastId]));
						return true;
					}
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
		if (isInteractiveControl(host, e.target)) {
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

	const onDblClick = (e: MouseEvent) => {
		if (e.button !== 0 || isInteractiveControl(host, e.target)) return;
		const domSel = readDomSelection(host) ?? editor.selection;
		if (domSel?.kind !== 'range' || domSel.anchor.block === domSel.focus.block) return;
		const r = orderedRange(editor.doc, domSel);
		if (!r || r.start.offset !== editor.doc.lengthOf(r.start.block) || r.end.offset !== 0) return;
		const spanned = blocksInRange(editor.doc, r.start, r.end);
		if (spanned.slice(1, -1).some((bid) => editor.doc.lengthOf(bid) > 0)) return;
		// Chrome double-clicking past the end of a short line selects a zero-character
		// cross-block boundary `(blockA:len -> blockB:0)`. Snap that to the last word of `blockA`.
		const text = editor.doc.textOf(r.start.block);
		const trimmed = text.replace(/\s+$/, '');
		const m = trimmed.match(/[\p{L}\p{N}_]+$/u);
		if (m && trimmed.length > 0) {
			const wordStart = trimmed.length - m[0].length;
			editor.setSelection(
				rangeSelection(
					{ block: r.start.block, offset: wordStart },
					{ block: r.start.block, offset: trimmed.length }
				)
			);
		}
	};

	host.addEventListener('pointerdown', onPointerDown);
	host.addEventListener('mousedown', onMouseDown);
	host.addEventListener('click', onClick);
	host.addEventListener('dblclick', onDblClick);
	doc.addEventListener('pointerup', onPointerUp);

	return () => {
		host.removeEventListener('pointerdown', onPointerDown);
		host.removeEventListener('mousedown', onMouseDown);
		host.removeEventListener('click', onClick);
		host.removeEventListener('dblclick', onDblClick);
		doc.removeEventListener('pointerup', onPointerUp);
	};
};
