import { max, min, newSet } from '../../utils/collections.js';
import type { EngineApi, EngineDoc, EngineItemRef, EngineNode } from '../engine-api.js';
import {
	BLOCK_NODE,
	CONTENT,
	CONTENT_NODE,
	DEL_PREFIX,
	hasDeleteMark,
	ID,
	INLINE_NODE,
	isNodeLike,
	NONCE,
	REGISTRY_KEY,
	TYPE,
	WITHDRAW_PREFIX
} from '../schema.js';
import { nonceOf } from '../rand.js';
import { indexOf } from '../text/runs.js';
import { Y } from '../engine.js';
import { writeRunMarks } from '../text/marks.js';
import {
	blockTextOf,
	insertAt,
	locate,
	ownedLength,
	claimInto,
	keepBacking,
	writerClock,
	DEAD,
	deleteClaims,
	newNode,
	ownText as ownTextOf,
	splitAt,
	type Ownership,
	type TextBlockRec
} from '../text/model.js';
import { cloneJsonSafe } from '../../utils/json.js';
import { dataWrites, patchWrites, writeData } from '../data.js';
import { incarnationNode, isIncarnationId } from '../incarnations.js';
import { engineOps, firstItem } from '../structs.js';
import {
	anchorOf,
	isBlockSlot,
	isRecord,
	nodeOf,
	placeAfter,
	sameUnit,
	shownBy,
	stampOf,
	triples,
	unitOf,
	unitsOf,
	type BlockSlot,
	type Entry,
	type Unit,
	type SeqItem,
	type Stamp
} from './slots.js';
import { ownerOfNode, slotOwner, type Edge, type SlotRef } from './resolve.js';

/** Logical block identifier — caller-assigned, immutable per block. */
export type BlockId = string;
/**
 * Where a block goes: `parent` = logical block id or `null` for root;
 * `index` among its children. `moveBlocks` counts them without the moved
 * blocks (within one parent, one place right of index `i` is `i + 1`).
 */
export type Destination = { parent: BlockId | null; index: number };
/** One inline content element in a block spec / projection. */
export type ContentItem =
	| { kind: 'text'; text: string; marks?: Record<string, unknown> }
	| { kind: 'inline'; id: string; type: string; data?: Record<string, unknown> };
/** Declarative block description used for inserts (and by seeders). */
export type BlockSpec = {
	id: BlockId;
	type: string;
	data?: Record<string, unknown>;
	content?: ContentItem[];
	children?: BlockSpec[];
};
export type InlineSpec = { id: string; type: string; data?: Record<string, unknown> };
/** The tail block's type/data, decided once by a split (default: copied from the source). */
export type SplitTail = { type: string; data?: Record<string, unknown> };
/** Canonical projected block — the comparison surface for convergence. */
export type ProjectedBlock = {
	id: BlockId;
	type: string;
	data?: Record<string, unknown>;
	content: ContentItem[];
	children: ProjectedBlock[];
	/** Set when the registry node could not be read completely. */
	malformed?: true;
};
export type ProjectedDoc = { children: ProjectedBlock[] };

export { REGISTRY_KEY };
export type { SlotRef, Edge } from './resolve.js';
export { promotedRank } from './keys.js';
export {
	bySlot,
	childrenIndex,
	displayParentOf,
	displaySlotOf,
	documentOrder,
	isLiveIn
} from './display.js';
import { bySlot, childrenIndex, displaySlotOf, displayParentOf, isLiveIn } from './display.js';

/**
 * Internal per-block record: the registry node, its home slot (`null`: none
 * found), plus the text-ownership facts (nonce, own text, merge claims).
 */
export type BlockRec = TextBlockRec & {
	type: string;
	data: unknown;
	home: SlotRef | null;
};

/**
 * Resolved placement after acyclic acceptance: the owner of the sequence
 * that shows the block (`null`: the root) and its order key there (an
 * in-memory key, `placement/keys.ts`: never stored).
 */
export type ResolvedPlacement = { parent: BlockId | null; rank: string };

/**
 * Ownership as the display reads it, with the role table's answer for each
 * block's stored kind (`text/runs.ts` `DisplayRoles`). Absent: no roles
 * (pure engine behavior).
 */
