import { untrack } from 'svelte';
import type { Edytor } from '../edytor.svelte.js';
import { Text } from '../text/text.svelte.js';
import type { YTransaction as Transaction } from '../crdt/index.js';
import {
	getInlineBlockOfNode,
	getInlineBlockInSelectedRange,
	getTextOfNode,
	getYIndex,
	getMarkEdgeSide,
	offsetIn,
	ordered,
	isTextBoundSelectionPoint,
	normalizeUtf16Boundary,
	SYNTHETIC_TEXT_OVERLAY_SELECTOR
} from './selection.utils.js';
import {
	clearDomSelection,
	focusIn,
	focusOutside,
	getActiveElement,
	getDomSelection,
	getDomSelectionSnapshot,
	rangeOf,
	scrollCaretIntoView,
	selectionIn,
	type DomSelectionSnapshot
} from './domSelection.js';
import type { Block } from '../block/block.svelte.js';
import { SvelteSet } from 'svelte/reactivity';
import type { InlineBlock } from '../block/inlineBlock.svelte.js';
import type { EdgeSide, PendingMarks } from '$lib/session/editing/text.js';
import type { RangeEndpoints } from './replaceSelection.js';
import {
	isKindControl,
	isNativeInteractiveControl,
	isOwnPoint
} from '$lib/events/nativeInteractiveControl.js';
import { isAndroidChromeBrowser } from '../events/events.utils.js';
import { domPointOf } from '../events/domTextOffset.js';
import { clamp, closest, selfAndAll } from '$lib/utils/dom.js';
import type { Attempt } from '../session/attempt.js';
import type { Anchor } from '$lib/crdt/text/model.js';
import {
	atomAt,
	atomSelection,
	blockSelection,
	noSelection,
	pointOf,
	project,
	sameEnds,
	sameValue,
	serialize,
	textSelection,
	type AtomSide,
	type Marks,
	type SelectCause,
	type SelectionPoint,
	type SelectionProjection,
	type SelectionValue
} from '$lib/session/selection.js';
import { seam } from '$lib/crdt/anchors.js';
import { landed } from '$lib/session/navigation.js';
import * as visibility from './visibility.js';
import { createSelectionPointer, type SelectionPointer } from './pointer.svelte.js';
import { caretBeside, shownText, type SelectionInsertionTarget } from './replaceSelection.js';

export { domPointOf };
export type Observation = 'echo' | 'drift' | 'composition' | 'foreign' | 'intent';
type Point = [node: Node, offset: number];
type Pts = { a: Point; f: Point };
export type TextAnchor = { b: string; a: Anchor };
export type Caret = { block: Block; offset: number };
export type TextRange = RangeEndpoints & { texts: Text[] };

const samePt = (a: Point, n: Node | null, o: number) => a[0] === n && a[1] === o;
const textShown = (t: Text, n: Node) => {
	const el = t.node;
	return Boolean(el?.contains(n)) && (n.nodeType === 3 || domPointOf(el!, 0)[0] === el);
};

export const isBackward = ({
	anchorNode,
	anchorOffset,
	focusNode,
	focusOffset
}: {
	anchorNode: Node | null;
	anchorOffset: number;
	focusNode: Node | null;
	focusOffset: number;
}) => {
	if (!anchorNode || !focusNode) return false;
	if (anchorNode === focusNode) return focusOffset < anchorOffset;
	try {
		return rangeOf(anchorNode, anchorOffset).comparePoint(focusNode, focusOffset) < 0;
	} catch {
		return !!(anchorNode.compareDocumentPosition(focusNode) & 2);
	}
};

const overlayAt = (node: Node | null, offset: number): HTMLElement | null => {
	const own = closest(node, SYNTHETIC_TEXT_OVERLAY_SELECTOR);
	if (own || !(node instanceof Element)) return own;
	for (const c of [node.childNodes[offset], node.childNodes[offset - 1]]) {
		const hit = c instanceof HTMLElement && selfAndAll(c, SYNTHETIC_TEXT_OVERLAY_SELECTOR)[0];
		if (hit) return hit as HTMLElement;
	}
	return null;
};

type Membership = { selected: boolean; focused: boolean };

export type Projector = {
	pre: () => void;
	post: () => void;
	mounted: (text: Text) => void;
	inputHandled: () => void;
	rendered: () => void;
	classify: (dom: DomSelectionSnapshot | null) => Observation;
	parked: () => void;
	pressed: () => void;
	unobserved: () => boolean;
	placed: () => boolean;
	deleted: (a: Attempt) => void;
	committed: () => void;
	observe: () => void;
	park: (text: Text, offset: number) => void;
	opening: () => void;
	before: (t: Transaction) => void;
	after: (t: Transaction) => void;
};

