import type { BlockId, ContentRun } from '$lib/crdt/index.js';
import { partsOf, segmentAt } from '$lib/crdt/parts.js';
import type { DocAnchor, EdytorDoc } from '$lib/crdt/edytor-doc.js';
import { jsonEquals } from '$lib/utils/json.js';
import type { Text } from '$lib/text/text.svelte.js';

export type Marks = Record<string, unknown>;

export type SelectionValue =
	| { readonly kind: 'none' }
	| {
			readonly kind: 'text';
			readonly anchor: DocAnchor;
			readonly focus: DocAnchor;
			/** Marks the next insertion at a caret takes (values kept); cleared when the caret moves. */
			readonly pending?: Marks;
	  }
	| {
			readonly kind: 'atom';
			readonly blockId: BlockId;
			readonly atomId: string;
			/** The side the selection is anchored on: a Shift key extends from it. */
			readonly from: AtomSide;
	  }
	| { readonly kind: 'blocks'; readonly ids: readonly BlockId[] };

export const noSelection: SelectionValue = Object.freeze({ kind: 'none' });

export const textSelection = (
	anchor: DocAnchor,
	focus: DocAnchor = anchor,
	pending?: Marks
): SelectionValue =>
	Object.freeze({ kind: 'text', anchor, focus, ...(pending ? { pending } : {}) });

/** Where an atom selection is anchored: a click or a host selects from `before`. */
export type AtomSide = 'before' | 'after';

export const atomSelection = (
	blockId: BlockId,
	atomId: string,
	from: AtomSide = 'before'
): SelectionValue => Object.freeze({ kind: 'atom', blockId, atomId, from });

export const blockSelection = (ids: readonly BlockId[]): SelectionValue =>
	Object.freeze({ kind: 'blocks', ids: Object.freeze([...ids]) });

/** A position within one document version: block id + display offset (an atom counts 1). */
export type SelectionPoint = { block: BlockId; offset: number };

/** A point inside a text segment (its block's `ordinal`-th) as a block-offset point. */
export const pointOf = (text: Text, offset: number): SelectionPoint => ({
	block: text.blockId,
	offset: text.segStart + offset
});

export const comparePoints = (
	doc: Pick<EdytorDoc, 'compare'>,
	a: SelectionPoint,
	b: SelectionPoint
) => (a.block === b.block ? a.offset - b.offset : doc.compare(a.block, b.block));

type TextRun = Extract<ContentRun, { kind: 'text' }>;

/** One content part of a block: a text segment (between atoms, possibly empty) or an inline atom. */
export type SelectionSegment =
	| {
			block: BlockId;
			kind: 'text';
			segOrd: number;
			start: number;
			end: number;
			runs: readonly TextRun[];
	  }
	| { block: BlockId; kind: 'inline'; id: string; start: number; end: number };
type TextSegment = Extract<SelectionSegment, { kind: 'text' }> & { readonly text?: string };

/** The inline atom spanning `[start, end]` in one block, or `null`. */
export const atomAt = (doc: Pick<EdytorDoc, 'runs'>, start: SelectionPoint, end: SelectionPoint) =>
	start.block === end.block && end.offset - start.offset === 1
		? (partsOf(doc.runs(start.block)).find(
				(p) => p.kind === 'inline' && p.start === start.offset
			) ?? null)
		: null;

export type SelectionProjection = {
	kind: SelectionValue['kind'];
	/** Endpoints in document order; `null` when no endpoint resolves at this version. */
	start: SelectionPoint | null;
	end: SelectionPoint | null;
	isCollapsed: boolean;
	isReversed: boolean;
	/** Blocks from the start block to the end block in document order. */
	blocks: BlockId[];
	/** Content parts from the start point's text segment to the end point's. */
	segments: SelectionSegment[];
	isAtStartOfText: boolean;
	isAtEndOfText: boolean;
	isAtStartOfBlock: boolean;
	isAtEndOfBlock: boolean;
	isTextSpanning: boolean;
	isBlockSpanning: boolean;
	islandRoot: BlockId | null;
	voidRoot: BlockId | null;
	/** Lazy: the marks at the caret (the character before it; offset 0 → the first run) or at the range's start edge. */
	readonly marks: Marks;
	/** Lazy: the selected text (text segments only). */
	readonly content: string;
};

/** The document reads a projection needs (the facade satisfies it). */
export type ProjectionDoc = Pick<
	EdytorDoc,
	| 'version'
	| 'resolveAnchor'
	| 'compare'
	| 'order'
	| 'runs'
	| 'ancestorsOf'
	| 'isIsland'
	| 'isVoid'
	| 'isVisibleBlock'
