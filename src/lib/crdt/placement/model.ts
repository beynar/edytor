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
import { engineOps, firstItem, storeOf } from '../structs.js';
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

export type BlockId = string;
export type Destination = { parent: BlockId | null; index: number };
export type ContentItem =
	| { kind: 'text'; text: string; marks?: Record<string, unknown> }
	| { kind: 'inline'; id: string; type: string; data?: Record<string, unknown> };
export type BlockSpec = {
	id: BlockId;
	type: string;
	data?: Record<string, unknown>;
	content?: ContentItem[];
	children?: BlockSpec[];
};
export type InlineSpec = { id: string; type: string; data?: Record<string, unknown> };
export type SplitTail = { type: string; data?: Record<string, unknown> };
export type ProjectedBlock = {
	id: BlockId;
	type: string;
	data?: Record<string, unknown>;
	content: ContentItem[];
	children: ProjectedBlock[];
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

export type BlockRec = TextBlockRec & {
	type: string;
	data: unknown;
	home: SlotRef | null;
};

export type ResolvedPlacement = { parent: BlockId | null; rank: string };

export type DisplayOwnership = Ownership & {
	childless?: (b: BlockId) => boolean;
	island?: (b: BlockId) => boolean;
	container?: (b: BlockId) => boolean;
	lined?: (b: BlockId) => boolean;
	passes?: (b: BlockId) => boolean;
	sheds?: (owner: BlockId, child: BlockId) => boolean;
	slotRank?: (owner: BlockId, id: BlockId, rank: string) => string | undefined;
};

export type ChildSlot = { id: BlockId; rank: string; reset?: BlockId };

export type ModelView = {
	blocks: Map<BlockId, BlockRec>;
	own: DisplayOwnership;
	placements: Map<BlockId, ResolvedPlacement>;
	kids: Map<BlockId | null, ChildSlot[]>;
	order: DocOrder;
	intern: <T>(value: T) => T;
	displays: (owner: BlockId) => readonly BlockId[];
	/** @internal */
	accepted: (id: BlockId) => Edge | null;
};

export type DocOrder = { ids: readonly BlockId[]; at: ReadonlyMap<BlockId, number> };

const { isKeptReplaced } = engineOps(Y);

export const registryOf = (doc: EngineDoc): EngineNode => doc.get(REGISTRY_KEY);

export const blockNodeOf = (doc: EngineDoc, id: BlockId): EngineNode | null => {
	const registry = registryOf(doc);
	const v = registry.getAttr(id);
	return isNodeLike(v) ? v : isIncarnationId(id) ? incarnationNode(registry, id, isKeptReplaced) : null;
};

export const liveNodeOf = (doc: EngineDoc, id: BlockId): EngineNode | null => {
	const n = blockNodeOf(doc, id);
	return n && !hasDeleteMark(n) ? n : null;
};

export const isLive = (doc: EngineDoc, id: BlockId): boolean => isLiveIn(view(doc), id);

export const withdrawOnUndo =
	(doc: EngineDoc) =>
	(
		item: EngineItemRef,
		stackItem: { inserts: { has(client: number, clock: number): boolean } }
	): boolean => {
		const registry = registryOf(doc);
		const seq = item as { parentSub?: string | null; content?: { arr?: unknown[] } } | null;
		if (seq?.parentSub === null && seq.content?.arr)
			return seq.content.arr.every((v) => {
				if (!isBlockSlot(v)) return false;
				const node = registry.getAttr(v.b);
				const entry = isNodeLike(node) ? node._item : null;
				return !!entry?.id && stackItem.inserts.has(entry.id.client, entry.id.clock);
			});
		let below: EngineItemRef = null;
		let cur = item;
		while (cur?.parent !== registry) {
			below = cur;
			cur = (cur?.parent as EngineNode | undefined)?._item ?? null;
			if (!cur) return false;
		}
		if (!cur.id || cur.parentSub === null || !stackItem.inserts.has(cur.id.client, cur.id.clock))
			return false;
		if (!below) {
			(cur as { content: { type: EngineNode } }).content.type.setAttr(WITHDRAW_PREFIX + doc.clientID, true);
			return true;
		}
		return below === item ? below.parentSub !== null : below.parentSub !== CONTENT;
	};

export const view = (doc: EngineDoc): ModelView => indexOf(doc).view();

export const buildInline = (atom: InlineSpec): EngineNode => {
	const node = newNode(INLINE_NODE);
	node.setAttr(ID, atom.id);
	node.setAttr(TYPE, atom.type);
	writeData(node, dataWrites(atom.data));
	return node;
};

export const isSelfOrDescendant = (
	placements: Map<BlockId, ResolvedPlacement>,
	own: Ownership,
	id: BlockId,
	maybeAncestor: BlockId
): boolean => {
	let cur: BlockId | null = id;
	const seen = new Set<BlockId>();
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
	const shown = (r: SeqItem) => shownIn(doc, v, r);
	const chain = (first: Unit) => unitChain(doc, v, at ?? first);
	const l = left === null ? null : anchorIn(doc, v, left);
	const r = l || right === null ? null : anchorIn(doc, v, right);
	placeAfter(
		doc,
		l ? nodeOf(doc, l) : r ? nodeOf(doc, r) : parent === null ? registryOf(doc) : blockNodeOf(doc, parent)!,
		l ?? (r ? beforeIn(doc, v, r) : null),
		r,
		slots,
		moved,
		side,
		part,
		chain,
		shown
	);
};

const around = (
	v: ModelView,
	parent: BlockId | null,
	index: number,
	exclude: readonly BlockId[] = []
): [BlockId | null, BlockId | null] => {
	const all = v.kids.get(parent) ?? [];
	const list = exclude.length ? all.filter((k) => !exclude.includes(k.id)) : all;
	const i = Math.max(0, Math.min(index, list.length));
	return [list[i - 1]?.id ?? null, list[i]?.id ?? null];
};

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

const markText = (doc: EngineDoc, content: EngineNode, items: readonly ContentItem[]): void =>
	writeRunMarks(
		doc,
		content,
		0,
		items.map((item) =>
			item.kind === 'text' ? { length: item.text.length, marks: item.marks } : { length: 1 }
		)
	);

const createBlock = (
	doc: EngineDoc,
	sp: BlockSpec,
	items: readonly ContentItem[] | null,
	n: number = nonceOf(doc)
): void => {
	const node = newNode(BLOCK_NODE);
	node.setAttr(NONCE, n);
	node.setAttr(TYPE, sp.type);
	writeData(node, dataWrites(sp.data));
	const content = items === null ? null : textOf(items);
	if (content) node.setAttr(CONTENT, content);
	const children = sp.children ?? [];
	if (children.length) node.insert(node.length, children.map((c): BlockSlot => ({ b: c.id })));
	for (const child of children) createBlock(doc, child, child.content ?? []);
	registryOf(doc).setAttr(sp.id, node);
	if (content) markText(doc, content, items!);
};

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
	for (const sp of specs) createBlock(doc, sp, sp.content ?? []);
	placeBlocks(
		doc,
		v,
		parent,
		left,
		right,
		specs.map((sp): BlockSlot => (split ? { b: sp.id, s: [split.c, split.k] } : { b: sp.id }))
	);
};