export type EdytorSelection = {
	edytor: Edytor;
	/** @internal */
	readonly projector: Projector;
	/** @internal */
	readonly selectedInlineBlock: Pick<ReadonlySet<InlineBlock>, 'has' | 'size'> &
		Iterable<InlineBlock>;
	/** @internal */
	inlineBlockDeletionTarget: InlineBlock | null;
	/** @internal */
	expectHistoryRestore: boolean;
	/** @internal */
	readonly pointer: SelectionPointer;
	/** @internal */
	readonly epoch: number;
	/** @internal */
	placedOver: SelectionValue | null;
	readonly focusedBlocks: ReadonlySet<Block>;
	readonly selectedBlocks: ReadonlySet<Block>;
	readonly selectedMembers: Block[];
	readonly value: SelectionValue;
	readonly projection: SelectionProjection;
	/** @internal */
	readonly edge: EdgeSide | undefined;
	/** @internal */
	readonly voidField: boolean;
	readonly caret: Caret | null;
	readonly pending: PendingMarks | undefined;
	/** @internal */
	readonly dragging: boolean;
	/** @internal */
	textAt: (point: SelectionPoint | null | undefined) => SelectionInsertionTarget | null;
	/** @internal */
	textRange: (projection?: SelectionProjection) => TextRange;
	select: (next: SelectionValue) => void;
	/** @internal */
	commit: (
		next: SelectionValue,
		cause?: SelectCause,
		surface?: { edge?: EdgeSide; nodeBound?: boolean }
	) => void;
	setCaret: (caret: Caret | null | undefined) => void;
	stage: (pending: Marks | undefined) => void;
	/** @internal */
	keep: (block: Block) => Membership | undefined;
	/** @internal */
	isSelected: (block: Block) => boolean;
	/** @internal */
	isFocused: (block: Block) => boolean;
	valueAt: (
		start: SelectionPoint,
		end?: SelectionPoint,
		isReversed?: boolean,
		startAffinity?: 'left' | 'right'
	) => SelectionValue;
	textValue: (
		startText: Text,
		yStart: number,
		endText?: Text,
		yEnd?: number,
		isReversed?: boolean,
		startAffinity?: 'left' | 'right'
	) => SelectionValue;
	selectAt: (start: SelectionPoint, end?: SelectionPoint, isReversed?: boolean) => void;
	/** @internal */
	selectText: (
		startText: Text | null | undefined,
		yStart: number,
		endText?: Text | null,
		yEnd?: number,
		isReversed?: boolean
	) => void;
	/** @internal */
	selectLines: (block: Block | null | undefined) => void;
	/** @internal */
	display: () => void;
	clearInlineBlockSelection: () => void;
	selectInlineBlock: (inlineBlock: InlineBlock, from?: AtomSide) => void;
	/** @internal */
	getTextOfNode: (node: Node | null, offset?: number) => Text | null;
	/** @internal */
	getBlockOfNode: (node: Node | null) => Block | null;
	/** @internal */
	hasNativeNodeSelection: () => boolean;
	/** @internal */
	createTextAnchor: (text: Text, offset: number, affinity?: 'left' | 'right') => TextAnchor | null;
	/** @internal */
	resolveTextAnchor: (anchor: TextAnchor) => { text: Text; offset: number } | null;
	/** @internal */
	displayable: (id: string) => boolean;
	/** @internal */
	rtl: (text: Text) => boolean;
	/** @internal */
	applySelectionSnapshot: (
		selection: DomSelectionSnapshot | null,
		options?: { restoreNormalizedDomRange?: boolean }
	) => void;
	/** @internal */
	onSelectionChange: () => void;
	/** @internal */
	init: () => void;
	/** @internal */
	destroy: () => void;
	/** @internal */
	restoreDeadSelectionEndpoints: () => void;
};