>;

/** A block's content parts; always text first and last, one text segment between two atoms. */
export const segmentsOf = (doc: ProjectionDoc, block: BlockId): SelectionSegment[] =>
	partsOf(doc.runs(block)).map((part) => ({ ...part, block }));

const EMPTY: Omit<SelectionProjection, 'kind' | 'marks' | 'content'> = {
	start: null,
	end: null,
	isCollapsed: true,
	isReversed: false,
	blocks: [],
	segments: [],
	isAtStartOfText: false,
	isAtEndOfText: false,
	isAtStartOfBlock: false,
	isAtEndOfBlock: false,
	isTextSpanning: false,
	isBlockSpanning: false,
	islandRoot: null,
	voidRoot: null
};

const lazy = (
	fields: Omit<SelectionProjection, 'marks' | 'content'>,
	marks: () => Marks,
	content: () => string
) => {
	let m: Marks | undefined;
	let c: string | undefined;
	return Object.defineProperties(fields, {
		marks: { enumerable: true, get: () => (m ??= marks()) },
		content: { enumerable: true, get: () => (c ??= content()) }
	}) as SelectionProjection;
};

/** Marks over `[from, to)` of a text segment, or of the run holding `from` when empty (union, later runs win). */
const marksOver = (seg: TextSegment, from: number, to: number): Marks => {
	const marks: Marks = {};
	let offset = seg.start;
	let entered = false;
	for (const run of seg.runs) {
		const end = offset + run.text.length;
		if (!entered && from >= offset && from < end) entered = true;
		else if (entered && offset >= to) break;
		if (entered) Object.assign(marks, run.marks ?? {});
		offset = end;
	}
	return marks;
};

/** Project a range between two resolved points (in any order) at the current version. */
const projectRange = (
	doc: ProjectionDoc,
	kind: SelectionValue['kind'],
	anchor: SelectionPoint,
	focus: SelectionPoint,
	atomic: boolean
): SelectionProjection => {
	const order = comparePoints(doc, anchor, focus);
	const isReversed = order > 0;
	const [start, end] = isReversed ? [focus, anchor] : [anchor, focus];
	const isCollapsed = !atomic && order === 0;
	const single = start.block === end.block;
	let blocks: BlockId[];
	let startSegs: SelectionSegment[];
	let endSegs: SelectionSegment[];
	let all: SelectionSegment[];
	if (single) {
		blocks = [start.block];
		all = startSegs = endSegs = segmentsOf(doc, start.block);
	} else {
		const ids = doc.order();
		const from = ids.indexOf(start.block);
		const to = from < 0 ? -1 : ids.indexOf(end.block, from);
		blocks = from < 0 ? [start.block] : ids.slice(from, to < 0 ? undefined : to + 1);
		const lists = blocks.map((id) => segmentsOf(doc, id));
		startSegs = lists[0]!;
		endSegs = blocks.at(-1) === end.block ? lists.at(-1)! : segmentsOf(doc, end.block);
		all = lists.flat();
	}
	const first = segmentAt(startSegs, start.offset);
	const last = segmentAt(endSegs, end.offset);
	const from = all.indexOf(first);
	const to = all.indexOf(last);
	const segments =
		from !== -1 && to >= from ? all.slice(from, to + 1) : first === last ? [first] : [first, last];
	const ancestry = [start.block, ...doc.ancestorsOf(start.block)];
	return lazy(
		{
			kind,
			start,
			end,
			isCollapsed,
			isReversed,
			blocks,
			segments,
			isAtStartOfText: start.offset === first.start,
			isAtEndOfText: end.offset === last.end,
			isAtStartOfBlock: first.segOrd === 0 && start.offset === 0,
			isAtEndOfBlock: last === endSegs.at(-1) && end.offset === last.end,
			isTextSpanning: first !== last,
			isBlockSpanning: !single,
			islandRoot: ancestry.find((id) => doc.isIsland(id)) ?? null,
			voidRoot: ancestry.find((id) => doc.isVoid(id)) ?? null
		},
		() => {
			if (atomic) return {};
			const endOff = first === last ? end.offset : first.end;
			return marksOver(
				first,
				start.offset === endOff ? Math.max(start.offset - 1, first.start) : start.offset,
				endOff
			);
		},
		() =>
			isCollapsed
				? ''
				: segments
						.filter((s): s is TextSegment => s.kind === 'text')
						.map((s) =>
							s.text!.slice(
								(s === first ? start.offset : s.start) - s.start,
								(s === last ? end.offset : s.end) - s.start
							)
						)
						.join('')
	);
};

