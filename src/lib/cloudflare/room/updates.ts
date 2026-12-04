/**
 * Updates and id sets as the room reads them: what a frame writes, what
 * the room holds, what waits for a dependency — pure functions over a
 * room document and a decoded update (no storage, no sockets).
 */
import * as encoding from '../../crdt/bin.js';
import { Y } from '../../crdt/engine.js';
import type { YDoc } from '../../crdt/index.js';
import { decodeCached } from '../../crdt/protocols/sync.js';
import { keepFromCollection, structAt as storeStructAt } from '../../crdt/structs.js';
import { ROOM_ORIGIN } from './shared.js';
import { crdt, type Decoded, type Item, type Struct } from './context.js';

/** The next clock of `client` in `doc`'s state vector (0: none, or first skip's clock). */
export const clientClock = (doc: YDoc, client: number): number => {
	const skip = doc.store.skips.clients.get(client)?.getIds()[0];
	if (skip) return skip.clock;
	const last = doc.store.clients.get(client)?.at(-1);
	return last ? last.id.clock + last.length : 0;
};

export const stateVector = (doc: YDoc): Map<number, number> => {
	const sv = new Map<number, number>();
	for (const [client, structs] of doc.store.clients) {
		const last = structs[structs.length - 1];
		if (last) sv.set(client, last.id.clock + last.length);
	}
	for (const [client, range] of doc.store.skips.clients) {
		const first = range.getIds()[0];
		if (first) sv.set(client, first.clock);
	}
	return sv;
};

/** The client ids a decoded update writes structs under that `doc` (or `sv`) does not hold yet. */
export const newWriters = (
	{ structs }: Decoded,
	docOrSv: YDoc | Map<number, number>
): Set<number> => {
	const writers = new Set<number>();
	if (docOrSv instanceof Map) {
		for (const struct of structs) {
			if (struct instanceof Y.Skip) continue;
			const { client, clock } = struct.id;
			if (clock + struct.length > (docOrSv.get(client) ?? 0)) writers.add(client);
		}
		return writers;
	}
	for (const struct of structs) {
		if (struct instanceof Y.Skip) continue;
		const { client, clock } = struct.id;
		if (writers.has(client)) continue;
		if (clock + struct.length > clientClock(docOrSv, client)) writers.add(client);
	}
	return writers;
};

/** The next clock of `client` in `doc` (0: it holds none). */
export const heldClock = (doc: YDoc, client: number): number => {
	const last = doc.store.clients.get(client)?.at(-1);
	return last ? last.id.clock + last.length : 0;
};

/**
 * The struct `doc` integrated at `client`/`clock`, or `null` — also where
 * it holds a Skip: the engine integrates a client's later structs past one
 * still waiting and leaves a Skip in its place.
 */
export const storedStruct = (doc: YDoc, client: number, clock: number) => {
	if (clock >= heldClock(doc, client)) return null;
	const structs = doc.store.clients.get(client)!;
	const struct = structs[Y.findIndexSS(structs, clock)];
	return struct instanceof Y.Skip ? null : struct;
};

/** The struct of `run` (one client's, in clock order) at `clock`, or `undefined`. */
export const structAt = (run: Struct[], clock: number): Struct | undefined =>
	(storeStructAt(Y, run as never[], clock) as Struct | null) ?? undefined;

/** A frame's structs by client, each run in clock order. */
export const runsOf = (structs: Struct[]): Map<number, Struct[]> => {
	const runs = new Map<number, Struct[]>();
	for (const struct of structs) {
		const run = runs.get(struct.id.client) ?? [];
		run.push(struct);
		runs.set(struct.id.client, run);
	}
	return runs;
};

/**
 * The map entries that the rewrites among `structs` which `pick` selects
 * replace (a rewrite deletes the entry it replaces: storing that delete
 * without the rewrite would empty the key). A rewrite is an item with a
 * left origin alone, and replaces its origin when that is an entry. The
 * room's record of the origin says; else the frame's — an encoded item
 * names its key only without origins, so one with a left origin alone is
 * of its origin's kind, followed origin to origin. What neither holds,
 * or the frame holds collected, may be an entry.
 */
