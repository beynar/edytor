import type { Edytor } from '../edytor.svelte.js';
import { Text } from '../text/text.svelte.js';
import {
	getElementFromNode,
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
	createDomRange,
	getActiveElement,
	getDomSelectionSnapshot,
	type DomSelectionSnapshot
} from './domSelection.js';
import type { Block } from '../block/block.svelte.js';
import { SvelteSet } from 'svelte/reactivity';
import { InlineBlock } from '../block/inlineBlock.svelte.js';
import type { EdgeSide, PendingMarks } from '$lib/session/editing/text.js';
import type { RangeEndpoints } from './replaceSelection.js';
import {
	isKindControl,
	isNativeInteractiveControl,
	isOwnPoint
} from '$lib/events/nativeInteractiveControl.js';
import type { Anchor } from '$lib/crdt/text/model.js';
import {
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

/**
 * CRDT-stable anchor for a text position — `{b}` is the home block id of
 * the BACKING text the bound atom lives in (not necessarily the block that
 * displays it — merges/splits reroute display while the anchor stays on
 * the same atoms), `a` the engine anchor carrying the endpoint affinity in
 * its `a` field (`a < 0` = left, `a >= 0` = right). JSON-serializable;
 * replaces the v13 `RelativePosition`. Same wire shape as `DocAnchor` on
 * the facade (`facade.anchorAt`/`facade.resolveAnchor`).
 */
export type TextAnchor = { b: string; a: Anchor };

/**
 * A caret in block offsets: the block and the offset in its content, the
 * offsets `edytor.document.facade` takes (an inline atom counts 1). The
 * public form of a collapsed text selection (`selection.caret`), and what
 * `selection.setCaret` and `dispatcher.caret` take.
 */
export type Caret = { block: Block; offset: number };

/** A text range's endpoints and the texts it covers, in text-segment offsets. @internal */
export type TextRange = RangeEndpoints & { texts: Text[] };

/**
 * Whether a DOM selection runs backward (focus before anchor in document
 * order), comparing boundary points — a focus on an ancestor element of the
 * anchor (`(textElement, childCount)`) is after it.
 */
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
		const r = createDomRange(anchorNode);
		r.setStart(anchorNode, anchorOffset);
		return r.comparePoint(focusNode, focusOffset) < 0;
	} catch {
		return !!(anchorNode.compareDocumentPosition(focusNode) & 2);
	}
};

/** A text suggestion's preview at a DOM point: around it, or the child at either side of it. */
const overlayAt = (node: Node | null, offset: number): HTMLElement | null => {
	const own = getElementFromNode(node)?.closest<HTMLElement>(SYNTHETIC_TEXT_OVERLAY_SELECTOR);
	if (own || !(node instanceof Element)) return own ?? null;
	for (const c of [node.childNodes[offset], node.childNodes[offset - 1]]) {
		if (!(c instanceof HTMLElement)) continue;
		if (c.matches(SYNTHETIC_TEXT_OVERLAY_SELECTOR)) return c;
		const inner = c.querySelector<HTMLElement>(SYNTHETIC_TEXT_OVERLAY_SELECTOR);
		if (inner) return inner;
	}
	return null;
};

/** The one inline atom between the end of `start` and the start of `end`, in one block. */
const atomBetween = (start: Text, end: Text | null, yStart: number, yEnd: number) => {
	if (!end || start.parent !== end.parent || yStart !== start.length || yEnd !== 0) return null;
	const content = start.parent.content;
	const from = content.indexOf(start);
	const part = from !== -1 && content.indexOf(end) === from + 2 ? content[from + 1] : null;
	return part instanceof InlineBlock ? part : null;
};

/** One block's membership of the selected and focused sets, as its own two signals. */
class Membership {
	selected = $state(false);
	focused = $state(false);
}