export type DisplayOwnership = Ownership & {
	/** @internal */
	cell?: (b: BlockId) => boolean;
	/** @internal Visit the exact units hidden by the display before purging a cell claim. */
	cellSeparators?: (
		b: BlockId,
		visit: (client: number, clock: number, claimClock: number) => void
	) => void;
	childless?: (b: BlockId) => boolean;
	island?: (b: BlockId) => boolean;
	container?: (b: BlockId) => boolean;
	lined?: (b: BlockId) => boolean;
	passes?: (b: BlockId) => boolean;
	sheds?: (owner: BlockId, child: BlockId) => boolean;
	slotRank?: (owner: BlockId, id: BlockId, rank: string) => string | undefined;
	rescue?: (id: BlockId, deadParent: BlockId) => BlockId | undefined;
};

/** One entry of a children list: `reset` — the island it displays out of ({@link displaySlotOf}). */
export type ChildSlot = { id: BlockId; rank: string; reset?: BlockId };

/**
 * The document index as one consistent replicated-state view — the shared
 * currency of commands, anchors, projection and the change report.
 * `blocks`/`own` are always current; `placements`, `kids` (the
 * `childrenIndex` buckets) and `order` are rebuilt lazily, so pure-content
 * ops never pay for them. Owned by the doc's index (`text/runs.ts`).
 */
export type ModelView = {
	blocks: Map<BlockId, BlockRec>;
	own: DisplayOwnership;
	placements: Map<BlockId, ResolvedPlacement>;
	kids: Map<BlockId | null, ChildSlot[]>;
	/** Document order over `kids` — lazy, like `kids`. */
	order: DocOrder;
	/**
	 * Canonicalize a JSON payload into its shared immutable instance —
	 * deep-frozen and interned by canonical key (so equal payloads are `===`
	 * across `project()`/`contentItems()`/`runs()`). The publication boundary for
	 * item `marks`/`data`: range-read items carry borrowed references
	 * into cursor/checkpoint/replicated state, and substituting the
	 * interned clone is what keeps a caller's mutation out of the engine.
	 */
	intern: <T>(value: T) => T;
	/**
	 * The blocks `owner` displays (itself included while it owns its own
	 * display) — the inverse of `own.ownerOf`, rebuilt with it (a delete
	 * marks what its target displays; a block set deletes many).
	 */
	displays: (owner: BlockId) => readonly BlockId[];
	/** @internal */
	/**
	 * The display edge block `id` shows at, as the index accepts it (its
	 * strongest move record, or — a cycle dropped a later move — an older one
	 * or its home slot); `null` at the root's tail (every edge closes a cycle)
	 * or without a slot. The writes anchor where it shows.
	 * @internal
	 */
	accepted: (id: BlockId) => Edge | null;
};

/**
 * Document order: ONE pre-order over the visible blocks of a children
 * index — `ids` in reading order, `at` the position of each id. Every
 * consumer (ops, view walkers, block selection, clipboard, drag groups)
 * reads this; island sealing is a policy the caller applies on top.
 */
export type DocOrder = { ids: readonly BlockId[]; at: ReadonlyMap<BlockId, number> };

const { isKeptReplaced } = engineOps(Y);

export const registryOf = (doc: EngineDoc): EngineNode => doc.get(REGISTRY_KEY);

export const blockNodeOf = (doc: EngineDoc, id: BlockId): EngineNode | null => {
	const registry = registryOf(doc);
	const v = registry.getAttr(id);
	return isNodeLike(v)
		? v
		: isIncarnationId(id)
			? incarnationNode(registry, id, isKeptReplaced)
			: null;
};

/**
 * The registry node when it carries no delete mark — the DELETED half of
 * deleted-vs-hidden (a block under a deleted parent is hidden, not
 * deleted). Not a targetability answer: ops ask {@link isLive}.
 */
export const liveNodeOf = (doc: EngineDoc, id: BlockId): EngineNode | null => {
	const n = blockNodeOf(doc, id);
	return n && !hasDeleteMark(n) ? n : null;
};