export const replacedEntries = (
	doc: YDoc,
	structs: Struct[],
	pick: (item: Item) => boolean,
	frame: Map<number, Struct[]> = runsOf(structs)
) => {
	const known = new Map<Struct, boolean>();
	const isEntry = (id: { client: number; clock: number }): boolean => {
		const chain = new Set<Struct>();
		let entry = true;
		for (let at: typeof id | null = id; at !== null; ) {
			const held = storedStruct(doc, at.client, at.clock);
			if (held) {
				entry = held instanceof Y.Item && held.parentSub !== null;
				break;
			}
			const struct = structAt(frame.get(at.client) ?? [], at.clock);
			if (!(struct instanceof Y.Item) || chain.has(struct)) break;
			if (known.has(struct)) {
				entry = known.get(struct)!;
				break;
			}
			chain.add(struct);
			if (struct.parentSub !== null) break;
			if (struct.rightOrigin !== null || struct.origin === null) {
				entry = false;
				break;
			}
			at = struct.origin;
		}
		for (const struct of chain) known.set(struct, entry);
		return entry;
	};
	const replaced = Y.createIdSet();
	for (const struct of structs) {
		if (!(struct instanceof Y.Item) || !pick(struct)) continue;
		const { origin, rightOrigin } = struct;
		if (origin !== null && rightOrigin === null && isEntry(origin)) {
			replaced.add(origin.client, origin.clock, 1);
		}
	}
	return replaced;
};

/**
 * A decoded update without what it carries under `clients`: their structs,
 * and the deletes of the map entries their structs replace, held by the
 * room or not ({@link replacedEntries}); `collected` structs are kept as GC
 * (their clocks stay: the client's later structs apply), less the deletes
 * of the entries they replace. Their other deletes are kept —
 * whoever may write may delete —, of items the room lacks too: those wait
 * for the items (see {@link pendingDeletes}). Less `dropped` deletes.
 */
export const withoutClients = (
	{ structs, ds }: Decoded,
	clients: Set<number>,
	doc: YDoc,
	dropped: Decoded['ds'] = Y.createIdSet(),
	collected: ReadonlySet<Struct> = new Set(),
	preReplaced?: Decoded['ds'],
	frame?: Map<number, Struct[]>
): Uint8Array => {
	const kept = new Map<number, typeof structs>();
	const replaced =
		preReplaced ??
		replacedEntries(
			doc,
			structs,
			(item) => clients.has(item.id.client) || collected.has(item),
			frame
		);
	for (const struct of structs) {
		const { client } = struct.id;
		if (clients.has(client)) continue;
		const run = kept.get(client) ?? [];
		run.push(struct);
		kept.set(client, run);
	}
	// The update layout: #clients, then per client #structs, client, first clock, structs.
	const encoder = new Y.UpdateEncoder();
	encoding.writeVarUint(encoder.restEncoder, kept.size);
	for (const [client, run] of kept) {
		encoding.writeVarUint(encoder.restEncoder, run.length);
		encoder.writeClient(client);
		encoding.writeVarUint(encoder.restEncoder, run[0].id.clock);
		for (const struct of run) {
			if (collected.has(struct)) {
				// A collected struct keeps its clock as a GC (its info byte, 0, and length).
				encoder.writeInfo(0);
				encoder.writeLen(struct.length);
			} else {
				struct.write(encoder, 0, 0);
			}
		}
	}
	Y.writeIdSet(encoder, Y.diffIdSet(Y.diffIdSet(ds, replaced), dropped));
	return encoder.toUint8Array();
};

/** The next clock per client of `structs`, less `stripped` clients'. */
const carriedClocks = (structs: Struct[], stripped: Set<number>): Map<number, number> => {
	const carried = new Map<number, number>();
	for (const { id, length } of structs) {
		if (stripped.has(id.client)) continue;
		carried.set(id.client, Math.max(carried.get(id.client) ?? 0, id.clock + length));
	}
	return carried;
};