export class EdytorSelection {
	edytor: Edytor;
	#focused = new SvelteSet<Block>();
	#selected = new SvelteSet<Block>();
	/** The blocks the selection touches (read-only: `select()` keeps it). */
	get focusedBlocks(): ReadonlySet<Block> {
		return this.#focused;
	}
	/**
	 * The selected blocks as clicked: a grip-selected list is one block
	 * (read-only: `select()` keeps it).
	 */
	get selectedBlocks(): ReadonlySet<Block> {
		return this.#selected;
	}
	/**
	 * The blocks a command over the block selection acts on, in document
	 * order: the selected blocks, a selected list or code block with its
	 * whole subtree (`sel.blocks.exact`). Delete, cut, copy and Turn into read it.
	 */
	get selectedMembers(): Block[] {
		return visibility.selectedMembers(this.edytor);
	}
	selectedInlineBlock = new SvelteSet<InlineBlock>();
	/** @internal */
	inlineBlockDeletionTarget: InlineBlock | null = null;
	/** @internal */
	/**
	 * Set for the synchronous window of THIS view's history command
	 * (`session/history`): the replay commits under the history's origin, so
	 * the remote-apply and repair restores stand aside — the view's recorded
	 * value is selected right after.
	 * @internal
	 */
	expectHistoryRestore = false;
	/** @internal */
	/** @internal The selection under a pointer: a press, its drag and its release. */
	readonly pointer: SelectionPointer;
	/**
	 * The selection: a value — none, a text range of two anchors,
	 * one inline atom, or a set of block ids. Read-only: only `select()`
	 * replaces it.
	 */
	get value(): SelectionValue {
		return this.#value;
	}
	#value = $state.raw<SelectionValue>(noSelection);
	/** @internal */
	/** @internal Advanced by every `select()`. */
	epoch = 0;
	/** @internal */
	/**
	 * Advanced by every `select()` that did not come from the DOM: the
	 * projector displays the current value after the flush.
	 * @internal
	 */
	request = $state(0);
	/** @internal */
	/** @internal The last display request came from a user-input frame: the display may scroll. */
	scrollOnDisplay = false;
	/** @internal */
	/** @internal The intent serial (gestures but `input`) when the last display was requested. */
	requestSerial = 0;
	/** @internal */
	/**
	 * The block selection value over which the DOM caret was put — a primary
	 * pointer press in the editor, or a foreign `selectionchange` (a script's,
	 * no gesture) showing a collapsed caret in it (the block selection itself
	 * ignores both): a
	 * collapsed DOM caret a paste finds over it is the user's only then
	 * (`onPaste`), never the one a browser makes up at the editable's start
	 * when the block selection shows no DOM range (for the paste's own keys).
	 * @internal
	 */
	placedOver: SelectionValue | null = null;

