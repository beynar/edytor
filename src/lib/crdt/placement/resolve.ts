import type { EngineDoc, EngineNode } from '../engine-api.js';
import { isNodeLike, REGISTRY_KEY } from '../schema.js';
import { baseIdOf, incarnationId, incarnationsOf, LIVE_WRITERS } from '../incarnations.js';
import { attrItems, firstItem, itemOf, type StoreStruct } from '../structs.js';
import {
	cmpStamp,
	isBlockSlot,
	isRecord,
	itemAt,
	sameUnit,
	stampOf,
	unitsOf,
	type BlockSlot,
	type Entry,
	type SeqItem,
	type Stamp,
	type Unit
} from './slots.js';
import { DEAD, type Owner } from '../text/model.js';
import { compareIds } from './keys.js';
import type { BlockId } from './model.js';
import { getOr } from '../../utils.js';

export type SlotRef = Unit & { parent: BlockId | null };
export const NO_SLOT: Stamp = [-1, 0, 0];

export type Edge = {
	parent: BlockId | null | undefined;
	via: SeqItem | null;
	stamp: Stamp;
	item: SeqItem;
};

type RegistryItem = StoreStruct & {
	id: { client: number; clock: number };
	deleted: boolean;
	parentSub: string | null;
	left: RegistryItem | null;
	right: RegistryItem | null;
	content: { type?: unknown };
};

export const slotOwner = (
	registry: EngineNode,
	kept: (item: unknown) => boolean,
	id: BlockId,
	client: number
): BlockId => {
	const current = attrItems<RegistryItem>(registry).get(id);
	if (!current || current.id.client === client) return id;
	for (let it = current.left; it !== null && it.parentSub === id; it = it.left)
		if (it.id.client === client && client >= LIVE_WRITERS && kept(it)) return incarnationId(id, it);
	return id;
};

export const ownerOfNode = (
	registry: EngineNode,
	kept: (item: unknown) => boolean,
	node: EngineNode
): BlockId | null | undefined => {
	if (node === registry) return null;
	const it = itemOf<RegistryItem>(node);
	if (!it || it.parent !== registry || typeof it.parentSub !== 'string') return undefined;
	return !it.deleted
		? it.parentSub
		: kept(it) && it.id.client >= LIVE_WRITERS
			? incarnationId(it.parentSub, it)
			: undefined;
};

export const edgeParentOf = (
	doc: EngineDoc,
	registry: EngineNode,
	kept: (item: unknown) => boolean,
	home: SlotRef
): BlockId | null | undefined => {
	const item = itemAt(doc, home);
	if (!item || item.gone) return undefined;
	const r = item.mover;
	return !r || r.deleted ? home.parent : ownerOfNode(registry, kept, r.parent as EngineNode);
};

export const candidatesOf = (
	doc: EngineDoc,
	registry: EngineNode,
	kept: (item: unknown) => boolean,
	home: SlotRef,
	at?: SeqItem
): Edge[] => {
	const item = at ?? itemAt(doc, home);
	if (!item || item.gone) return [];
	const out: Edge[] = [];
	for (const r of item.movers ?? [])
		if (!r.deleted)
			out.push({ parent: ownerOfNode(registry, kept, r.parent as EngineNode), via: r, stamp: stampOf(r), item: r });
	out.push({ parent: home.parent, via: null, stamp: [0, home.c, home.k], item });
	return out;
};

export const positionsOfItem = (doc: EngineDoc, it: SeqItem): Entry[] =>
	unitsOf(doc, it, (_, value) => isBlockSlot(value));

export function* slotsBefore(doc: EngineDoc, edge: Edge, home: Unit): Generator<Entry> {
	const own = positionsOfItem(doc, edge.item);
	let at = own.findIndex((e) => sameUnit(e.unit, home));
	if (at < 0) at = edge.via ? own.length : 0;
	for (let j = at - 1; j >= 0; j--) yield own[j]!;
	for (let p = edge.item.left; p !== null; p = p.left) {
		const list = positionsOfItem(doc, p);
		for (let j = list.length - 1; j >= 0; j--) yield list[j]!;
	}
}

type Accepted = ReadonlyMap<BlockId, { parent: BlockId | null }>;

export const cycleThrough = (
	accepted: Accepted,
	ownerOf: (b: BlockId) => Owner,
	block: BlockId,
	parent: BlockId | null
): BlockId[] | null => {
	const members = [block];
	for (let cur = parent, steps = 0; cur !== null; steps++) {
		const o = ownerOf(cur);
		const at = o === DEAD ? cur : o;
		if (at === block) return members;
		const next = accepted.get(at);
		if (!next || steps > accepted.size) return null;
		members.push(at);
		cur = next.parent;
	}
	return null;
};

export const byTail = (a: { id: BlockId; stamp: Stamp }, b: { id: BlockId; stamp: Stamp }): number =>
	cmpStamp(a.stamp, b.stamp) || compareIds(a.id, b.id);

export const homeOf = (
	registry: EngineNode,
	kept: (item: unknown) => boolean,
	slots: ReadonlyMap<BlockId, readonly SlotRef[]>,
	id: BlockId
): SlotRef | null => {
	const base = baseIdOf(id);
	let best: SlotRef | null = null;
	for (const ref of slots.get(base) ?? [])
		if (
			slotOwner(registry, kept, base, ref.c) === id &&
			(!best || ref.c < best.c || (ref.c === best.c && ref.k < best.k))
		)
			best = ref;
	return best;
};

export type Slots = {
	slots: Map<BlockId, SlotRef[]>;
	items: Map<SlotRef, SeqItem>;
	places: Map<BlockId | null, Entry[]>;
};

export const registryOwners = (
	registry: EngineNode,
	kept: (item: unknown) => boolean
): { id: BlockId; node: EngineNode }[] => {
	const owners: { id: BlockId; node: EngineNode }[] = [];
	for (const [id, item] of attrItems<RegistryItem>(registry)) {
		if (item.deleted) continue;
		if (isNodeLike(item.content.type)) owners.push({ id, node: item.content.type });
		owners.push(...incarnationsOf(registry, id, kept));
	}
	return owners;
};

export const collectSlots = (
	doc: EngineDoc,
	owners: Iterable<{ id: BlockId; node: EngineNode }>
): Slots => {
	const slots = new Map<BlockId, SlotRef[]>();
	const items = new Map<SlotRef, SeqItem>();
	const places = new Map<BlockId | null, Entry[]>();
	const read = (owner: BlockId | null, node: EngineNode): void => {
		let list: Entry[] | undefined;
		for (let it = firstItem<SeqItem>(node); it !== null; it = it.right) {
			const here = positionsOfItem(doc, it);
			if (!here.length) continue;
			if (!list) places.set(owner, (list = []));
			for (const e of here) {
				list.push(e);
				if (e.via) continue;
				const ref: SlotRef = { parent: owner, c: e.unit.c, k: e.unit.k };
				getOr(slots, (e.value as BlockSlot).b, () => []).push(ref);
				items.set(ref, it);
			}
		}
	};
	read(null, doc.get(REGISTRY_KEY));
	for (const { id, node } of owners) read(id, node);
	return { slots, items, places };
};

export { isRecord, type Stamp };
