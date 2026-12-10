import type { EngineDoc, EngineNode } from '../engine-api.js';
import { Y } from '../engine.js';
import {
	asYDoc,
	clientsOf,
	engineOps,
	firstItem,
	storeOf,
	structAt,
	type StoreStruct
} from '../structs.js';

export type BlockId = string;
/**
 * A block's home slot in its parent's sequence; `s`, when the block was made
 * by a split (Enter, a paste of lines): the id (`client, clock`) of the
 * split's boundary item in the text, the engine's sort key among the slots
 * of one origin (the boundaries' order in the text, so two peers' splits of
 * one block keep its text's order, `order.split.text`).
 */
export type BlockSlot = { b: BlockId; s?: [client: number, clock: number] };
/** An array item's slot: the array's path (`crdt/data.ts`) and the item's id. */
export type DataSlot = { p: string; i: string };
/** One unit of a sequence: its engine id. */
export type Unit = { c: number; k: number };

export const isBlockSlot = (v: unknown): v is BlockSlot =>
	v != null && typeof v === 'object' && typeof (v as BlockSlot).b === 'string';
export const isDataSlot = (v: unknown): v is DataSlot =>
	v != null &&
	typeof v === 'object' &&
	typeof (v as DataSlot).p === 'string' &&
	typeof (v as DataSlot).i === 'string';

/** A sequence item as the slot reads walk it. */
export type SeqItem = StoreStruct & {
	left: SeqItem | null;
	right: SeqItem | null;
	content: {
		arr?: unknown[];
		priority?: number;
		side?: number;
		part?: number;
		at?: unknown;
		ids?: number[];
	};
	mover?: SeqItem | null;
	movers?: SeqItem[] | null;
	gone?: boolean;
};

/** Whether `it` is a move record. */
export const isRecord = (it: SeqItem): boolean =>
	it.content.priority !== undefined && it.content.ids !== undefined;

/** A record's stamp, the order its wins follow: `(priority, client, clock)`. */
export type Stamp = readonly [priority: number, client: number, clock: number];
export const stampOf = (r: SeqItem): Stamp => [r.content.priority!, r.id.client, r.id.clock];
export const cmpStamp = (a: Stamp, b: Stamp): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
/** One displayed entry of a sequence: its value, its unit, and the record it shows through (`null`: at home; `at`: its place among the units read with it). */
export type Entry = { value: unknown; unit: Unit; via: SeqItem | null; at: number };
/** Whether `a` and `b` are one unit. */
export const sameUnit = (a: Unit, b: Unit): boolean => a.c === b.c && a.k === b.k;

const ops = engineOps(Y);

/** The item holding unit `u`, or `null` when `doc` lacks it (no value read: the fold's hot path). */
export const itemAt = (doc: EngineDoc, u: Unit): SeqItem | null => {
	const structs = clientsOf(doc).get(u.c);
	if (!structs || u.k >= storeOf(doc).getClock(u.c)) return null;
	const item = structAt(Y, structs, u.k) as SeqItem | null;
	return item && ops.isItem(item) ? item : null;
};

/** The item holding unit `u` and the value at it, or `null` when `doc` lacks it (a GC struct, not arrived). */
export const unitOf = (doc: EngineDoc, u: Unit): { item: SeqItem; value: unknown } | null => {
	const item = itemAt(doc, u);
	return item ? { item, value: item.content.arr?.[u.k - item.id.clock] } : null;
};

/**
 * The units item `it` can show, in order, those `keep` takes: a live
 * record's named units (present, not gone; `via` the record), a slot item's
 * units, moved away or not (none when it is gone; `via` `null`). THE walk
 * every reader of a sequence's units takes: the engine's (`shownBy`), the
 * index's places (`placement/resolve.ts`) and the writers' view of them
 * (`placement/model.ts`).
 */
export const unitsOf = (
	doc: EngineDoc,
	it: SeqItem,
	keep: (item: SeqItem, value: unknown, unit: Unit) => boolean
): Entry[] => {
	const out: Entry[] = [];
	const add = (item: SeqItem, value: unknown, unit: Unit, via: SeqItem | null): void => {
		if (!item.gone && keep(item, value, unit)) out.push({ value, unit, via, at: out.length });
	};
	if (!isRecord(it))
		it.content.arr?.forEach((value, j) =>
			add(it, value, { c: it.id.client, k: it.id.clock + j }, null)
		);
	else if (!it.deleted) {
		const ids = it.content.ids!;
		for (let i = 0; i < ids.length; i += 3)
			for (let k = 0; k < ids[i + 2]!; k++) {
				const unit = { c: ids[i]!, k: ids[i + 1]! + k };
				const u = unitOf(doc, unit);
				if (u) add(u.item, u.value, unit, it);
			}
	}
	return out;
};

/** The units the engine shows at item `it`, in order: a live record's, those it wins; a live slot item's, all. */
export const shownBy = (doc: EngineDoc, it: SeqItem): Entry[] => {
	const via = isRecord(it) ? it : null;
	return it.deleted ? [] : unitsOf(doc, it, (item) => item.mover === via);
};