/** {@link isLiveIn} over the doc's current view. */
export const isLive = (doc: EngineDoc, id: BlockId): boolean => isLiveIn(view(doc), id);

/**
 * The history's creation rule (`doc/history.ts`, `hist.undo.withdraw`): an
 * undo never deletes a block the undone step created. Its node and
 * structure (attrs, its home slot in its parent's sequence, the content
 * node) stay and the undoer's withdraw mark is written on it; what the step
 * wrote inside the content node (the undoer's own text, atoms, boundaries,
 * claims) is deleted as usual, and so are the move records and data slots
 * the step wrote in the created node's sequence. The index shows a withdrawn
 * block while it holds another writer's content.
 */
export const withdrawOnUndo =
	(doc: EngineDoc) =>
	(
		item: EngineItemRef,
		stackItem: { inserts: { has(client: number, clock: number): boolean } }
	): boolean => {
		const registry = registryOf(doc);
		const inInserts = (id?: { client: number; clock: number }) =>
			!!id && stackItem.inserts.has(id.client, id.clock);
		const seq = item as { parentSub?: string | null; content?: { arr?: unknown[] } } | null;
		if (seq?.parentSub === null && seq.content?.arr)
			return seq.content.arr.every((v) => {
				if (!isBlockSlot(v)) return false;
				const node = registry.getAttr(v.b);
				return inInserts(isNodeLike(node) ? node._item?.id : undefined);
			});
		let below: EngineItemRef = null;
		let cur = item;
		while (cur?.parent !== registry) {
			below = cur;
			cur = (cur?.parent as EngineNode | undefined)?._item ?? null;
			if (!cur) return false;
		}
		if (cur.parentSub === null || !inInserts(cur.id)) return false;
		if (!below) {
			(cur as { content: { type: EngineNode } }).content.type.setAttr(
				WITHDRAW_PREFIX + doc.clientID,
				true
			);
			return true;
		}
		return below === item ? below.parentSub !== null : below.parentSub !== CONTENT;
	};

/** The doc's index as a `ModelView` — folded up to the open transaction's last write. */
export const view = (doc: EngineDoc): ModelView => indexOf(doc).view();

/** A detached inline-atom node (inputs arrive normalized by the facade's ingress). */
export const buildInline = (atom: InlineSpec): EngineNode => {
	const node = newNode(INLINE_NODE);
	node.setAttr(ID, atom.id);
	node.setAttr(TYPE, atom.type);
	writeData(node, dataWrites(atom.data));
	return node;
};

/**
 * True iff `maybeAncestor` is `id` itself or lies on `id`'s
 * DISPLAY-ancestor chain — the composed relation `owner(parent)`
 * (`displayParentOf`), not the raw placement chain. A merge claim can
 * place a block inside another's display subtree without appearing in
 * its raw ancestry, so the merge refusal must see through the claim
 * redirect — this is exactly the relation the index's placements keep
 * acyclic: a merge that would close a cycle is refused without mutation.
 */
export const isSelfOrDescendant = (
	placements: Map<BlockId, ResolvedPlacement>,
	own: Ownership,
	id: BlockId,
	maybeAncestor: BlockId
): boolean => {
	let cur: BlockId | null = id;
	const seen = newSet<BlockId>();
	while (cur !== null && !seen.has(cur)) {
		if (cur === maybeAncestor) return true;
		seen.add(cur);
		const pl = placements.get(cur);
		if (!pl) break;
		const dp = displayParentOf(own, pl, placements, cur);
		if (dp === DEAD) break;
		cur = dp;
	}
	return false;
};

/**
 * The block slots item `it` shows as `v` reads it: a record's, the units
 * whose block's accepted edge is it, in the order it names them; a slot
 * item's, those shown at home (moved away or not: a cycle may send one back).
 */
const shownIn = (doc: EngineDoc, v: ModelView, it: SeqItem): Entry[] => {
	const registry = registryOf(doc);
	const via = isRecord(it) ? it : null;
	return unitsOf(doc, it, (_, value, unit) => {
		if (!isBlockSlot(value)) return false;
		const b = slotOwner(registry, isKeptReplaced, value.b, unit.c);
		const home = v.blocks.get(b)?.home;
		return !!home && sameUnit(home, unit) && v.accepted(b)?.via === via;
	});
};