export const createSelection = (
	edytor: Edytor,
	edytorOnSelectionChange?: (selection: EdytorSelection) => void
): EdytorSelection => {
	const focusedSet = new SvelteSet<Block>();
	const selectedSet = new SvelteSet<Block>();
	const members = new WeakMap<Block, Membership>();
	let value = $state.raw<SelectionValue>(noSelection);
	let selectedAtom = $state.raw<InlineBlock | null>(null);
	let request = $state(0);
	let epoch = 0;
	let scrollOnDisplay = false;
	let requestSerial = 0;
	let doc: Document | null = null;
	let surf: { v: SelectionValue; e?: EdgeSide; nb?: boolean } | null = null;
	let lastText: Text | null = null;

	const domOf = () => (edytor.node ? getDomSelection(edytor.node) : null);
	const anchorLeft = (id: string, o = 0) => edytor.facade.anchorAt(id, o, 'left');
	const getBlock = (node: Node | null) => edytor.surface.blockOf(node);
	const getProj = () => (void edytor.valueRevision, project(value, edytor.facade));
	const textAt = (p: SelectionPoint | null | undefined): SelectionInsertionTarget | null =>
		(p && edytor.idToBlock.get(p.block)?.textAtOffset(p.offset)) || null;
	const endsOf = (proj: SelectionProjection = getProj()): RangeEndpoints => {
		const start = textAt(proj.start);
		const end = textAt(proj.end);
		return {
			startText: start?.text ?? null,
			yStart: start?.offset ?? 0,
			endText: end?.text ?? null,
			yEnd: end?.offset ?? 0
		};
	};
	const textRange = (proj: SelectionProjection = getProj()): TextRange => {
		const ends = endsOf(proj);
		const handles = edytor.idToBlock;
		const texts =
			proj.kind === 'atom'
				? [ends.startText, ends.endText].filter((t): t is Text => t !== null)
				: proj.segments.flatMap((p) =>
						p.kind === 'text' && handles.has(p.block) ? [handles.text(p.block, p.segOrd)] : []
					);
		return { ...ends, texts };
	};
	const display = () => {
		scrollOnDisplay = edytor.isHandlingUserInput && edytor.suppressCaretScrollDepth === 0;
		requestSerial = edytor.intentSerial;
		request++;
	};
	const createAnchor = (
		text: Text,
		offset: number,
		affinity: 'left' | 'right' = 'left'
	): TextAnchor | null => {
		const { block, offset: at } = pointOf(text, offset);
		return edytor.facade.anchorAt(block, at, affinity);
	};
	const displayable = (id: string) => {
		const node = edytor.idToBlock
			.get(id)
			?.content.find((p): p is Text => p instanceof Text && p.node != null)?.node;
		return !!node && !node.closest(visibility.HIDDEN);
	};
	const seamValue = (dead: string | null): SelectionValue | null => {
		const at = seam(edytor.facade, dead, displayable);
		const a = at && anchorLeft(at.block, at.offset);
		return a ? textSelection(a) : null;
	};
	const shown = (next: SelectionValue): SelectionValue => {
		const { facade } = edytor;
		if (next.kind === 'blocks') {
			const ids = next.ids.map((id) =>
				facade.isTableCell(id) || facade.isTableRow(id) ? (facade.tableOf(id) ?? id) : id
			);
			return ids.some((id, i) => id !== next.ids[i]) ? blockSelection([...new Set(ids)]) : next;
		}
		if (next.kind !== 'text') return next;
		const { start, end, isReversed } = project(next, facade);
		const caret = next.focus === next.anchor;
		const moved = (at: SelectionPoint | null, anchor: TextAnchor, edge: 'first' | 'last') => {
			const block = at && edytor.idToBlock.get(at.block);
			if (!block || block.rendersContent) return anchor;
			const text = !caret && shownText(block, edge);
			const to = text
				? { text, offset: edge === 'first' ? 0 : text.length }
				: (caretBeside(block, 'blockAfter') ?? caretBeside(block, 'blockBefore'));
			return to && createAnchor(to.text, to.offset);
		};
		const [first, last] = isReversed ? (['last', 'first'] as const) : (['first', 'last'] as const);
		const a = moved(isReversed ? end : start, next.anchor, first);
		const f = caret ? a : moved(isReversed ? start : end, next.focus, last);
		return a === next.anchor && f === next.focus
			? next
			: a && f
				? textSelection(a, f, next.pending)
				: value;
	};
	const sync = (set: SvelteSet<Block>, blocks: Block[], kind: 'selected' | 'focused') => {
		const next = new Set(blocks);
		for (const b of set) {
			if (next.has(b)) continue;
			set.delete(b);
			const m = members.get(b);
			if (m) m[kind] = false;
			if (kind === 'selected') b.definition.onDeselect?.({ block: b });
			b.definition.onBlur?.({ block: b });
		}
		for (const b of next) {
			if (set.has(b)) continue;
			set.add(b);
			const m = members.get(b);
			if (m) m[kind] = true;
			if (kind === 'selected') b.definition.onSelect?.({ block: b });
			else b.definition.onFocus?.({ block: b });
		}
	};
	const commit = (
		next: SelectionValue,
		cause: SelectCause = 'model',
		s?: { edge?: EdgeSide; nodeBound?: boolean }
	) => {
		const prev = value;
		next = shown(next);
		if (prev.kind === 'text' && prev.pending && next.kind === 'text' && !('pending' in next)) {
			const a = project(prev, edytor.facade);
			if (a.start && sameEnds(a, project(next, edytor.facade)))
				next = textSelection(next.anchor, next.focus, prev.pending);
		}
		const changed = !sameValue(prev, next);
		if (changed) value = next;
		const v = changed ? next : prev;
		epoch++;
		if (cause === 'repair') edytor.surface.update();
		else if (cause !== 'dom') display();
		if (s) surf = { v, e: s.edge, nb: s.nodeBound };
		const proj = project(v, edytor.facade);
		const handles = edytor.idToBlock;
		const blocksOf = (ids: readonly string[]) => ids.flatMap((id) => handles.get(id) ?? []);
		const atom =
			v.kind === 'atom' && proj.start ? (handles.atom(v.blockId, v.atomId) ?? null) : null;
		sync(selectedSet, blocksOf(v.kind === 'blocks' ? v.ids : []), 'selected');
		sync(
			focusedSet,
			blocksOf(v.kind === 'text' ? proj.blocks : v.kind === 'atom' ? [v.blockId] : []),
			'focused'
		);
		if (atom !== selectedAtom) selectedAtom = api.inlineBlockDeletionTarget = atom;
		edytor.history?.selected(v);
		const start = textAt(proj.start);
		if (start) lastText = start.text;
		if (!changed) return;
		if (!edytor.destroyed) {
			const focus = proj.isReversed ? proj.start : proj.end;
			edytor.presence?.write(serialize(v, proj), focus?.block ?? null);
		}
		edytorOnSelectionChange?.(api);
		for (const p of edytor.plugins) p.onSelectionChange?.(api);
	};
	const select = (next: SelectionValue) => commit(next);
	const valueAt = (
		start: SelectionPoint,
		end: SelectionPoint = start,
		isReversed = false,
		startAffinity?: 'left' | 'right'
	): SelectionValue => {
		const { facade } = edytor;
		const collapsed = start.block === end.block && start.offset === end.offset;
		const a = facade.anchorAt(
			start.block,
			start.offset,
			startAffinity ?? (collapsed ? 'left' : 'right')
		);
		if (!a) return noSelection;
		if (collapsed) return textSelection(a);
		const b = facade.anchorAt(end.block, end.offset, 'left') ?? a;
		return isReversed ? textSelection(b, a) : textSelection(a, b);
	};
	const textValue = (
		s: Text,
		ys: number,
		e: Text = s,
		ye = ys,
		rev = false,
		aff?: 'left' | 'right'
	) => valueAt(pointOf(s, ys), pointOf(e, ye), rev, aff);
	const selectAt = (start: SelectionPoint, end: SelectionPoint = start, rev = false) => {
		const v = valueAt(start, end, rev);
		const target = project(v, edytor.facade).start ? v : seamValue(start.block);
		if (target) select(target);
	};
	const selectText = (
		s: Text | null | undefined,
		ys: number,
		e: Text | null = s ?? null,
		ye = ys,
		rev = false
	) => {
		if (!s || !e) return;
		const at = (t: Text, o: number) => pointOf(t, clamp(o, 0, t.length));
		selectAt(at(s, ys), at(e, ye), rev);
	};
	const selectInlineBlock = (ib: InlineBlock, from: AtomSide = 'before') =>
		select(atomSelection(ib.parent.id, ib.id, from));
	const clearInline = () => {
		if (value.kind !== 'atom') return;
		const { start } = api.projection;
		select(start ? valueAt(start) : noSelection);
	};
	const hasNative = () => surf?.v === value && surf.nb === true;

	// ── DOM selection projector ─────────────────────────────────
	let disp: (Pts & { e: number }) | null = null;
	let done = '';
	let lastReq = -1;
	let pending = false;
	let noted: Element | null = null;
	let flushes = 0;
	let seen = -1;
	let minted: { v: SelectionValue; t: Transaction } | null = null;
	let opening = false;
	let serial = -1;
	let at: Pts | null = null;
	let delEv: { a: Attempt; s: number; t: number } | null = null;
	let comEv: { s: number; t: number } | null = null;
	let held = false;
	let parkedAt = -1;
	let pressAt = -1;
	let parking = false;

	const deps = () => (void edytor.valueRevision, `${request}:${edytor.surface.epoch}`);
	const note = () => {
		serial = edytor.intentSerial;
		const dom = domOf();
		at =
			dom?.anchorNode && dom.focusNode
				? { a: [dom.anchorNode, dom.anchorOffset], f: [dom.focusNode, dom.focusOffset] }
				: null;
	};
	const obs = (o: Observation) => ((seen = flushes), note(), o);
	const shows = (
		dom: DomSelectionSnapshot | Selection,
		{ startText, yStart, endText, yEnd }: RangeEndpoints,
		rev: boolean
	) => {
		if (!startText || !endText || !dom.anchorNode || !dom.focusNode || dom.rangeCount > 1)
			return false;
		const a: Point = [dom.anchorNode, dom.anchorOffset];
		const f: Point = [dom.focusNode, dom.focusOffset];
		const [p, q] = rev ? [f, a] : [a, f];
		return (
			dom.isCollapsed === (startText === endText && yStart === yEnd) &&
			textShown(startText, p[0]) &&
			textShown(endText, q[0]) &&
			getYIndex(startText, p[0], p[1]) === yStart &&
			getYIndex(endText, q[0], q[1]) === yEnd
		);
	};
	const echoes = (dom: DomSelectionSnapshot) => {
		if (
			disp?.e === epoch &&
			samePt(disp.a, dom.anchorNode, dom.anchorOffset) &&
			samePt(disp.f, dom.focusNode, dom.focusOffset)
		)
			return true;
		const { isReversed, isCollapsed } = getProj();
		return (
			!isCollapsed &&
			isTextBoundSelectionPoint(dom.anchorNode) &&
			isTextBoundSelectionPoint(dom.focusNode) &&
			shows(dom, endsOf(), isReversed)
		);
	};
	const moved = () => {
		const dom = domOf();
		return (
			!!at &&
			!!dom &&
			isOwnPoint(edytor.node, dom.anchorNode) &&
			!(
				samePt(at.a, dom.anchorNode, dom.anchorOffset) &&
				samePt(at.f, dom.focusNode, dom.focusOffset)
			)
		);
	};
	const writeDom = (dom: Selection, { a, f }: Pts, collapsed: boolean) => {
		parking = false;
		if (!collapsed) {
			try {
				dom.setBaseAndExtent(a[0], a[1], f[0], f[1]);
				return;
			} catch {
				// fallback to Range
			}
		}
		const back =
			!collapsed && (a[0] === f[0] ? f[1] < a[1] : Boolean(a[0].compareDocumentPosition(f[0]) & 2));
		const [from, to] = back ? [f, a] : [a, collapsed ? a : f];
		dom.removeAllRanges();
		dom.addRange(rangeOf(from[0], from[1], to[0], to[1]));
	};
	const ours = (req: boolean) => {
		const node = edytor.node!;
		const inside = focusIn(node);
		if (inside) return !isKindControl(node, inside);
		if (focusOutside(node)) return false;
		const anc = getDomSelection(node)?.anchorNode ?? null;
		if (
			(noted !== null && !noted.isConnected) ||
			(anc !== null && anc !== node && anc.contains(node))
		)
			return true;
		return anc && !node.contains(anc) ? false : req;
	};
	const paint = (req: boolean): boolean => {
		const { node, composition } = edytor;
		if (!node?.isConnected || edytor.destroyed) return true;
		if (composition.live) {
			if (!held) {
				held = true;
				composition.ended(() => ((held = false), edytor.surface.update()));
			}
			return false;
		}
		if (!req && (pointer.dragging || edytor.isHandlingUserInput)) return false;
		const v = value;
		const proj = getProj();
		if (v.kind !== 'none' && !proj.start) return (api.restoreDeadSelectionEndpoints(), false);
		const dom = getDomSelection(node);
		if (v.kind !== 'text') {
			if (req && v.kind !== 'blocks' && focusIn(node)) parking = true;
			const inside = selectionIn(node);
			if ((v.kind === 'none' ? req && inside : inside || dom?.rangeCount === 0) && ours(req)) {
				if (inside) clearDomSelection(node);
				disp = null;
				note();
			}
			return true;
		}
		if (!dom) return true;
		const range = endsOf(proj);
		const { startText, yStart, endText, yEnd } = range;
		const { isCollapsed, isReversed } = proj;
		if (!startText?.node?.isConnected || !endText?.node?.isConnected) return false;
		const s = domPointOf(startText.node, yStart);
		const e = isCollapsed ? s : domPointOf(endText.node, yEnd);
		const pts: Pts = isReversed ? { a: e, f: s } : { a: s, f: e };
		if (!shows(dom, range, isReversed)) {
			if (!ours(req)) return true;
			if (!focusIn(node))
				edytor.expectInternalFocus(closest<HTMLElement>(s[0], '[contenteditable="true"]') ?? node);
			writeDom(getDomSelection(node) ?? dom, pts, isCollapsed);
			if (scrollOnDisplay) scrollCaretIntoView(node);
		}
		scrollOnDisplay = false;
		disp = { ...pts, e: epoch };
		seen = flushes;
		note();
		surf = {
			v,
			nb: hasNative(),
			e: isCollapsed ? getMarkEdgeSide(startText, s[0], yStart) : undefined
		};
		return true;
	};
	const snapBack = (dom: DomSelectionSnapshot) => {
		if (
			!delEv ||
			delEv.s !== edytor.intentSerial ||
			Date.now() - delEv.t > 250 ||
			!isAndroidChromeBrowser() ||
			!dom.isCollapsed
		)
			return false;
		const { a } = delEv;
		const proj = getProj();
		const { startText, yStart } = endsOf(proj);
		return Boolean(
			a.isCollapsed &&
			a.yStart === 0 &&
			proj.isCollapsed &&
			startText &&
			startText !== a.startText &&
			api.getTextOfNode(dom.anchorNode) === startText &&
			getYIndex(startText, dom.anchorNode, dom.anchorOffset) === yStart + 1
		);
	};
	const inputHandled = () => {
		if (pending) edytor.surface.update();
	};
	const observe = () => ((parking = false), (seen = flushes), note(), (disp = null));
	const classify = (dom: DomSelectionSnapshot | null): Observation => {
		if (!dom || !isOwnPoint(edytor.node, dom.anchorNode)) return 'foreign';
		if (echoes(dom)) return 'echo';
		if (edytor.composition.live) return obs('composition');
		if (request !== lastReq && requestSerial === edytor.intentSerial) return 'echo';
		const v = value;
		if (parkedAt === edytor.intentSerial || (parking && (v.kind === 'none' || v.kind === 'atom')))
			return 'drift';
		if (
			edytor.intentSerial === serial &&
			(snapBack(dom) ||
				Boolean(comEv && comEv.s === edytor.intentSerial && Date.now() - comEv.t <= 100))
		)
			return 'drift';
		if (edytor.intentSerial !== serial || pointer.dragging) return obs('intent');
		return seen !== flushes || edytor.surface.pending() ? 'drift' : obs('foreign');
	};
	const projector: Projector = {
		pre() {
			void deps();
			untrack(() => (noted = focusIn(edytor.node)));
		},
		post() {
			const key = deps();
			untrack(() => {
				flushes++;
				const proj = getProj();
				if (key === done && (value.kind === 'none' || proj.start)) {
					const dom = domOf();
					if (dom && shows(dom, endsOf(proj), proj.isReversed)) seen = flushes;
					return;
				}
				const req = request;
				pending = !paint(req !== lastReq);
				if (!pending) ((done = key), (lastReq = req));
			});
		},
		mounted(text: Text) {
			const proj = getProj();
			const { startText, endText } = endsOf(proj);
			if (
				pending ||
				(value.kind !== 'none' && !proj.start) ||
				text === startText ||
				text === endText
			)
				edytor.surface.update();
		},
		inputHandled,
		rendered() {
			if (
				value.kind === 'text' &&
				edytor.intentSerial === serial &&
				request === lastReq &&
				!pointer.dragging &&
				!edytor.composition.live &&
				moved()
			)
				display();
			else inputHandled();
		},
		classify,
		parked: () => void ((parkedAt = edytor.intentSerial), (parking = true)),
		pressed: () => void ((parking = false), (pressAt = edytor.intentSerial)),
		unobserved: () => pressAt > serial || moved(),
		placed: () => selectionIn(edytor.node) && !parking,
		deleted: (a: Attempt) => void (delEv = { a, s: edytor.intentSerial, t: Date.now() }),
		committed: () => void (comEv = { s: edytor.intentSerial, t: Date.now() }),
		observe,
		park(text: Text, offset: number) {
			const dom = domOf();
			if (!dom || !text.node) return;
			const p = domPointOf(text.node, offset);
			writeDom(dom, { a: p, f: p }, true);
			disp = { a: p, f: p, e: epoch };
			obs('composition');
		},
		opening: () => void (opening = true),
		before(t: Transaction) {
			const open = opening;
			opening = false;
			if (!open || t.origin === edytor.transaction || t.origin === edytor.undoManager || minted)
				return;
			const { node } = edytor;
			if (
				!node ||
				edytor.composition.live ||
				edytor.isHandlingUserInput ||
				done !== `${request}:${edytor.surface.epoch}`
			)
				return;
			const snap = getDomSelectionSnapshot(node);
			if (!snap?.anchorNode || echoes(snap)) return;
			const v = readTextRange(snap);
			if (v && !sameEnds(project(v, edytor.facade), getProj())) minted = { v, t };
		},
		after(t: Transaction) {
			if (minted?.t !== t) return;
			const { v } = minted;
			minted = null;
			commit(v, 'dom');
		}
	};

	let pointer!: SelectionPointer;
	const api: EdytorSelection = {
		edytor,
		projector,
		selectedInlineBlock: {
			has: (a: InlineBlock) => selectedAtom === a,
			get size() {
				return +!!selectedAtom;
			},
			*[Symbol.iterator]() {
				if (selectedAtom) yield selectedAtom;
			}
		},
		inlineBlockDeletionTarget: null as InlineBlock | null,
		expectHistoryRestore: false,
		pointer: null! as SelectionPointer,
		get epoch() {
			return epoch;
		},
		placedOver: null as SelectionValue | null,
		focusedBlocks: focusedSet,
		selectedBlocks: selectedSet,
		get selectedMembers(): Block[] {
			return visibility.selectedMembers(edytor);
		},
		get value() {
			return value;
		},
		get projection(): SelectionProjection {
			return getProj();
		},
		get edge(): EdgeSide | undefined {
			return surf?.v === value ? surf.e : undefined;
		},
		get voidField(): boolean {
			return (
				!!getProj().voidRoot &&
				/^(input|textarea)$/i.test(getActiveElement(edytor.node)?.tagName ?? '')
			);
		},
		get caret(): Caret | null {
			const p = getProj();
			const block =
				p.kind === 'text' && p.isCollapsed && p.start
					? edytor.idToBlock.get(p.start.block)
					: undefined;
			return block ? { block, offset: p.start!.offset } : null;
		},
		get pending(): PendingMarks | undefined {
			const v = value;
			return v.kind === 'text' ? (v.pending as PendingMarks) : undefined;
		},
		get dragging() {
			return pointer.dragging;
		},
		textAt,
		textRange,
		select,
		commit,
		setCaret: (c: Caret | null | undefined) =>
			void (c && selectAt({ block: c.block.id, offset: Math.max(0, c.offset) })),
		stage: (pending: Marks | undefined) => {
			const v = value;
			if (v.kind === 'text') select(Object.freeze({ ...v, pending }));
		},
		keep(block: Block) {
			const m = members.get(block);
			if (m || $effect.tracking()) return m;
			const next = $state({ selected: selectedSet.has(block), focused: focusedSet.has(block) });
			members.set(block, next);
			return next;
		},
		isSelected: (b: Block) => members.get(b)?.selected ?? selectedSet.has(b),
		isFocused: (b: Block) => members.get(b)?.focused ?? focusedSet.has(b),
		valueAt,
		textValue,
		selectAt,
		selectText,
		selectLines(block: Block | null | undefined) {
			const [first, last] = block ? [shownText(block, 'first'), shownText(block, 'last')] : [];
			if (first && last) select(textValue(first, 0, last, last.length, false, 'left'));
		},
		display,
		clearInlineBlockSelection: clearInline,
		selectInlineBlock,
		getTextOfNode: (node: Node | null, offset?: number) => getTextOfNode.call(api, node, offset),
		getBlockOfNode: getBlock,
		hasNativeNodeSelection: hasNative,
		createTextAnchor: createAnchor,
		resolveTextAnchor(anchor: TextAnchor) {
			const r = edytor.facade?.resolveAnchor(anchor);
			return r ? textAt({ block: r.blockId, offset: r.offset }) : null;
		},
		displayable,
		rtl: (text: Text) =>
			!!text.node?.isConnected && getComputedStyle(text.node).direction === 'rtl',
		applySelectionSnapshot(
			sel: DomSelectionSnapshot | null,
			opts: { restoreNormalizedDomRange?: boolean } = {}
		) {
			if (pointer.dragging && pointer.dragAcross(sel)) return;
			if (selectedSet.size > 0 && !(pointer.dragging && pointer.across)) return;
			const container = edytor.node;
			const rd = read(sel);
			if (!rd || isKindControl(container, getActiveElement(container))) return;
			const { anchorNode, focusNode, isCollapsed, rangeCount } = sel!;
			if (
				isCollapsed &&
				!isTextBoundSelectionPoint(anchorNode) &&
				!getInlineBlockOfNode(edytor, anchorNode) &&
				landed(edytor)
			)
				return;
			const { isReversed, startNode, start, endNode, end } = rd;
			const atom = getInlineBlockInSelectedRange(
				edytor,
				rangeCount ? sel!.getRangeAt(0) : undefined
			);
			const startText = atom ? null : rd.startText;
			let endText = startText && rd.endText;
			const toAtom = (ib: InlineBlock, from?: AtomSide) => (
				clearDomSelection(container),
				selectInlineBlock(ib, from)
			);
			if (!startText) {
				const ib = atom ?? getInlineBlockOfNode(edytor, startNode);
				const island = closest(startNode, '[contenteditable="false"]');
				const first = island && !isNativeInteractiveControl(island) && getBlock(island)?.firstText;
				if (first) return selectText(first, 0);
				if (!ib && textAt(api.projection.start)) return display();
				if (ib) return toAtom(ib);
				return (clearDomSelection(container), clearInline());
			}
			const ov = isCollapsed && overlayAt(startNode, start);
			if (ov) {
				const text = getBlock(ov)?.lastText ?? startText;
				return selectText(text, text.length);
			}
			const rawS = getYIndex(startText, startNode, start);
			const rawE = isCollapsed ? rawS : getYIndex(endText, endNode, end);
			const norm = (t: Text, o: number, d: 'forward' | 'backward') =>
				normalizeUtf16Boundary(t.stringContent, o, d);
			const yStart = norm(startText, rawS, isCollapsed ? 'forward' : 'backward');
			let yEnd = isCollapsed ? yStart : endText ? norm(endText, rawE, 'forward') : rawE;
			let restore =
				yStart !== rawS ||
				yEnd !== rawE ||
				(!isCollapsed && startText === endText && yStart === yEnd);
			if (
				!isCollapsed &&
				endText &&
				startText.parent !== endText.parent &&
				endText === endText.parent.firstText &&
				yEnd === 0
			) {
				const prev = visibility.shown(endText.parent, 'blockBefore')?.lastText;
				if (prev?.node?.isConnected) ((endText = prev), (yEnd = prev.length), (restore = true));
			}
			if (startText.parent.isEmpty && yStart > startText.length)
				return selectText(startText, startText.length);
			const between =
				endText && atomAt(edytor.facade, pointOf(startText, yStart), pointOf(endText, yEnd));
			if (between?.kind === 'inline') {
				clearDomSelection(container);
				return select(
					atomSelection(startText.blockId, between.id, isReversed ? 'after' : 'before')
				);
			}
			const next = textValue(startText, yStart, endText ?? startText, yEnd, isReversed);
			const nodeBound =
				!isTextBoundSelectionPoint(anchorNode) ||
				!isTextBoundSelectionPoint(focusNode) ||
				(hasNative() && sameValue(value, next));
			commit(next, 'dom', {
				edge: isCollapsed ? getMarkEdgeSide(startText, startNode, yStart) : undefined,
				nodeBound
			});
			observe();
			if (restore && opts.restoreNormalizedDomRange !== false && endText) {
				if (pointer.dragging) pointer.hold();
				else selectText(startText, yStart, endText, yEnd, isReversed);
			}
		},
		onSelectionChange() {
			const sel = getDomSelectionSnapshot(edytor.node);
			const o = classify(sel);
			if (o === 'echo' || o === 'composition') return;
			if (o === 'drift') return display();
			if (o === 'foreign' && selectedSet.size && sel?.rangeCount && sel.isCollapsed)
				api.placedOver = value;
			api.applySelectionSnapshot(sel);
		},
		init() {
			if (typeof document === 'undefined') return;
			doc = edytor.node?.ownerDocument ?? document;
			doc.addEventListener('selectionchange', api.onSelectionChange);
		},
		destroy() {
			doc?.removeEventListener('selectionchange', api.onSelectionChange);
			doc = null;
		},
		restoreDeadSelectionEndpoints() {
			if (api.expectHistoryRestore || pointer.dragging || edytor.dispatcher.authoring) return;
			const { facade } = edytor;
			const v = value;
			const { start, isCollapsed } = getProj();
			const at = textAt(start);
			const land = (t: SelectionValue) => commit(t, 'repair');
			let dead: string | null;
			if (v.kind === 'blocks') {
				const live = v.ids.filter((id) => facade.isVisibleBlock(id));
				if (live.length === v.ids.length) return;
				if (live.length) return land(blockSelection(live));
				dead = v.ids[0] ?? null;
			} else if (v.kind === 'atom') {
				if (at) return;
				const a = facade.isVisibleBlock(v.blockId) ? anchorLeft(v.blockId) : null;
				if (a) return land(textSelection(a));
				dead = v.blockId;
			} else if (v.kind === 'text') {
				const sh = shown(v);
				if (sh !== v) return land(sh);
				if (at && isCollapsed && v.anchor !== v.focus) {
					const c = anchorLeft(start!.block, start!.offset);
					if (c) return land(textSelection(c));
				}
				if (at) {
					if (lastText && !lastText.isInDocument) display();
					lastText = at.text;
					return;
				}
				dead = lastText?.blockId ?? null;
			} else {
				const vid = facade.virtual();
				if (vid !== null) land(textSelection(anchorLeft(vid)!));
				return;
			}
			if (dead !== null && facade.isVisibleBlock(dead)) return;
			const target = seamValue(dead);
			if (target) land(target);
		}
	};
	const read = (dom: DomSelectionSnapshot | null) => {
		if (!dom || !isOwnPoint(edytor.node, dom.anchorNode) || !isOwnPoint(edytor.node, dom.focusNode))
			return null;
		const isReversed = isBackward(dom);
		const ends = ordered(dom, isReversed);
		const startText = api.getTextOfNode(ends.startNode, ends.start);
		const endText = startText && api.getTextOfNode(ends.endNode, ends.end);
		return { isReversed, ...ends, startText, endText };
	};
	const readTextRange = (dom: DomSelectionSnapshot | null) => {
		const rd = read(dom);
		return rd?.startText && rd.endText
			? textValue(
					rd.startText,
					offsetIn(rd.startText, rd.startNode, rd.start),
					rd.endText,
					offsetIn(rd.endText, rd.endNode, rd.end),
					rd.isReversed
				)
			: null;
	};
	(api as { pointer: SelectionPointer }).pointer = pointer = createSelectionPointer(api);
	return api;
};