const compute = (doc: ProjectionDoc, value: SelectionValue): SelectionProjection => {
	const none = (): SelectionProjection => ({ ...EMPTY, kind: value.kind, marks: {}, content: '' });
	if (value.kind === 'text') {
		const a = doc.resolveAnchor(value.anchor);
		const f = value.focus === value.anchor ? a : doc.resolveAnchor(value.focus);
		const anchor = a ?? f;
		const focus = f ?? a;
		if (!anchor || !focus) return none();
		return projectRange(
			doc,
			'text',
			{ block: anchor.blockId, offset: anchor.offset },
			{ block: focus.blockId, offset: focus.offset },
			false
		);
	}
	if (value.kind === 'blocks') {
		const ids = value.ids.filter((id) => doc.isVisibleBlock(id)).sort((x, y) => doc.compare(x, y));
		if (!ids.length) return none();
		const lastId = ids.at(-1)!;
		return projectRange(
			doc,
			'blocks',
			{ block: ids[0]!, offset: 0 },
			{ block: lastId, offset: segmentsOf(doc, lastId).at(-1)!.end },
			true
		);
	}
	if (value.kind === 'atom' && doc.isVisibleBlock(value.blockId)) {
		const atom = segmentsOf(doc, value.blockId).find(
			(s) => s.kind === 'inline' && s.id === value.atomId
		);
		if (!atom) return none();
		return {
			...EMPTY,
			kind: 'atom',
			start: { block: value.blockId, offset: atom.start },
			end: { block: value.blockId, offset: atom.end },
			isCollapsed: false,
			blocks: [value.blockId],
			segments: [atom],
			marks: {},
			content: ''
		};
	}
	return none();
};

const memo = new WeakMap<
	SelectionValue,
	{ doc: ProjectionDoc; version: number; projection: SelectionProjection }
>();

/** The projection of `value` at the document's current version, memoized per (value, version). */
export const project = (value: SelectionValue, doc: ProjectionDoc): SelectionProjection => {
	const version = doc.version;
	const hit = memo.get(value);
	if (hit && hit.doc === doc && hit.version === version) return hit.projection;
	const projection = compute(doc, value);
	memo.set(value, { doc, version, projection });
	return projection;
};

/** Two projections show the same endpoints (block and offset; two unresolved ones count as the same). */
export const sameEnds = (a: SelectionProjection, b: SelectionProjection) =>
	a.start?.block === b.start?.block &&
	a.start?.offset === b.start?.offset &&
	a.end?.block === b.end?.block &&
	a.end?.offset === b.end?.offset;

/** Why a selection was written. */
export type SelectCause = 'dom' | 'model' | 'repair' | 'history';

/**
 * Value equality: kind, anchors (item + side), ids, pending marks. A value
 * is plain JSON (anchors, ids, marks), so it is the JSON equality.
 */
export const sameValue: (a: SelectionValue, b: SelectionValue) => boolean = jsonEquals;

/**
 * The presence payload: anchors only. A text range publishes its
 * endpoints in document order with collapsed/reversed; a block set its ids;
 * an atom its block and id; `none` publishes nothing.
 */
export type PresenceSelection =
	| { start: DocAnchor; end: DocAnchor; collapsed: boolean; reversed: boolean }
	| { blocks: BlockId[] }
	| { atom: string; block: BlockId };

/**
 * A text value's anchors as (start, end). A range an edit collapsed has no
 * order left; its anchors keep the roles they were minted with (a start
 * binds right, an end binds left), so the start stays the start.
 */
export const anchorsInOrder = (
	value: Extract<SelectionValue, { kind: 'text' }>,
	projection: SelectionProjection
): [DocAnchor, DocAnchor] =>
	projection.isReversed ||
	(projection.isCollapsed &&
		value.anchor !== value.focus &&
		value.anchor.a.a < 0 &&
		value.focus.a.a >= 0)
		? [value.focus, value.anchor]
		: [value.anchor, value.focus];

export const serialize = (
	value: SelectionValue,
	projection: SelectionProjection
): PresenceSelection | null => {
	if (value.kind === 'text') {
		const [start, end] = anchorsInOrder(value, projection);
		return { start, end, collapsed: projection.isCollapsed, reversed: projection.isReversed };
	}
	if (value.kind === 'blocks') return { blocks: [...value.ids] };
	if (value.kind === 'atom') return { atom: value.atomId, block: value.blockId };
	return null;
};
