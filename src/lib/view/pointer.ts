import {
	defaultTypeOf,
	edDoc,
	selectionOf,
	setSelOf,
	blockLength,
	blockOf,
	blockOrder,
	blockText,
	childrenOf
} from '../core/access.js';
import { isReadonly } from '../core/editor.js';
import { stopCap, insertDefaultInTx, isVoidBlock } from '../commands/text.js';
import {
	blocksInRange,
	isExpanded,
	isRange,
	orderedRange,
	rangeSelection,
	point
} from '../core/selection.js';
import type { BlockId, Editor, Point, Selection } from '../core/types.js';
import {
	contains,
	closest,
	closestAttr,
	docOf,
	focusNoScroll,
	prevent,
	rect as rectOf
} from '../utils/dom.js';
import {
	ATOM_ATTR,
	bindEvents,
	BLOCK_ATTR,
	blockIdOf,
	CHILDREN_ATTR,
	CONTENT_ATTR,
	CONTROL_ATTR,
	domToPoint,
	edAttr,
	elOf,
	EMPTY_ATTR,
	ga,
	hostAttr,
	hostClosest,
	isCe,
	isInEditableCaption,
	isMacPlatform,
	rangeStart,
	readDomSelection,
	shadowRootsOf
} from './domSelection.js';
import { edgeSel, stopSel } from './navigation.js';