export const restoreBlocks = (doc: EngineDoc, specs: BlockSpec[]): void =>
	doc.transact(() => {
		const { blocks, own } = view(doc);
		const keep = new Set<BlockId>();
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
				const text = textOf(sp.content ?? []);
				node.setAttr(CONTENT, text);
				markText(doc, text, sp.content ?? []);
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

export const collides = (doc: EngineDoc, specs: readonly BlockSpec[]): boolean => {
	const seen = new Set<BlockId>();
	const stack = [...specs];
	while (stack.length) {
		const sp = stack.pop()!;
		if (seen.has(sp.id) || isIncarnationId(sp.id) || blockNodeOf(doc, sp.id)) return true;
		seen.add(sp.id);
		if (sp.children) stack.push(...sp.children);
	}
	return false;
};

export const insertBlocks = (doc: EngineDoc, dest: Destination, specs: BlockSpec[]): boolean =>
	!specs.length ||
	((dest.parent === null || isLive(doc, dest.parent)) &&
		!collides(doc, specs) &&
		doc.transact(() => (insertSpecsAt(doc, view(doc), dest.parent, dest.index, specs), true)));

export const insertBlock = (doc: EngineDoc, dest: Destination, spec: BlockSpec): boolean =>
	insertBlocks(doc, dest, [spec]);

export const writeSplit = (
	doc: EngineDoc,
	id: BlockId,
	offset: number,
	newId: BlockId,
	tail: SplitTail,
	parent: BlockId | null,
	index: number
): Unit => {
	const v = view(doc);
	const n = nonceOf(doc);
	const bound: Unit = { c: doc.clientID, k: storeOf(doc).getClock(doc.clientID) };
	splitAt(doc, v.blocks, v.own, id, offset, newId, n);
	createBlock(
		doc,
		{ id: newId, type: tail.type, data: tail.data === undefined ? undefined : cloneJsonSafe(tail.data) },
		null,
		n
	);
	placeBlocks(doc, v, parent, ...around(v, parent, index), [{ b: newId, s: [bound.c, bound.k] }]);
	return bound;
};

export const ownText = (doc: EngineDoc, id: BlockId) => ownTextOf(doc, view(doc).blocks.get(id)!);
export const project = (doc: EngineDoc): ProjectedDoc => ({ children: indexOf(doc).project() });

export const positionInView = (v: ModelView, id: BlockId): Destination | null => {
	const slots = (v as { slots?: ReadonlyMap<BlockId, { parent: BlockId | null; rank: string; reset?: BlockId }> }).slots;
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

export const positionOf = (doc: EngineDoc, id: BlockId): Destination | null =>
	positionInView(view(doc), id);

export const listBlockIds = (doc: EngineDoc): BlockId[] => [...view(doc).order.ids];

export const blockText = (doc: EngineDoc, id: BlockId): string | null => {
	const v = view(doc);
	return isLiveIn(v, id) ? blockTextOf(id, v.blocks, v.own) : null;
};

export const crdtId = (doc: EngineDoc, id: BlockId): string | null => {
	if (!isLive(doc, id)) return null;
	const item = blockNodeOf(doc, id)?._item;
	return item && !item.deleted && item.id ? `${item.id.client}:${item.id.clock}` : null;
};

export const resolveBlock = (doc: EngineDoc, id: BlockId): EngineNode | null => liveNodeOf(doc, id);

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