/**
 * Of `ds`, the deletes of items neither the room (integrated: a client's
 * structs past a Skip count) nor the frame's own structs (less `stripped`
 * clients') hold: they would wait.
 */
export const unheldDeletes = (
	{ structs, ds }: Decoded,
	stripped: Set<number>,
	doc: YDoc
): Decoded['ds'] => {
	const carried = carriedClocks(structs, stripped);
	const unheld = Y.createIdSet();
	for (const [client, ranges] of ds.clients) {
		const docStructs = doc.store.clients.get(client);
		const stored = docStructs ? heldClock(doc, client) : 0;
		const held = carried.get(client) ?? 0;
		for (const { clock, len } of ranges.getIds()) {
			const end = clock + len;
			if (!docStructs || clock >= stored) {
				const from = Math.max(clock, held);
				if (from < end) unheld.add(client, from, end - from);
				continue;
			}
			// Walk integrated doc structs covering [clock, end); gaps (Skips or past stored) are unheld unless carried.
			let cur = clock;
			for (let i = Y.findIndexSS(docStructs, clock); i < docStructs.length && cur < end; i++) {
				const s = docStructs[i];
				if (s.id.clock >= end) break;
				if (s instanceof Y.Skip) continue;
				if (s.id.clock > cur) {
					const from = Math.max(cur, held);
					const to = Math.min(s.id.clock, end);
					if (from < to) unheld.add(client, from, to - from);
				}
				const sEnd = s.id.clock + s.length;
				if (sEnd > cur) cur = sEnd;
			}
			if (cur < end) {
				const from = Math.max(cur, held);
				if (from < end) unheld.add(client, from, end - from);
			}
		}
	}
	return unheld;
};

/** The content `ds` deletes of what `doc` holds live (an item's length: characters, atoms). */
export const freedBy = (doc: YDoc, ds: Decoded['ds']): number => {
	let freed = 0;
	for (const [client, ranges] of ds.clients) {
		const structs = doc.store.clients.get(client) ?? [];
		const stored = heldClock(doc, client);
		for (const { clock, len } of ranges.getIds()) {
			if (clock >= stored) continue;
			for (let i = Y.findIndexSS(structs, clock); i < structs.length; i++) {
				const struct = structs[i];
				if (struct.id.clock >= clock + len) break;
				if (struct.deleted || struct instanceof Y.Skip) continue;
				freed +=
					Math.min(clock + len, struct.id.clock + struct.length) - Math.max(clock, struct.id.clock);
			}
		}
	}
	return freed;
};

/** How many ranges `ids` holds. */
export const rangeCount = (ids: Decoded['ds']): number => {
	let count = 0;
	for (const ranges of ids.clients.values()) count += ranges.getIds().length;
	return count;
};

/**
 * Whether applying `structs` (less `stripped` clients') took the state
 * vector from `before` to `after` past what they carry: waiting structs
 * they released.
 */
export const releasedWaiting = (
	structs: Struct[],
	stripped: Set<number>,
	before: Map<number, number>,
	after: Map<number, number>
): boolean => {
	const carried = carriedClocks(structs, stripped);
	for (const [client, clock] of after) {
		if (clock > Math.max(before.get(client) ?? 0, carried.get(client) ?? 0)) return true;
	}
	return false;
};

/** The deletes `doc`'s engine holds pending: of items it does not hold yet. */
export const pendingDeletes = (doc: YDoc): Decoded['ds'] =>
	doc.store.pendingDs ? decodeCached(Y, doc.store.pendingDs).ds : Y.createIdSet();

/** `into` with the ranges of `from` added — of the clients `keep` selects. */
export const addIds = (
	into: Decoded['ds'],
	from: Decoded['ds'],
	keep: (client: number) => boolean = () => true
): Decoded['ds'] => {
	for (const [client, ranges] of from.clients) {
		if (!keep(client)) continue;
		for (const { clock, len } of ranges.getIds()) into.add(client, clock, len);
	}
	return into;
};

/** Whether two byte strings are equal. */
export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
	a.length === b.length && a.every((byte, i) => byte === b[i]);