type DocCaret = Document & {
	caretPositionFromPoint?: (
		x: number,
		y: number,
		opts?: { shadowRoots?: ShadowRoot[] }
	) => { offsetNode: Node; offset: number } | null;
	caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

const LINK_SEL = 'a[href]';
const OBJ = '\uFFFC';
const INTERACTIVE_SEL =
	`button,input,select,textarea,[${CONTROL_ATTR}],` +
	'button,link,checkbox,switch,tab,menuitem,option,slider'.replace(/\w+/g, '[role="$&"]');

export const caretPointFromEvent = (host: HTMLElement, e: MouseEvent): Point | null => {
	const doc = docOf(host) as DocCaret,
		roots = shadowRootsOf(host),
		{ clientX: x, clientY: y, target: t } = e,
		cpos = doc.caretPositionFromPoint;
	let pos: { offsetNode: Node; offset: number } | null | undefined, r: Range | null | undefined;
	try {
		pos = cpos?.call(doc, x, y, roots[0] && { shadowRoots: roots });
	} catch {
		pos = cpos?.call(doc, x, y);
	}
	return (
		(pos && domToPoint(host, pos.offsetNode, pos.offset)) ||
		((r = doc.caretRangeFromPoint?.(x, y)) && domToPoint(host, ...rangeStart(r))) ||
		(((pos || r) && t === host) || !(t instanceof Node) ? null : domToPoint(host, t, 0))
	);
};

/** Attach pointer & mouse interaction handling (void blocks, triple-click, shift-click, bottom click, multi-block drag). */
export const attachPointer = (
	editor: Editor,
	host: HTMLElement,
	contentOf: (id: BlockId) => HTMLElement | undefined
): (() => void) => {
	const doc = edDoc(editor),
		d0 = docOf(host),
		cpOf = (e: MouseEvent) => caretPointFromEvent(host, e),
		readSel = () => readDomSelection(host),
		lastBlk = () => blockOrder(doc).at(-1),
		hAttr = (t: EventTarget | null, a: string) => hostAttr(host, t, a);
	let dragging: boolean | undefined,
		justDragged: boolean | undefined,
		touchTap: boolean | undefined,
		dragAnchor: Point | null | false | undefined;

	const hitVoid = (id: BlockId | null, target: EventTarget | null) =>
			!!id && isVoidBlock(editor, id) && !isInEditableCaption(host, target),
		selAnchor = () => {
			const s = selectionOf(editor);
			return isRange(s) && s.anchor;
		},
		belowLast = (e: MouseEvent, id: BlockId | null) => {
			const el = elOf(e.target);
			if (closestAttr(el, EMPTY_ATTR)) return true;
			if (id || !contains(host, el)) return false;
			const lastId = lastBlk(),
				lastEl = lastId && closestAttr(contentOf(lastId), BLOCK_ATTR),
				r = lastEl && rectOf(lastEl);
			return !r || (!r.height && !r.bottom) || e.clientY >= r.bottom;
		},
		insertDefault = (parent: BlockId | null, index: number, origin?: string) =>
			editor.transact((tx) => !!insertDefaultInTx(editor, tx, parent, index), origin),
		isCtrl = (t: EventTarget | null) => {
			let a: Element | null, c: HTMLElement | null;
			return (
				closest(t, INTERACTIVE_SEL) ||
				((a = closest(t, LINK_SEL)) &&
					(!(c = hAttr(a, CONTENT_ATTR)) || (!isCe(c) && closest(a, '[contenteditable="false"]'))))
			);
		};

	const handleSpecial = (e: MouseEvent, allowShift?: boolean): boolean => {
		const { target: t, shiftKey, detail } = e,
			finish = (sel?: Selection | false | ''): true => {
				stopCap(editor);
				prevent(e);
				focusNoScroll(host);
				if (sel) setSelOf(editor, sel);
				return true;
			};
		const anchor = shiftKey && selAnchor(),
			ro = isReadonly(editor),
			id = blockIdOf(host, t);
		if (!ro && id && hAttr(t, edAttr('empty-body'))) {
			const first = childrenOf(doc, id)[0];
			if (!first) insertDefault(id, 0);
			return finish(first && edgeSel(editor, first, true));
		}
		if (hitVoid(id, t)) return finish(stopSel(editor, id!, true));
		const ok = id && detail < 2,
			atomEl = ok && hAttr(t, ATOM_ATTR),
			pt = atomEl && domToPoint(host, atomEl, 0);
		if (pt)
			return (
				(!allowShift && shiftKey) ||
				finish(rangeSelection(anchor || pt, point(pt.block, pt.offset + 1)))
			);
		if (detail >= 3 && id) return finish(edgeSel(editor, id, false, true));

		if (belowLast(e, id)) {
			const lastId = lastBlk(),
				topKids = childrenOf(doc),
				lastTop = topKids.at(-1),
				needNew =
					!ro &&
					(!lastId ||
						(!shiftKey &&
							(blockOf(doc, lastTop!)?.type !== defaultTypeOf(editor) ||
								childrenOf(doc, lastTop!)[0])));
			if (needNew) insertDefault(null, topKids.length, lastId ? undefined : 'materialize');
			return finish(!needNew && lastId && stopSel(editor, lastId, false, anchor));
		}
		// WebKit touch taps beside a trailing/sole inline atom (contenteditable=false)
		// skip the block entirely; Mobile Chromium can keep a stale atom selection.
		const txt =
			ok &&
			!shiftKey &&
			(touchTap || !allowShift) &&
			ga(elOf(t), CHILDREN_ATTR) == null &&
			blockText(doc, id);
		if (txt && txt.includes(OBJ)) {
			const cp = cpOf(e),
				inBlk = cp?.block === id,
				o = cp?.offset!;
			let s: Selection;
			if (
				touchTap
					? !inBlk || txt[o - 1] === OBJ || txt[o] === OBJ
					: !isRange((s = readSel())) || s.focus.block !== id
			)
				return finish(inBlk ? rangeSelection(cp!, cp!) : edgeSel(editor, id!, false));
		}
		const shiftPt = allowShift && anchor && cpOf(e);
		return !!shiftPt && finish(rangeSelection(anchor, shiftPt));
	};

	const cancelDrag = (ev?: unknown) => (
			(dragging = false),
			(dragAnchor = null),
			ev && (touchTap = false)
		),
		primary = <E extends MouseEvent>(fn: (e: E) => unknown): EventListener =>
			((e: E) => !e.button && !isCtrl(e.target) && fn(e)) as EventListener;

	const offHost = bindEvents(host, {
		pointerdown: primary((e: PointerEvent) => {
			const { target: t, detail } = e;
			dragging = justDragged = false;
			touchTap = e.pointerType === 'touch';
			const id = blockIdOf(host, t),
				special = hitVoid(id, t) || (detail >= 3 && id);
			if (special || belowLast(e, id)) return special && !touchTap && handleSpecial(e);
			dragging = true;
			dragAnchor = cpOf(e) || selAnchor();
		}),
		pointercancel: cancelDrag,
		dragstart: cancelDrag,

		mousedown: primary((e) => handleSpecial(e, true) && (dragging = false)),
		click: primary((e) => {
			if (justDragged) return (justDragged = false);
			const link = ((e.metaKey || (!isMacPlatform() && e.ctrlKey)) &&
				hostClosest<HTMLAnchorElement>(host, e.target, LINK_SEL)) as HTMLAnchorElement | null;
			if (link?.href) {
				prevent(e);
				d0.defaultView?.open?.(link.href, '_blank', 'noopener,noreferrer');
			} else handleSpecial(e);
		}),
		dblclick: primary(() => {
			const r = orderedRange(doc, readSel() ?? selectionOf(editor));
			if (!r) return;
			const { start, end } = r,
				sb = start.block;
			if (
				sb === end.block ||
				start.offset !== blockLength(doc, sb) ||
				end.offset ||
				blocksInRange(doc, start, end)
					.slice(1, -1)
					.some((b) => blockLength(doc, b))
			)
				return;
			const m = blockText(doc, sb).match(/([\p{L}\p{N}_]+)\s*$/u);
			if (m) {
				const i = m.index!;
				setSelOf(editor, rangeSelection(point(sb, i), point(sb, i + m[1]!.length)));
			}
		})
	});

	const offDoc = bindEvents(d0, {
		pointerup: ((e: PointerEvent) => {
			if (!dragging) return;
			const anchor = dragAnchor;
			cancelDrag();
			stopCap(editor);
			const domSel = readSel(),
				endPt = !isExpanded(domSel) && anchor && cpOf(e),
				next = endPt && endPt.block !== anchor!.block ? rangeSelection(anchor!, endPt) : domSel;
			if (next || (isReadonly(editor) && selAnchor())) {
				setSelOf(editor, next);
				justDragged = isRange(next) && next.anchor.block !== next.focus.block;
			}
		}) as EventListener
	});

	return () => (offHost(), offDoc());
};