/** The entry block `id` displays as in `v` (its home slot, or its unit at the record it shows at), or `null`. */
const anchorIn = (doc: EngineDoc, v: ModelView, id: BlockId): Entry | null => {
	const home = v.blocks.get(id)?.home;
	if (!home) return null;
	const edge = v.accepted(id);
	if (!edge) return anchorOf(doc, home);
	if (!edge.via) {
		const u = unitOf(doc, home);
		return u ? { value: u.value, unit: home, via: null, at: 0 } : null;
	}
	return shownIn(doc, v, edge.via).find((e) => sameUnit(e.unit, home)) ?? null;
};

/** The entry right before `e` in its sequence as `v` reads it (`e`'s record's previous unit, else the nearest shown to the left). */
const beforeIn = (doc: EngineDoc, v: ModelView, e: Entry): Entry | null => {
	const start = e.via ?? unitOf(doc, e.unit)!.item;
	const own = shownIn(doc, v, start);
	const before = !e.via
		? own.findLast((x) => x.unit.k < e.unit.k)
		: e.at > 0
			? (own[e.at - 1] ?? null)
			: undefined;
	if (before !== undefined) return before;
	for (let p = start.left; p !== null; p = p.left) {
		const list = shownIn(doc, v, p);
		if (list.length) return list[list.length - 1]!;
	}
	return null;
};

/**
 * The chain a move record names for the engine's sort (fork patch YP22):
 * the home slots from the root sequence down to unit `u`, outermost first —
 * the slot of the block owning `u`'s sequence, that block's parent's, …
 * Home slots never move, so every writer names one chain for one unit.
 */
const unitChain = (doc: EngineDoc, v: ModelView, u: Unit): Unit[] => {
	const out: Unit[] = [u];
	const item = unitOf(doc, u)?.item;
	let owner = item ? ownerOfNode(registryOf(doc), isKeptReplaced, item.parent as EngineNode) : null;
	for (let n = 0; owner != null && n < 4096; n++) {
		const home = v.blocks.get(owner)?.home;
		if (!home) break;
		out.unshift({ c: home.c, k: home.k });
		owner = home.parent;
	}
	return out;
};

/**
 * Write `slots` (new blocks' home slots) and/or a move of `moved` (their
 * home units, as `client, clock, len` triples) under `parent`, right after
 * the displayed child `left` (`null`: first) and before `right`: into the
 * sequence that holds `left`'s displaying unit (a promoted or claimed
 * neighbour's own parent), after it — or before `right`'s — else into
 * `parent`'s own sequence. `side` is the record's class among the items of
 * its origin (`placement/slots.ts`: `0` after, `1` before).
 */
export const placeBlocks = (
	doc: EngineDoc,
	v: ModelView,
	parent: BlockId | null,
	left: BlockId | null,
	right: BlockId | null,
	slots: readonly BlockSlot[] | null,
	moved: readonly number[] | null = null,
	side = 0,
	part = 0,
	at: Unit | null = null
): void => {
	const l = left === null ? null : anchorIn(doc, v, left);
	const r = l || right === null ? null : anchorIn(doc, v, right);
	const target = l ?? r;
	placeAfter(
		doc,
		target ? nodeOf(doc, target) : parent === null ? registryOf(doc) : blockNodeOf(doc, parent)!,
		l ?? (r && beforeIn(doc, v, r)),
		r,
		slots,
		moved,
		side,
		part,
		(first) => unitChain(doc, v, at ?? first),
		(it) => shownIn(doc, v, it)
	);
};

/**
 * The displayed children of `parent` in `v` around display index `index`
 * (the `exclude`d left out): the one before it and the one at it, the
 * neighbours {@link placeBlocks} writes between.
 */