	/** The projection of the current value at the current document version. */
	get projection(): SelectionProjection {
		void this.edytor.valueRevision;
		return project(this.#value, this.edytor.facade);
	}
	/** @internal */
	/** @internal The mark-edge side the DOM showed the current caret with (`marksForInsertion`). */
	get edge(): EdgeSide | undefined {
		return this.#getEdge();
	}
	#getEdge!: () => EdgeSide | undefined;
	/** @internal */
	/** @internal Focus is in a void block's own `input` or `textarea`. */
	get voidField(): boolean {
		return (
			this.projection.voidRoot !== null &&
			/^(input|textarea)$/i.test(getActiveElement(this.edytor.node)?.tagName ?? '')
		);
	}
	/**
	 * The collapsed text caret in block offsets (`{ block, offset }`, an
	 * inline atom counting 1), or `null` when the selection is not a caret
	 * (a range, an atom, blocks, none). Not reactive: read it when you need it.
	 */
	get caret(): Caret | null {
		const { start, isCollapsed, kind } = this.projection;
		const block =
			kind === 'text' && isCollapsed && start ? this.edytor.idToBlock.get(start.block) : undefined;
		return block ? { block, offset: start!.offset } : null;
	}
	/** The marks the next insertion at the caret takes (values kept). */
	get pending(): PendingMarks | undefined {
		return this.#value.kind === 'text' ? (this.#value.pending as PendingMarks) : undefined;
	}
	/**
	 * A pointer drag is in progress (a press in the host, until its release):
	 * the projector does not display under it, and the overlay chrome
	 * (block handles, column resize bands) takes no pointer, so the native
	 * selection is computed against the host. Reactive.
	 */
	get dragging() {
		return this.pointer.dragging;
	}

	/** @internal */
	/**
	 * The text segment and the offset in it that a projection point shows
	 * (`block.textAtOffset`, the one offset → segment mapper).
	 * @internal
	 */
	textAt!: (point: SelectionPoint | null | undefined) => SelectionInsertionTarget | null;
	/** @internal */
	/**
	 * A projection's endpoints in text segments (`textAt`) and the texts it
	 * covers (an atom's: the texts on its two sides): what the text-handle
	 * operations take.
	 * @internal
	 */
	textRange!: (projection?: SelectionProjection) => TextRange;
	/**
	 * Replace the selection with `next` (none, a text range of two anchors,
	 * one inline atom, or a set of block ids), keeping the selected and
	 * focused blocks, presence and `onSelectionChange` in step.
	 */
	select!: (next: SelectionValue) => void;
	/** @internal */
	/**
	 * The one commit point: replaces the value, advances the epoch and
	 * applies every side effect once — the selected, atom and focused sets
	 * (hooks and attributes), and, when the value changed, presence and `onSelectionChange`.
	 * `surface` carries the mark-edge side the value was observed with.
	 * @internal
	 */
	commit!: (
		next: SelectionValue,
		cause?: SelectCause,
		surface?: { edge?: EdgeSide; nodeBound?: boolean }
	) => void;
	/**
	 * Select a caret at `caret.offset` of `caret.block` (block offsets, an
	 * inline atom counting 1; clamped to the block's content). A block that
	 * shows no text (a divider) keeps the current value. Displayed after the flush.
	 */
	setCaret!: (caret: Caret | null | undefined) => void;
	/** Stage (or, with `undefined`, clear) the caret's pending marks: a new value, same anchors. */
	stage!: (pending: Marks | undefined) => void;
	/** @internal */
	/**
	 * Keep `block`'s membership as its own signals (a rendered block's
	 * attachment): `isSelected` and `isFocused` then follow only its changes.
	 * Created outside any reactive read — a signal a reaction creates is not
	 * its dependency — and answered only when there.
	 * @internal
	 */
	keep!: (block: Block) => Membership | undefined;
	/** @internal */
	/** Whether `block` is in the selected set (reactive: follows that block's membership). @internal */
	isSelected!: (block: Block) => boolean;
	/** @internal */
	/** Whether `block` is in the focused set (reactive: follows that block's membership). @internal */
	isFocused!: (block: Block) => boolean;
	/** @internal */
	/**
	 * A text value from block-offset points (an inline atom counting 1): the
	 * start binds right (boundary inserts stay outside), the end and a caret
	 * bind left; `none` when the start does not anchor (the root, an unknown block).
	 * @internal
	 */
	valueAt!: (
		start: SelectionPoint,
		end?: SelectionPoint,
		isReversed?: boolean,
		startAffinity?: 'left' | 'right'
	) => SelectionValue;
	/**
	 * A text value from wrapper endpoints (offsets inside text segments): the
	 * start binds right (boundary inserts stay outside), the end and a caret
	 * bind left; `none` when the start text is not bound to the document.
	 */
	textValue!: (
		startText: Text,
		yStart: number,
		endText?: Text,
		yEnd?: number,
		isReversed?: boolean,
		startAffinity?: 'left' | 'right'
	) => SelectionValue;
	/** @internal */
	/**
	 * Select from `start` to `end` (block offsets, a caret by default;
	 * `isReversed` makes the end the anchor), else the seam of the start's
	 * block. The projector displays it after the flush.
	 * @internal
	 */
	selectAt!: (start: SelectionPoint, end?: SelectionPoint, isReversed?: boolean) => void;
	/** @internal */
	/**
	 * Select from `yStart` of `startText` to `yEnd` of `endText` (a caret by
	 * default; endpoints in document order, `isReversed` makes the end the
	 * anchor; offsets clamped to each text). The anchors are minted now from
	 * each text's block record, live or not — the atoms of a text that died
	 * to a merge live on in the block that claimed them, so resolution follows
	 * them — else the selection lands at the seam of the start's block. The
	 * projector displays it after the flush.
	 * @internal
	 */
	selectText!: (
		startText: Text | null | undefined,
		yStart: number,
		endText?: Text | null,
		yEnd?: number,
		isReversed?: boolean
	) => void;
	/** @internal */
	/**
	 * Select `block`'s lines (Mod+A, a triple click): from its first shown
	 * line's start to its last's end (a list's items, a code block's lines),
	 * the start bound left so text typed before it stays inside. A block that
	 * shows no line keeps the current value.
	 * @internal
	 */
	selectLines!: (block: Block | null | undefined) => void;
	/** @internal */
	/** @internal Ask the projector to display the current value after the flush. */
	display!: () => void;
	/** @internal */
	/** @internal The mark-edge side a display showed the current value with. */
	observed!: (surface: { edge?: EdgeSide }) => void;
	/** @internal */
	destroy!: () => void;
	/**
	 * Leave an atom selection: a caret at the atom's start (the end of the
	 * text before it), else none. `selectedInlineBlock` and
	 * `inlineBlockDeletionTarget` follow the value (`commit`).
	 */
	clearInlineBlockSelection!: () => void;
	selectInlineBlock!: (inlineBlock: InlineBlock, from?: AtomSide) => void;
	/** @internal */
	getTextOfNode: (node: Node | null, offset?: number) => Text | null;
	/** @internal */
	/** @internal The block whose element holds `node`, in this editor. */
	getBlockOfNode!: (node: Node | null) => Block | null;
	/** @internal */
	init!: () => void;
	/** @internal */
	/**
	 * One classifier (the projector): an echo or a DOM state older than a
	 * display still to land is ignored, and so is a move while a composition
	 * session is live (the IME's; the session's end displays); drift is
	 * displayed again; a foreign write or intent is adopted.
	 * @internal
	 */
	onSelectionChange!: () => void;
	/** @internal */
	applySelectionSnapshot!: (
		selection: DomSelectionSnapshot | null,
		options?: { restoreNormalizedDomRange?: boolean }
	) => void;
	/** @internal */
	/**
	 * Whether the live model selection was derived from a node-bound
	 * native range — the shape whose Shift+Arrow extension is
	 * engine-defined and therefore intercepted by the hotkey layer.
	 * @internal
	 */
	hasNativeNodeSelection!: () => boolean;
	/**
	 * Anchor a text position into the BACKING text that owns the atom at
	 * that display position — the v14 replacement for
	 * `Y.createRelativePositionFromTypeIndex(yText, offset, -1)`.
	 */
	createTextAnchor!: (text: Text, offset: number, affinity?: 'left' | 'right') => TextAnchor | null;
	/**
	 * Resolve a `TextAnchor` → `{text, offset}` (offset within the text
	 * segment).
	 */
	resolveTextAnchor!: (anchor: TextAnchor) => { text: Text; offset: number } | null;
	/**
	 * Displayable (a fact of the rendering layer): the block's own content is mounted
	 * and not hidden by view state — a collapsed toggle's body, a `hidden`
	 * subtree. A phantom content slot (a snippet that renders no `content()`)
	 * never mounts.
	 */
	displayable!: (id: string) => boolean;
	/** The text's computed direction (a Surface fact): arrow and word keys are visual. */
	rtl!: (text: Text) => boolean;
	/** @internal */
	/**
	 * Post-mirror-flush repair of the endpoints this view did not author
	 * (a command that declared its result selection authors its own), through
	 * `select()`. Text endpoints follow their anchors by projection; what is
	 * repaired is a range whose content died (a caret at that point) and a
	 * value that no longer resolves: a block set keeps its live
	 * members, an atom that vanished leaves a caret at its block's start, and
	 * otherwise the selection lands at the seam of the block it last resolved in
	 * (`doc/anchors`: the replicated slot, displayable stops only). The model is
	 * written at once; the projector displays it (also when the text the caret
	 * was displayed in died while its anchor moved on).
	 * @internal
	 */
	restoreDeadSelectionEndpoints!: () => void;
	/** @internal */
	/**
	 * Anchors from a DOM selection, without selecting them: the projector mints
	 * an unobserved native move before a transaction it did not issue.
	 * @internal
	 */
	mint!: (snapshot: DomSelectionSnapshot) => SelectionValue | null;

	constructor(edytor: Edytor, edytorOnSelectionChange?: (selection: EdytorSelection) => void) {
		this.edytor = edytor;
		const pointer = (this.pointer = createSelectionPointer(this));
		const members = new WeakMap<Block, Membership>();
		let doc: Document | null = null;
		let surface: { value: SelectionValue; edge?: EdgeSide; nodeBound?: boolean } | null = null;
		let lastText: Text | null = null;

		const getText = (this.getTextOfNode = getTextOfNode.bind(this));
		const getBlock = (this.getBlockOfNode = (node) => edytor.surface.blockOf(node));
		const textAt = (this.textAt = (p) =>
			(p && edytor.idToBlock.get(p.block)?.textAtOffset(p.offset)) || null);
		const display = (this.display = () => {
			this.scrollOnDisplay = edytor.isHandlingUserInput && edytor.suppressCaretScrollDepth === 0;
			this.requestSerial = edytor.intentSerial;
			this.request++;
		});
		const createAnchor = (this.createTextAnchor = (text, offset, affinity = 'left') => {
			const { block, offset: at } = pointOf(text, offset);
			return edytor.facade.anchorAt(block, at, affinity);
		});
		const displayable = (this.displayable = (id) => {
			const node = edytor.idToBlock
				.get(id)
				?.content.find((p): p is Text => p instanceof Text && p.node != null)?.node;
			return !!node && !node.closest(visibility.HIDDEN);
		});
		const seamValue = (dead: string | null): SelectionValue | null => {
			const at = seam(edytor.facade, dead, displayable);
			const a = at && edytor.facade.anchorAt(at.block, at.offset, 'left');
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
			const [first, last] = isReversed
				? (['last', 'first'] as const)
				: (['first', 'last'] as const);
			const a = moved(isReversed ? end : start, next.anchor, first);
			const f = caret ? a : moved(isReversed ? start : end, next.focus, last);
			return a === next.anchor && f === next.focus
				? next
				: a && f
					? textSelection(a, f, next.pending)
					: this.#value;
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
		const commit: EdytorSelection['commit'] = (this.commit = (next, cause = 'model', surf) => {
			const prev = this.#value;
			next = shown(next);
			if (prev.kind === 'text' && prev.pending && next.kind === 'text' && !('pending' in next)) {
				const a = project(prev, edytor.facade);
				if (a.start && sameEnds(a, project(next, edytor.facade)))
					next = textSelection(next.anchor, next.focus, prev.pending);
			}
			const changed = !sameValue(prev, next);
			if (changed) this.#value = next;
			const value = this.#value;
			this.epoch++;
			if (cause === 'repair') edytor.surface.update();
			else if (cause !== 'dom') display();
			if (surf) surface = { value, ...surf };
			const proj = project(value, edytor.facade);
			const handles = edytor.idToBlock;
			const blocksOf = (ids: readonly string[]) => ids.flatMap((id) => handles.get(id) ?? []);
			const atom =
				value.kind === 'atom' && proj.start ? handles.atom(value.blockId, value.atomId) : undefined;
			sync(this.#selected, blocksOf(value.kind === 'blocks' ? value.ids : []), 'selected');
			sync(
				this.#focused,
				blocksOf(
					value.kind === 'text' ? proj.blocks : value.kind === 'atom' ? [value.blockId] : []
				),
				'focused'
			);
			if (atom !== this.inlineBlockDeletionTarget || (!atom && this.selectedInlineBlock.size)) {
				this.selectedInlineBlock.clear();
				if (atom) this.selectedInlineBlock.add(atom);
				this.inlineBlockDeletionTarget = atom ?? null;
			}
			edytor.history?.selected(value);
			const start = textAt(proj.start);
			if (start) lastText = start.text;
			if (!changed) return;
			if (!edytor.destroyed) {
				const focus = proj.isReversed ? proj.start : proj.end;
				edytor.presence?.write(serialize(value, proj), focus?.block ?? null);
			}
			edytorOnSelectionChange?.(this);
			for (const p of edytor.plugins) p.onSelectionChange?.(this);
		});
		const select = (this.select = (next) => commit(next));
		const valueAt: EdytorSelection['valueAt'] = (this.valueAt = (
			start,
			end = start,
			isReversed = false,
			startAffinity
		) => {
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
		});
		const textValue: EdytorSelection['textValue'] = (this.textValue = (
			s,
			ys,
			e = s,
			ye = ys,
			rev = false,
			aff
		) => valueAt(pointOf(s, ys), pointOf(e, ye), rev, aff));
		const selectAt = (this.selectAt = (start, end = start, rev = false) => {
			const v = valueAt(start, end, rev);
			const target = project(v, edytor.facade).start ? v : seamValue(start.block);
			if (target) select(target);
		});
		const selectText = (this.selectText = (s, ys, e = s ?? null, ye = ys, rev = false) => {
			if (!s || !e) return;
			const at = (t: Text, o: number) => pointOf(t, Math.min(Math.max(o, 0), t.length));
			selectAt(at(s, ys), at(e, ye), rev);
		});
		const selectInlineBlock = (this.selectInlineBlock = (ib, from = 'before') =>
			select(atomSelection(ib.parent.id, ib.id, from)));
		const clearInline = (this.clearInlineBlockSelection = () => {
			if (this.#value.kind !== 'atom') return;
			const { start } = this.projection;
			select(start ? valueAt(start) : noSelection);
		});
		const hasNative = (this.hasNativeNodeSelection = () =>
			surface?.value === this.#value && surface.nodeBound === true);
		const read = (dom: DomSelectionSnapshot | null) => {
			if (
				!dom ||
				!isOwnPoint(edytor.node, dom.anchorNode) ||
				!isOwnPoint(edytor.node, dom.focusNode)
			)
				return null;
			const isReversed = isBackward(dom);
			const ends = ordered(dom, isReversed);
			const startText = getText(ends.startNode, ends.start);
			const endText = startText && getText(ends.endNode, ends.end);
			return { isReversed, ...ends, startText, endText };
		};

		this.#getEdge = () => (surface?.value === this.#value ? surface.edge : undefined);
		this.textRange = (proj = this.projection) => {
			const start = textAt(proj.start);
			const end = textAt(proj.end);
			const handles = edytor.idToBlock;
			const texts =
				proj.kind === 'atom'
					? [start, end].flatMap((a) => (a ? [a.text] : []))
					: proj.segments.flatMap((p) =>
							p.kind === 'text' && handles.has(p.block) ? [handles.text(p.block, p.segOrd)] : []
						);
			return {
				startText: start?.text ?? null,
				yStart: start?.offset ?? 0,
				endText: end?.text ?? null,
				yEnd: end?.offset ?? 0,
				texts
			};
		};
		this.setCaret = (c) => c && selectAt({ block: c.block.id, offset: Math.max(0, c.offset) });
		this.stage = (pending) => {
			if (this.#value.kind === 'text') select(Object.freeze({ ...this.#value, pending }));
		};
		this.keep = (block) => {
			let m = members.get(block);
			if (m || $effect.tracking()) return m;
			m = new Membership();
			m.selected = this.#selected.has(block);
			m.focused = this.#focused.has(block);
			members.set(block, m);
			return m;
		};
		this.isSelected = (b) => members.get(b)?.selected ?? this.#selected.has(b);
		this.isFocused = (b) => members.get(b)?.focused ?? this.#focused.has(b);
		this.selectLines = (block) => {
			const [first, last] = block ? [shownText(block, 'first'), shownText(block, 'last')] : [];
			if (first && last) select(textValue(first, 0, last, last.length, false, 'left'));
		};
		this.observed = (surf) => (surface = { value: this.#value, nodeBound: hasNative(), ...surf });
		this.resolveTextAnchor = (anchor) => {
			const r = edytor.facade?.resolveAnchor(anchor);
			return r ? textAt({ block: r.blockId, offset: r.offset }) : null;
		};
		this.rtl = (text) =>
			!!text.node?.isConnected && getComputedStyle(text.node).direction === 'rtl';
		this.applySelectionSnapshot = (sel, opts = {}) => {
			if (pointer.dragging && pointer.dragAcross(sel)) return;
			if (this.#selected.size > 0 && !(pointer.dragging && pointer.across)) return;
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
			const toAtom = (ib: InlineBlock, from?: AtomSide) => {
				clearDomSelection(container);
				selectInlineBlock(ib, from);
			};
			if (!startText) {
				const ib = atom ?? getInlineBlockOfNode(edytor, startNode);
				const island = getElementFromNode(startNode)?.closest('[contenteditable="false"]');
				const first = island && !isNativeInteractiveControl(island) && getBlock(island)?.firstText;
				if (first) return selectText(first, 0);
				if (!ib && textAt(this.projection.start)) return display();
				if (ib) return toAtom(ib);
				clearDomSelection(container);
				return clearInline();
			}
			const ov = isCollapsed && overlayAt(startNode, start);
			if (ov) {
				const text = getBlock(ov)?.lastText ?? startText;
				return selectText(text, text.length);
			}
			const rawS = getYIndex(startText, startNode, start);
			const rawE = isCollapsed ? rawS : getYIndex(endText, endNode, end);
			const yStart = normalizeUtf16Boundary(
				startText.stringContent,
				rawS,
				isCollapsed ? 'forward' : 'backward'
			);
			let yEnd = isCollapsed
				? yStart
				: endText
					? normalizeUtf16Boundary(endText.stringContent, rawE, 'forward')
					: rawE;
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
				if (prev?.node?.isConnected) {
					endText = prev;
					yEnd = prev.length;
					restore = true;
				}
			}
			if (startText.parent.isEmpty && yStart > startText.length)
				return selectText(startText, startText.length);
			const between = atomBetween(startText, endText, yStart, yEnd);
			if (between) return toAtom(between, isReversed ? 'after' : 'before');
			const value = textValue(startText, yStart, endText ?? startText, yEnd, isReversed);
			const nodeBound =
				!isTextBoundSelectionPoint(anchorNode) ||
				!isTextBoundSelectionPoint(focusNode) ||
				(hasNative() && sameValue(this.#value, value));
			commit(value, 'dom', {
				edge: isCollapsed ? getMarkEdgeSide(startText, startNode, yStart) : undefined,
				nodeBound
			});
			edytor.projector.observe();
			if (restore && opts.restoreNormalizedDomRange !== false && endText) {
				if (pointer.dragging) pointer.hold();
				else selectText(startText, yStart, endText, yEnd, isReversed);
			}
		};
		const onSelectionChange = (this.onSelectionChange = () => {
			const sel = getDomSelectionSnapshot(edytor.node);
			const obs = edytor.projector.classify(sel);
			if (obs === 'echo' || obs === 'composition') return;
			if (obs === 'drift') return display();
			if (obs === 'foreign' && this.#selected.size && sel?.rangeCount && sel.isCollapsed)
				this.placedOver = this.#value;
			this.applySelectionSnapshot(sel);
		});
		this.init = () => {
			if (typeof document === 'undefined') return;
			doc = edytor.node?.ownerDocument ?? document;
			doc.addEventListener('selectionchange', onSelectionChange);
		};
		this.destroy = () => {
			doc?.removeEventListener('selectionchange', onSelectionChange);
			doc = null;
		};
		this.restoreDeadSelectionEndpoints = () => {
			if (this.expectHistoryRestore || pointer.dragging || edytor.dispatcher.authoring) return;
			const value = this.#value;
			const { facade } = edytor;
			const { start, isCollapsed } = this.projection;
			const at = textAt(start);
			const land = (t: SelectionValue) => commit(t, 'repair');
			let dead: string | null;
			if (value.kind === 'blocks') {
				const live = value.ids.filter((id) => facade.isVisibleBlock(id));
				if (live.length === value.ids.length) return;
				if (live.length) return land(blockSelection(live));
				dead = value.ids[0] ?? null;
			} else if (value.kind === 'atom') {
				if (at) return;
				const a = facade.isVisibleBlock(value.blockId)
					? facade.anchorAt(value.blockId, 0, 'left')
					: null;
				if (a) return land(textSelection(a));
				dead = value.blockId;
			} else if (value.kind === 'text') {
				const sh = shown(value);
				if (sh !== value) return land(sh);
				if (at && isCollapsed && value.anchor !== value.focus) {
					const c = facade.anchorAt(start!.block, start!.offset, 'left');
					if (c) return land(textSelection(c));
				}
				if (at) {
					if (lastText && !lastText.isInDocument) display();
					lastText = at.text;
					return;
				}
				dead = lastText?.blockId ?? null;
			} else {
				const v = facade.virtual();
				if (v !== null) land(textSelection(facade.anchorAt(v, 0, 'left')!));
				return;
			}
			if (dead !== null && facade.isVisibleBlock(dead)) return;
			const target = seamValue(dead);
			if (target) land(target);
		};
		this.mint = (snap) => {
			const rd = read(snap);
			if (!rd?.startText || !rd.endText) return null;
			return textValue(
				rd.startText,
				offsetIn(rd.startText, rd.startNode, rd.start),
				rd.endText,
				offsetIn(rd.endText, rd.endNode, rd.end),
				rd.isReversed
			);
		};
	}
}