/** The displayed entries of `node`'s sequence, in order. */
export const entriesOf = (doc: EngineDoc, node: EngineNode): Entry[] => {
	const out: Entry[] = [];
	for (let it = firstItem<SeqItem>(node); it !== null; it = it.right) out.push(...shownBy(doc, it));
	return out;
};

/**
 * The entry unit `home` displays as: at home when no live record wins it,
 * else at its mover (`via`, `at`); `null` when it shows nowhere (gone).
 */
export const anchorOf = (doc: EngineDoc, home: Unit): Entry | null => {
	const u = unitOf(doc, home);
	if (!u || u.item.gone) return null;
	const r = u.item.mover ?? null;
	return !r || r.deleted
		? { value: u.value, unit: home, via: null, at: 0 }
		: (shownBy(doc, r).find((e) => sameUnit(e.unit, home)) ?? null);
};

/** The sequence node that holds `e`'s displaying item (its record's, or its slot's). */
export const nodeOf = (doc: EngineDoc, e: Entry): EngineNode =>
	(e.via ? e.via.parent : unitOf(doc, e.unit)!.item.parent) as EngineNode;

/** The live index of the item that displays `e` (its record, or its slot unit). */
const liveIndexOf = (doc: EngineDoc, e: Entry): number =>
	Y.indexOfId(
		asYDoc(doc),
		e.via ? Y.createID(e.via.id.client, e.via.id.clock) : Y.createID(e.unit.c, e.unit.k)
	)!.index;

/** `units` as `client, clock, len` triples (one unit each). */
export const triples = (units: readonly Unit[]): number[] => units.flatMap((u) => [u.c, u.k, 1]);

/**
 * Write new slots (`payloads`) and/or a move of `moved` (unit triples) into
 * `node`'s sequence right after the displayed entry `left` (at the start when
 * `null`; `right` the entry that follows, if any). When `left` is a unit in
 * the middle of a record's display, the record written here carries that
 * record's later units too, so the new entries show between them. `side` is
 * the record's class among the items of its origin (`0` after, `1` before);
 * `chain` the units the record stands at for the engine's sort of two
 * records at one origin, given its first unit — the home slots from the root
 * sequence down to the unit it stands at (`null`: the first unit alone) — and
 * `part` its order among the records standing there. `shown` reads the units
 * a record shows, as the reader sees them (the index's: a unit a cycle sent
 * back elsewhere is not carried).
 */
export const placeAfter = (
	doc: EngineDoc,
	node: EngineNode,
	left: Entry | null,
	right: Entry | null,
	payloads: readonly unknown[] | null,
	moved: readonly number[] | null = null,
	side = 0,
	part = 0,
	chain: ((first: Unit) => readonly Unit[]) | null = null,
	shown: (r: SeqItem) => Entry[] = (r) => shownBy(doc, r)
): void => {
	let index: number;
	let carry: Unit[] = [];
	if (!left) index = right ? liveIndexOf(doc, right) : node.length;
	else {
		if (left.via)
			carry = shown(left.via)
				.slice(left.at + 1)
				.map((e) => e.unit);
		index = liveIndexOf(doc, left) + (left.via || !unitOf(doc, left.unit)?.item.deleted ? 1 : 0);
	}
	const units = moved ? [...moved] : [];
	if (payloads?.length) {
		if (carry.length)
			units.push(doc.clientID, storeOf(doc).getClock(doc.clientID), payloads.length);
		node.insert(index, payloads as unknown[]);
	}
	if (carry.length) {
		const named = new Set<string>();
		for (let i = 0; i < units.length; i += 3)
			for (let k = 0; k < units[i + 2]!; k++) named.add(`${units[i]}:${units[i + 1]! + k}`);
		for (const u of carry) if (!named.has(`${u.c}:${u.k}`)) units.push(u.c, u.k, 1);
	}
	if (units.length && (moved !== null || carry.length)) {
		const first = { c: units[0]!, k: units[1]! };
		const at = chain?.(first) ?? null;
		const own = at?.length === 1 && sameUnit(at[0]!, first);
		node.move(index, units, side, part, !at || own ? null : at.map((u) => Y.createID(u.c, u.k)));
	}
};

/** Remove unit `u` from its sequence (the engine's delete: it shows nowhere any more). */
export const removeUnit = (doc: EngineDoc, u: Unit): void => {
	Y.transact(asYDoc(doc), (tr) => {
		const it = Y.getItemCleanStart(tr, Y.createID(u.c, u.k));
		if (it.length > 1) Y.getItemCleanStart(tr, Y.createID(u.c, u.k + 1));
		if (!it.removed) {
			const markers = (it.parent as { _searchMarker?: unknown[] | null } | null)?._searchMarker;
			if (markers) markers.length = 0;
			ops.remove(tr, it as unknown as StoreStruct);
		}
	});
};