const around = (
	v: ModelView,
	parent: BlockId | null,
	index: number,
	exclude: readonly BlockId[] = []
): [BlockId | null, BlockId | null] => {
	const all = v.kids.get(parent) ?? [];
	const list = exclude.length ? all.filter((k) => !exclude.includes(k.id)) : all;
	const i = max(0, min(index, list.length));
	// A rescued anchor still lives in the deleted row's sequence. Attaching
	// new neighbours there would delete them from the visible grid as well.
	const neighbour = (k: number) => {
		const id = list[k]?.id;
		if (!id) return null;
		const raw = v.placements.get(id)?.parent;
		return raw && raw !== parent && v.own.rescue?.(id, raw) === parent ? null : id;
	};
	return [neighbour(i - 1), neighbour(i)];
};

/**
 * Move `ids` (in order) to display index `index` among `parent`'s children
 * (themselves left out): one record naming their home slots, after the
 * child before that index. `at` is the block the record stands at for the
 * engine's sort of two records at one origin (its home slot; `null`: the
 * first moved) and `part` its order among the records standing there.
 */
export const moveBlocksTo = (
	doc: EngineDoc,
	v: ModelView,
	ids: readonly BlockId[],
	parent: BlockId | null,
	index: number,
	side = 0,
	part = 0,
	at: BlockId | null = null
): void => {
	const units = ids.flatMap((id) => {
		const home = v.blocks.get(id)?.home;
		return home ? [home] : [];
	});
	if (!units.length) return;
	placeBlocks(
		doc,
		v,
		parent,
		...around(v, parent, index, ids),
		null,
		triples(units),
		side,
		part,
		at === null ? null : (v.blocks.get(at)?.home ?? null)
	);
};

/** A detached backing text holding `items`, unmarked ({@link markText} marks it once integrated). */
const textOf = (items: readonly ContentItem[]): EngineNode => {
	const content = newNode(CONTENT_NODE);
	let clen = 0;
	for (const item of items) {
		if (item.kind === 'text') {
			content.insert(clen, item.text);
			clen += item.text.length;
		} else content.insert(clen++, [buildInline(item)]);
	}
	return content;
};

/** The marks of `items`, written as paired operations on their integrated text. */
const markText = (doc: EngineDoc, content: EngineNode, items: readonly ContentItem[]): void =>
	writeRunMarks(
		doc,
		content,
		0,
		items.map((item) =>
			item.kind === 'text' ? { length: item.text.length, marks: item.marks } : { length: 1 }
		)
	);

/**
 * One registry entry: the block node with its own backing text holding
 * `items` (none for a split-born block: its stream lives in the text it was
 * split from) and, in its sequence, its children's home slots in order (each
 * child's node created the same way). Pre-integration writes materialize
 * when the node integrates (the registry write comes last). The block's own
 * home slot is the caller's ({@link placeBlocks}).
 */
const toSlots = (specs: readonly BlockSpec[], split?: Unit | null): BlockSlot[] =>
	specs.map((sp) => (split ? { b: sp.id, s: [split.c, split.k] } : { b: sp.id }));

const createBlock = (
	doc: EngineDoc,
	sp: BlockSpec,
	items: readonly ContentItem[] | null = sp.content ?? [],
	n: number = nonceOf(doc)
) => {
	const node = newNode(BLOCK_NODE);
	node.setAttr(NONCE, n);
	node.setAttr(TYPE, sp.type);
	writeData(node, dataWrites(sp.data));
	const content = items === null ? null : textOf(items);
	if (content) node.setAttr(CONTENT, content);
	const children = sp.children ?? [];
	if (children.length) node.insert(node.length, toSlots(children));
	for (const child of children) createBlock(doc, child);
	registryOf(doc).setAttr(sp.id, node);
	if (content && items!.some((i) => i.kind === 'text' && i.marks)) markText(doc, content, items!);
	return content;
};

// A continuation has no slot. Only the anchor claims it. Keep this empty
// backing and its link out of history just like ownText, so undoing the
// first writer cannot also hide text subsequently appended by another.
const cellTail = (doc: EngineDoc, own: Ownership, anchor: BlockRec) => {
	const writer = doc.clientID,
		start = writerClock(doc, writer);
	let id = 'tail.' + writer + '.' + start;
	while (blockNodeOf(doc, id)) id += '.';
	const text = createBlock(doc, { id, type: anchor.type })!;
	claimInto(own, id, anchor.id);
	keepBacking(doc, writer, start);
	return text;
};