/** An update carrying only `deletes`. */
export const deletesUpdate = (deletes: Decoded['ds']): Uint8Array => {
	const encoder = new Y.UpdateEncoder();
	encoding.writeVarUint(encoder.restEncoder, 0); // no structs
	Y.writeIdSet(encoder, deletes);
	return encoder.toUint8Array();
};

/** The engine forgets `ids` of its waiting deletes: it re-reads the others, which wait again. */
export const forgetWaiting = (doc: YDoc, ids: Decoded['ds']) => {
	if (ids.isEmpty()) return;
	const left = Y.diffIdSet(pendingDeletes(doc), ids);
	doc.store.pendingDs = null;
	if (!left.isEmpty()) Y.applyUpdate(doc, deletesUpdate(left), ROOM_ORIGIN);
};

/**
 * The ids of `ds` whose items `doc` integrated (not a Skip) — deleted ones
 * only, with `deleted`.
 */
const heldIds = (doc: YDoc, ds: Decoded['ds'], deleted = false): Decoded['ds'] => {
	const held = Y.createIdSet();
	for (const [client, ranges] of ds.clients) {
		const structs = doc.store.clients.get(client) ?? [];
		const stored = heldClock(doc, client);
		for (const { clock, len } of ranges.getIds()) {
			if (clock >= stored) continue;
			for (let i = Y.findIndexSS(structs, clock); i < structs.length; i++) {
				const struct = structs[i];
				if (struct.id.clock >= clock + len) break;
				if ((deleted && !struct.deleted) || struct instanceof Y.Skip) continue;
				const from = Math.max(clock, struct.id.clock);
				held.add(client, from, Math.min(clock + len, struct.id.clock + struct.length) - from);
			}
		}
	}
	return held;
};

/**
 * The deletes of `ds` that `doc` holds: their items integrated and deleted.
 * A relayer's delete of an item the room holds deleted is stored, even
 * when the delete itself was stripped (a map entry is deleted by the entry
 * that replaces it).
 */
export const heldDeletes = (doc: YDoc, ds: Decoded['ds']): Decoded['ds'] => heldIds(doc, ds, true);

/**
 * `read` with the engine's pending store set aside: what waits for a
 * dependency (structs, deletes of items it lacks) is never part of the
 * stored state — waiting deletes are stored apart, as `pending` records.
 */
export const withoutPending = <T>(doc: YDoc, read: () => T): T => {
	const { store } = doc;
	const held = [store.pendingStructs, store.pendingDs] as const;
	store.pendingStructs = null;
	store.pendingDs = null;
	try {
		return read();
	} finally {
		[store.pendingStructs, store.pendingDs] = held;
	}
};

/**
 * The live document as one update: its healed state — the engine
 * merged what each keystroke wrote and collected deleted content —,
 * without what waits (`withoutPending`). Memory never runs ahead of
 * storage, so it holds exactly what the stored records hold, collected.
 */
export const liveState = (doc: YDoc): Uint8Array =>
	withoutPending(doc, () => Y.encodeStateAsUpdate(doc));

/**
 * A room document's collection rules, before any update applies: it keeps
 * the content the last restore deleted while its undo stands (`keep`,
 * `room.history.undo`).
 */
const prepareRoomDoc = (doc: YDoc, keep: () => Decoded['ds'] | null): void => {
	keepFromCollection<Item>(
		doc,
		(it) => !(keep()?.intersects(it.id.client, it.id.clock, it.length) ?? false)
	);
};

/** A fresh room document (`prepareRoomDoc`'s collection rules). */
export const roomDoc = (keep: () => Decoded['ds'] | null): YDoc => {
	const doc = crdt.createDoc();
	prepareRoomDoc(doc, keep);
	return doc;
};

/** Admit stored or loaded updates into a room document (`prepareRoomDoc`'s collection rules). */
export const admit = (
	updates: Uint8Array | Uint8Array[],
	name: string,
	keep: () => Decoded['ds'] | null
): YDoc =>
	crdt.admission.admitUpdate(updates, name, { prepare: (doc) => prepareRoomDoc(doc, keep) });
