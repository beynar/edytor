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
export type BlockSlot = { b: BlockId; s?: [client: number, clock: number] };
export type DataSlot = { p: string; i: string };
export type Unit = { c: number; k: number };

export const isBlockSlot = (v: unknown): v is BlockSlot =>
	v != null && typeof v === 'object' && typeof (v as BlockSlot).b === 'string';
export const isDataSlot = (v: unknown): v is DataSlot =>
	v != null &&
	typeof v === 'object' &&
	typeof (v as DataSlot).p === 'string' &&
	typeof (v as DataSlot).i === 'string';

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

export const isRecord = (it: SeqItem): boolean =>
	it.content.priority !== undefined && it.content.ids !== undefined;

export type Stamp = readonly [priority: number, client: number, clock: number];
export const stampOf = (r: SeqItem): Stamp => [r.content.priority!, r.id.client, r.id.clock];
export const cmpStamp = (a: Stamp, b: Stamp): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export type Entry = { value: unknown; unit: Unit; via: SeqItem | null; at: number };
export const sameUnit = (a: Unit, b: Unit): boolean => a.c === b.c && a.k === b.k;

const ops = engineOps(Y);

export const itemAt = (doc: EngineDoc, u: Unit): SeqItem | null => {
	const structs = clientsOf(doc).get(u.c);
	if (!structs || u.k >= storeOf(doc).getClock(u.c)) return null;
	const item = structAt(Y, structs, u.k) as SeqItem | null;
	return item && ops.isItem(item) ? item : null;
};

export const unitOf = (doc: EngineDoc, u: Unit): { item: SeqItem; value: unknown } | null => {
	const item = itemAt(doc, u);
	return item ? { item, value: item.content.arr?.[u.k - item.id.clock] } : null;
};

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
		it.content.arr?.forEach((value, j) => add(it, value, { c: it.id.client, k: it.id.clock + j }, null));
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

export const shownBy = (doc: EngineDoc, it: SeqItem): Entry[] => {
	const via = isRecord(it) ? it : null;
	return it.deleted ? [] : unitsOf(doc, it, (item) => item.mover === via);
};

export const entriesOf = (doc: EngineDoc, node: EngineNode): Entry[] => {
	const out: Entry[] = [];
	for (let it = firstItem<SeqItem>(node); it !== null; it = it.right) out.push(...shownBy(doc, it));
	return out;
};

export const anchorOf = (doc: EngineDoc, home: Unit): Entry | null => {
	const u = unitOf(doc, home);
	if (!u || u.item.gone) return null;
	const r = u.item.mover ?? null;
	return !r || r.deleted
		? { value: u.value, unit: home, via: null, at: 0 }
		: (shownBy(doc, r).find((e) => sameUnit(e.unit, home)) ?? null);
};

export const nodeOf = (doc: EngineDoc, e: Entry): EngineNode =>
	(e.via ? e.via.parent : unitOf(doc, e.unit)!.item.parent) as EngineNode;

const liveIndexOf = (doc: EngineDoc, e: Entry): number =>
	Y.indexOfId(
		asYDoc(doc),
		e.via ? Y.createID(e.via.id.client, e.via.id.clock) : Y.createID(e.unit.c, e.unit.k)
	)!.index;

export const triples = (units: readonly Unit[]): number[] => units.flatMap((u) => [u.c, u.k, 1]);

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
		if (left.via) carry = shown(left.via).slice(left.at + 1).map((e) => e.unit);
		index = liveIndexOf(doc, left) + (left.via || !unitOf(doc, left.unit)?.item.deleted ? 1 : 0);
	}
	const units = moved ? [...moved] : [];
	if (payloads?.length) {
		if (carry.length) units.push(doc.clientID, storeOf(doc).getClock(doc.clientID), payloads.length);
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

export const removeUnit = (doc: EngineDoc, u: Unit): void => {
	Y.transact(asYDoc(doc), (tr) => {
		const it = Y.getItemCleanStart(tr, Y.createID(u.c, u.k));
		if (it.length > 1) Y.getItemCleanStart(tr, Y.createID(u.c, u.k + 1));
		if (!it.removed) ops.remove(tr, it as unknown as StoreStruct);
	});
};