// A merged display ends in another cell's stream. Appending there
// ties the new text to a different row if the original merge is undone.
// Reuse only a continuation directly claimed by this anchor.
export const insertDisplay = (
	doc: EngineDoc,
	v: ModelView,
	id: BlockId,
	offset: number,
	payload: string | EngineNode,
	marks?: Record<string, unknown>
) => {
	const segs = v.own.display(id)!;
	const last = segs.at(-1)!;
	const end = ownedLength(segs);
	let text: EngineNode, idx: number;
	if (last.block !== id && v.own.cell?.(id) && offset >= end) {
		if (last.path.length === 1 && !v.blocks.get(last.block)?.home) ({ text, i1: idx } = last);
		else ((text = cellTail(doc, v.own, v.blocks.get(id)!)), (idx = 0));
	} else
		({
			seg: { text },
			idx
		} = locate(segs, min(offset, end))!);
	insertAt(doc, text, idx, payload, marks);
};

/**
 * Materialize `specs` (whole subtrees, in order) under `parent` at display
 * index `index`: each spec's node with its children, then their home slots
 * in one run after the child before that index. `split`: the boundary of
 * the split these blocks come with (a paste's lines at a split point), their
 * slots' sort key among the slots of one origin ({@link BlockSlot}).
 */
export const insertSpecsAt = (
	doc: EngineDoc,
	v: ModelView,
	parent: BlockId | null,
	index: number,
	specs: readonly BlockSpec[],
	split: Unit | null = null
): void => {
	if (!specs.length) return;
	const [left, right] = around(v, parent, index);
	for (const sp of specs) createBlock(doc, sp);
	placeBlocks(doc, v, parent, left, right, toSlots(specs, split));
};

/**
 * Restore definition (migration only; a first import
 * restores into an empty doc): make `specs` the whole visible document
 * under their own ids, in ONE transaction. An existing id keeps its
 * registry entry: every delete mark is cleared and its type, data,
 * place and content are rewritten in place — its claims deleted, a
 * fresh own text holding the spec's content; a block whose stream still
 * starts at a live boundary gets a new nonce, so that boundary goes inert
 * and the own text is its stream. An absent id is created. Every other
 * block gets this writer's delete mark. The places are written in the
 * tree's order and the rewrites are last-writer-wins attrs, so two replicas
 * restoring the same specs converge on one copy.
 */
export const restoreBlocks = (doc: EngineDoc, specs: BlockSpec[]): void =>
	doc.transact(() => {
		const { blocks, own } = view(doc);
		const keep = newSet<BlockId>();
		const restore = (list: BlockSpec[], parent: BlockId | null): void => {
			let left: BlockId | null = null;
			for (const sp of list) {
				keep.add(sp.id);
				let node = blockNodeOf(doc, sp.id);
				const v = view(doc);
				if (!node) {
					createBlock(doc, { ...sp, children: [] }, []);
					placeBlocks(doc, v, parent, left, null, [{ b: sp.id }]);
					node = blockNodeOf(doc, sp.id)!;
				} else {
					deleteClaims(doc, blocks.get(sp.id)?.claims ?? []);
					const st = own.streamOf(sp.id);
					if (st && st.home !== sp.id) node.setAttr(NONCE, nonceOf(doc));
					const home = v.blocks.get(sp.id)?.home;
					if (home) placeBlocks(doc, v, parent, left, null, null, triples([home]));
				}
				for (const key of [...node.attrKeys()])
					if (key.startsWith(DEL_PREFIX) || key.startsWith(WITHDRAW_PREFIX)) node.deleteAttr(key);
				if (node.getAttr(TYPE) !== sp.type) node.setAttr(TYPE, sp.type);
				writeData(node, patchWrites(node, [{ path: [], value: sp.data ?? {} }]) ?? []);
				const items = sp.content ?? [];
				const text = textOf(items);
				node.setAttr(CONTENT, text);
				markText(doc, text, items);
				left = sp.id;
				restore(sp.children ?? [], sp.id);
			}
		};
		restore(specs, null);
		registryOf(doc).forEachAttr((node: unknown, id: string) => {
			if (!keep.has(id) && isNodeLike(node) && !hasDeleteMark(node))
				node.setAttr(DEL_PREFIX + doc.clientID, true);
		});
	});

/**
 * Does any id of `specs` (whole subtrees) collide — with another spec id,
 * or with any registry entry, live or deleted? The registry is keyed by
 * id, so writing a taken id would replace that block in place.
 */
export const collides = (doc: EngineDoc, specs: readonly BlockSpec[]): boolean => {
	const seen = newSet<BlockId>();
	const stack = [...specs];
	while (stack.length) {
		const sp = stack.pop()!;
		if (seen.has(sp.id) || isIncarnationId(sp.id) || blockNodeOf(doc, sp.id)) return true;
		seen.add(sp.id);
		if (sp.children) stack.push(...sp.children);
	}
	return false;
};

/**
 * The seed writer's bulk insert (the document is written by document
 * operations and, once, by the seed writer — `init`, the local
 * materializer): `specs` (whole subtrees, in list order) at `dest` in one
 * transaction, all-or-nothing — `false` without writing when the parent
 * is not live or any id collides. Document operations never call it:
 * they prepare their inserts (`insertBlocks` in the facade).
 */
export const insertBlocks = (doc: EngineDoc, dest: Destination, specs: BlockSpec[]): boolean =>
	!specs.length ||
	((dest.parent === null || isLive(doc, dest.parent)) &&
		!collides(doc, specs) &&
		doc.transact(() => {
			const reg = registryOf(doc);
			if (dest.parent === null && reg.length === 0 && reg.attrKeys().next().done) {
				for (const sp of specs) createBlock(doc, sp);
				reg.insert(0, toSlots(specs));
			} else insertSpecsAt(doc, view(doc), dest.parent, dest.index, specs);
			return true;
		}));

/** {@link insertBlocks} of one spec. */
export const insertBlock = (doc: EngineDoc, dest: Destination, spec: BlockSpec): boolean =>
	insertBlocks(doc, dest, [spec]);

/**
 * Split `id` at content `offset` into the new block `newId` placed under
 * `parent` at display `index`: one boundary item for `newId` at the end of
 * the gap at `offset` (fork patch YP7) and the merge claims that follow it
 * written again in the new block's stream — no text is copied, so an
 * offline edit to the tail keeps landing on the same items and displays in
 * the new block after convergence. `tail` is the new block's type/data,
 * decided once by the plan. Children are a separate step. `id` must have a
 * stream or a claim ({@link ownText}).
 * Returns the split's boundary unit (the key of the slots a paste adds at it).
 */
export const writeSplit = (
	doc: EngineDoc,
	id: BlockId,
	offset: number,
	newId: BlockId,
	tail: SplitTail,
	parent: BlockId | null,
	index: number,
	v: ModelView = view(doc)
): Unit => {
	const n = nonceOf(doc);
	const bound: Unit = { c: doc.clientID, k: writerClock(doc, doc.clientID) };
	splitAt(doc, v.blocks, v.own, id, offset, newId, n);
	createBlock(
		doc,
		{
			id: newId,
			type: tail.type,
			data: tail.data === undefined ? undefined : cloneJsonSafe(tail.data)
		},
		null,
		n
	);
	placeBlocks(doc, v, parent, ...around(v, parent, index), [{ b: newId, s: [bound.c, bound.k] }]);
	return bound;
};

/**
 * Give the streamless block `id` its own text (`T.ownText`: a derived
 * writer, a re-minted nonce) — before the first write that needs a stream.
 */
export const ownText = (doc: EngineDoc, id: BlockId) => ownTextOf(doc, view(doc).blocks.get(id)!);
/**
 * Canonical projection: pure derivation from replicated state — the
 * visible tree of live blocks in their sequences' order, children of a
 * merged-away parent under its owner, those of a deleted parent in its
 * slot ({@link displaySlotOf}). Content is each block's display.
 */
export const project = (doc: EngineDoc): ProjectedDoc => ({ children: indexOf(doc).project() });

/**
 * `positionOf` in a view: the display parent and the index among its
 * visible children — a binary search by the block's display rank (the
 * list's own order), not a scan of its siblings.
 */
export const positionInView = (v: ModelView, id: BlockId): Destination | null => {
	const slots = (
		v as { slots?: ReadonlyMap<BlockId, { parent: BlockId | null; rank: string; reset?: BlockId }> }
	).slots;
	const slot = slots
		? slots.get(id)
		: isLiveIn(v, id)
			? displaySlotOf(v.own, v.placements, v.placements.get(id)!, id)
			: undefined;
	if (!slot) return null;
	const dp = slot.parent as BlockId | null;
	const list = v.kids.get(dp) ?? [];
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (bySlot(list[mid], { id, rank: slot.rank }) < 0) lo = mid + 1;
		else hi = mid;
	}
	const index = list[lo]?.id === id ? lo : list.findIndex((s) => s.id === id);
	return index < 0 ? null : { parent: dp, index };
};

/**
 * `{parent, index}` of `id` in the visible tree, or null when hidden/absent.
 * `parent` is the DISPLAY parent (merged-away ancestors resolve to their
 * owner — see `displayParentOf`).
 */
export const positionOf = (doc: EngineDoc, id: BlockId): Destination | null =>
	positionInView(view(doc), id);

/** Pre-order ids of the visible tree — the document order. */
export const listBlockIds = (doc: EngineDoc): BlockId[] => [...view(doc).order.ids];

/** Flat text of a block's OWNED content (atoms render as ''). */
export const blockText = (doc: EngineDoc, id: BlockId): string | null => {
	const v = view(doc);
	return isLiveIn(v, id) ? blockTextOf(id, v.blocks, v.own) : null;
};

/**
 * Engine identity of the registry entry (`client:clock` of its item), or
 * null when the block is absent from the visible tree (deleted, or hidden
 * under a deleted/unreachable ancestor).
 */
export const crdtId = (doc: EngineDoc, id: BlockId): string | null => {
	if (!isLive(doc, id)) return null;
	const item = blockNodeOf(doc, id)?._item;
	return item && !item.deleted && item.id ? `${item.id.client}:${item.id.clock}` : null;
};

/** Engine handle for a logical id, or null when absent or delete-marked (debug surface). */
export const resolveBlock = (doc: EngineDoc, id: BlockId): EngineNode | null => liveNodeOf(doc, id);

/**
 * The live move records of `node`'s sequence (the room's purge, tests):
 * each with its stamp and whether some unit still shows at it — the
 * engine's mover of a unit, or (with `v`) the record a block shows at in
 * `v` (a cycle sent it back to an older one).
 */
export const recordsOf = (
	doc: EngineDoc,
	node: EngineNode,
	v?: ModelView
): { item: SeqItem; stamp: Stamp; wins: boolean }[] => {
	const out: { item: SeqItem; stamp: Stamp; wins: boolean }[] = [];
	for (let it = firstItem<SeqItem>(node); it !== null; it = it.right)
		if (!it.deleted && isRecord(it))
			out.push({
				item: it,
				stamp: stampOf(it),
				wins: (v !== undefined && shownIn(doc, v, it).length > 0) || shownBy(doc, it).length > 0
			});
	return out;
};

/**
 * The placement model as one object (the public binding's `model`): the
 * primitives above. Edytor's own modules import them directly.
 */
export const bindModel = (_Y: EngineApi) => ({
	REGISTRY_KEY,
	registryOf,
	blockNodeOf,
	liveNodeOf,
	isLive,
	view,
	childrenIndex,
	positionInView,
	buildInline,
	isSelfOrDescendant,
	placeBlocks,
	moveBlocksTo,
	insertSpecsAt,
	withdrawOnUndo,
	collides,
	writeSplit,
	ownText,
	recordsOf,
	insertBlocks,
	insertBlock,
	restoreBlocks,
	project,
	positionOf,
	listBlockIds,
	blockText,
	crdtId,
	resolveBlock
});

export type PlacementModel = ReturnType<typeof bindModel>;

export const toIds = (xs: readonly { id: BlockId }[]) => xs.map((x) => x.id);
