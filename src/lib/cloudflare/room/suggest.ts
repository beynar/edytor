/**
 * The suggest-only rule (`room.access.suggest`, `sugg.room.suggest`): what a
 * frame of a socket whose user may only suggest may write. Every struct must
 * be a suggestion's, under a client id of that user that is not the socket's
 * own replica (its writes are suggestion writers'):
 *
 * - a suggestion record (a map attr of the root `suggest`, never a root hold
 *   or move record), and what a record of its user holds (its attrs, its
 *   writer's id lists and operations);
 * - its own binding and profile (map attrs of the attribution root, never a
 *   root hold or move record);
 * - text in a block's backing text: plain text strings, inline atom nodes,
 *   format marks next to its user's own text, split boundaries naming only its
 *   user's own block, and merge claims naming its user's own block (or
 *   relocating an existing claim during an own split / undo within the same
 *   display owner) — every element of multi-element items checked, never
 *   arbitrary values;
 * - a block its user made (its registry entry, attrs, children's slots, with
 *   incarnation nonce `n` write-once, split-born blocks protected against
 *   deletion/re-nesting/non-content retyping while their boundary stands) and
 *   a home slot naming such a block in any block's sequence;
 * - a hold record in `textdel` naming only its user's units (deleting its own
 *   text).
 *
 * Anything else strips the client from the frame, as a forged mark does, and
 * a delete of an item another user wrote (or of a split-born block's own
 * structural entries while its boundary stands) is dropped in O(actual structs).
 * As a final defense-in-depth invariant, any non-plain-text frame (or frame
 * with missing origins / pending structs) is simulated on a scratch copy with
 * the room's block semantics and rejected whole if it leaves pending structs,
 * throws, or loses/reorders even one displayed foreign text/inline unit.
 */
import { Y } from '../../crdt/engine.js';
import {
	ATTRIBUTION_ROOT,
	BLOCK_NODE,
	CONTENT,
	CONTENT_NODE,
	DEL_PREFIX,
	INLINE_NODE,
	NONCE,
	REGISTRY_KEY,
	SUGGEST_ROOT,
	TEXT_DELETES_ROOT,
	TYPE,
	WITHDRAW_PREFIX
} from '../../crdt/schema.js';
import { defaultSemantics, facadeConfigOf } from '../../crdt/semantics.js';
import { asEngineDoc, firstItem } from '../../crdt/structs.js';
import { isBoundary, isClaimItem } from '../../crdt/text/items.js';
import { openRangeCursor } from '../../crdt/text/model.js';
import { indexOf } from '../../crdt/text/runs.js';
import type { YDoc } from '../../crdt/index.js';
import { crdt, type Decoded, type Struct } from './context.js';
import { isId } from './forged.js';
import { heldClock, runsOf, storedStruct, structAt, withoutClients } from './updates.js';

type Id = { client: number; clock: number };
type Content = {
	type?: { name?: string };
	str?: string;
	key?: string;
	ids?: number[];
	priority?: number;
	getContent?: () => unknown[];
};
type SeqItem = {
	id: Id;
	deleted: boolean;
	left?: SeqItem | null;
	right: SeqItem | null;
	content: Content;
};
type Lookups = ReturnType<typeof facadeConfigOf>;

const DEFAULT_LOOKUPS: Lookups = facadeConfigOf(defaultSemantics);
/** `ContentDeleted` wire tags (`1` plain deleted, `13` classed deleted, YP29). */
const isDeletedContent = (c: unknown): boolean => {
	const ref = (c as { getRef?: () => number } | undefined)?.getRef?.();
	return ref === 1 || ref === 13;
};

/**
 * Collect every displayed text/inline unit id (`client:clock`) NOT owned by `owns`,
 * in exact document display order, obeying the room's `rendersContent` / layout roles.
 */
const visibleForeignSequence = (
	d: YDoc,
	owns: (client: number) => boolean,
	lookups: Lookups
): string[] => {
	const out: string[] = [];
	const v = indexOf(asEngineDoc(d)).view();
	const cursors = new Map<unknown, ReturnType<typeof openRangeCursor>>();
	for (const id of v.order.ids) {
		const rec = v.blocks.get(id);
		if (!rec || rec.deleted) continue;
		const type = rec.node.getAttr(TYPE);
		if (typeof type === 'string' && lookups.rendersContent && !lookups.rendersContent(type)) {
			continue;
		}
		const segs = v.own.display(id);
		if (!segs?.length) continue;
		for (const seg of segs) {
			let cur = cursors.get(seg.text);
			if (!cur) cursors.set(seg.text, (cur = openRangeCursor(seg.text)));
			for (const p of cur.read(seg.i0, seg.i1)) {
				if (p.len <= 0 || owns(p.id.client)) continue;
				for (let i = 0; i < p.len; i++) {
					out.push(`${p.id.client}:${p.id.clock + p.offset + i}`);
				}
			}
		}
	}
	return out;
};

/** Binary-search the first struct in sorted `list` whose end exceeds `clock`. */
const firstOverlapping = (list: readonly Struct[], clock: number): number => {
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const s = list[mid]!;
		if (s.id.clock + s.length <= clock) lo = mid + 1;
		else hi = mid;
	}
	return lo;
};

/** What a frame of a suggest-only socket may not write: the clients to strip, the deletes to drop. */
export const suggestOnly = (
	doc: YDoc,
	decoded: Decoded,
	skip: Set<number>,
	owns: (client: number) => boolean,
	replica: number | null,
	frame: Map<number, Struct[]> = runsOf(decoded.structs),
	lookups: Lookups = DEFAULT_LOOKUPS
): { strip: Set<number>; deletes: Decoded['ds'] } => {
	const { structs, ds } = decoded;
	const strip = new Set<number>();
	const places = new Map<Struct, { key: string | null; parent: unknown } | null>();
	const shareNames = new Map<unknown, string>();
	for (const [name, type] of doc.share) shareNames.set(type, name);
	/** The struct at `id`, the room's or the frame's. */
	const at = (id: Id) =>
		(storedStruct(doc, id.client, id.clock) ?? structAt(frame.get(id.client) ?? [], id.clock)) as
			| (Struct & { content: Content })
			| undefined;
	/**
	 * Walk every real `Y.Item` overlapping `[clock, clock + len)` in `doc` and `frame`
	 * in O(overlapping structs), never iterating unbounded sender-supplied lengths.
	 */
	const eachItemInRange = (
		client: number,
		clock: number,
		len: number,
		fn: (
			item: Struct & { content: Content },
			startOff: number,
			endOff: number,
			inDoc: boolean
		) => void
	) => {
		const end = clock + len;
		const docStructs = doc.store.clients.get(client);
		if (docStructs?.length) {
			for (let i = firstOverlapping(docStructs, clock); i < docStructs.length; i++) {
				const s = docStructs[i]!;
				if (s.id.clock >= end) break;
				if (!(s instanceof Y.Item)) continue;
				const s0 = Math.max(clock, s.id.clock);
				const s1 = Math.min(end, s.id.clock + s.length);
				if (s0 < s1) fn(s as Struct & { content: Content }, s0 - s.id.clock, s1 - s.id.clock, true);
			}
		}
		const frameStructs = frame.get(client);
		if (frameStructs?.length) {
			for (let i = firstOverlapping(frameStructs, clock); i < frameStructs.length; i++) {
				const s = frameStructs[i]!;
				if (s.id.clock >= end) break;
				if (!(s instanceof Y.Item)) continue;
				if (storedStruct(doc, client, s.id.clock) !== null) continue;
				const s0 = Math.max(clock, s.id.clock);
				const s1 = Math.min(end, s.id.clock + s.length);
				if (s0 < s1)
					fn(s as Struct & { content: Content }, s0 - s.id.clock, s1 - s.id.clock, false);
			}
		}
	};
	/**
	 * Where the item at `id` sits: its map key (`null` in a sequence) and its
	 * parent, read from the item or, for an encoded one that names neither,
	 * from an origin of it (left, else right: one sequence, or one key).
	 */
	const placeIn = (id: Id): { key: string | null; parent: unknown } | null => {
		let chain: Struct[] | null = null;
		let result: { key: string | null; parent: unknown } | null = null;
		for (let next: Id | null = id; next !== null; ) {
			const held = storedStruct(doc, next.client, next.clock);
			if (held) {
				result = held instanceof Y.Item ? { key: held.parentSub, parent: held.parent } : null;
				break;
			}
			const item = structAt(frame.get(next.client) ?? [], next.clock) as
				| (Struct & {
						origin: Id | null;
						rightOrigin: Id | null;
						parent: unknown;
						parentSub: string | null;
				  })
				| undefined;
			if (!(item instanceof Y.Item)) {
				result = null;
				break;
			}
			if (places.has(item)) {
				result = places.get(item)!;
				break;
			}
			if (chain !== null && chain.includes(item)) {
				result = null;
				break;
			}
			if (item.parent !== null || item.parentSub !== null) {
				result = { key: item.parentSub, parent: item.parent };
				places.set(item, result);
				break;
			}
			(chain ??= []).push(item);
			next = item.origin ?? item.rightOrigin;
		}
		if (chain !== null) {
			for (const s of chain) places.set(s, result);
		}
		return result;
	};
	/** The node (and its item) a place's parent names: a root's name, or a nested node's. */
	const nodeOf = (parent: unknown): { root?: string; name?: string; item?: Id } => {
		if (typeof parent === 'string') return { root: parent };
		if (isId(parent)) {
			const item = at(parent);
			return { name: item?.content?.type?.name, item: item?.id };
		}
		const node = parent as { _item?: { id: Id } | null; name?: string } | null;
		if (!node) return {};
		if (!node._item) {
			return { root: shareNames.get(parent) };
		}
		return { name: node.name, item: node._item.id };
	};
	const registryMap = (doc.share.get(REGISTRY_KEY) as { _map?: Map<string, Struct> } | undefined)
		?._map;
	const suggestMap = (doc.share.get(SUGGEST_ROOT) as { _map?: Map<string, Struct> } | undefined)
		?._map;
	let frameOwnBlocks: Set<string> | null = null;
	/** A block `id` whose node a client of this user made (in the room or the frame). */
	const ownBlock = (id: unknown): boolean => {
		if (typeof id !== 'string') return false;
		const stored = registryMap?.get(id);
		if (stored) return owns(stored.id.client);
		if (frameOwnBlocks === null) {
			frameOwnBlocks = new Set();
			for (const s of structs) {
				if (!(s instanceof Y.Item) || !owns(s.id.client)) continue;
				const place = placeIn(s.id);
				if (place?.key != null && nodeOf(place.parent).root === REGISTRY_KEY) {
					frameOwnBlocks.add(place.key);
				}
			}
		}
		return frameOwnBlocks.has(id);
	};
	let cachedView: ReturnType<ReturnType<typeof indexOf>['view']> | null = null;
	const view = () => (cachedView ??= indexOf(asEngineDoc(doc)).view());
	const own = () => view().own;
	/** The block id of a `BLOCK_NODE` item in `REGISTRY_KEY` (stored or frame). */
	const blockIdOf = (itemId: Id | undefined): string | null => {
		if (!itemId) return null;
		const p = placeIn(itemId);
		return p?.key != null && nodeOf(p.parent).root === REGISTRY_KEY ? p.key : null;
	};
	/** The home block id of a `CONTENT_NODE` parent (stored or frame). */
	const contentBlockId = (parent: unknown): string | null => {
		const cn = nodeOf(parent);
		if (cn.name !== CONTENT_NODE || !cn.item) return null;
		const cp = placeIn(cn.item);
		if (!cp) return null;
		const bn = nodeOf(cp.parent);
		return bn.name === BLOCK_NODE ? blockIdOf(bn.item) : null;
	};
	let frameContentScanned = false;
	const frameSplits = new Map<string, { home: string; id: Id }[]>();
	const frameSplitsByHome = new Map<string, { s: string; id: Id }[]>();
	const frameNonceCounts = new Map<string, number>();
	const scanFrameContent = () => {
		if (frameContentScanned) return;
		frameContentScanned = true;
		for (const s of structs) {
			if (!(s instanceof Y.Item)) continue;
			const p = placeIn(s.id);
			if (!p) continue;
			const pn = nodeOf(p.parent);
			const content = (s as Struct & { content: Content }).content;
			if (isDeletedContent(content)) continue;
			if (pn.name === BLOCK_NODE && p.key === NONCE && pn.item) {
				const k = `${pn.item.client}:${pn.item.clock}`;
				frameNonceCounts.set(k, (frameNonceCounts.get(k) ?? 0) + 1);
				continue;
			}
			const home = contentBlockId(p.parent);
			if (home === null) continue;
			if (content.str !== undefined || content.key !== undefined || content.type !== undefined)
				continue;
			const items = content.getContent?.() ?? [];
			for (let i = 0; i < items.length; i++) {
				const v = items[i];
				if (isBoundary(v)) {
					const itemId = { client: s.id.client, clock: s.id.clock + i };
					let list = frameSplits.get(v.s);
					if (!list) frameSplits.set(v.s, (list = []));
					list.push({ home, id: itemId });
					if (owns(s.id.client) && ownBlock(v.s)) {
						let byHome = frameSplitsByHome.get(home);
						if (!byHome) frameSplitsByHome.set(home, (byHome = []));
						byHome.push({ s: v.s, id: itemId });
					}
				}
			}
		}
	};
	/**
	 * If block `b` is split-born on a foreign block's `CONTENT_NODE` (`home !== b && !ownBlock(home)`),
	 * returns that foreign `home` block id; otherwise `null`.
	 */
	const foreignStreamHome = (b: string): string | null => {
		const docStream = own().streamOf(b);
		if (docStream && docStream.home !== b && !ownBlock(docStream.home)) return docStream.home;
		scanFrameContent();
		for (const entry of frameSplits.get(b) ?? []) {
			if (entry.home !== b && !ownBlock(entry.home)) return entry.home;
		}
		return null;
	};
	/** Whether every live split boundary `{ s: b }` in `home`'s content (doc and frame) is deleted by `ds`. */
	const boundaryDeleted = (b: string, home: string): boolean => {
		const docStream = own().streamOf(b);
		if (docStream && docStream.home === home) {
			for (let it = firstItem<SeqItem>(docStream.text); it; it = it.right) {
				if (it.deleted) continue;
				if (it.content.str !== undefined || it.content.key !== undefined || it.content.type)
					continue;
				const arr = it.content.getContent?.() ?? [];
				for (let i = 0; i < arr.length; i++) {
					const v = arr[i];
					if (isBoundary(v) && v.s === b && !ds.has(it.id.client, it.id.clock + i)) return false;
				}
			}
		}
		scanFrameContent();
		for (const entry of frameSplits.get(b) ?? []) {
			if (entry.home === home && !ds.has(entry.id.client, entry.id.clock)) return false;
		}
		return true;
	};
	/** Whether `CONTENT_NODE` `home` holds a stream currently displayed by `owner`. */
	const contentOwnedBy = (home: string, owner: string): boolean => {
		const o = own();
		if (o.ownerOf(home) === owner) return true;
		return o.streamsIn(home).some((st) => o.ownerOf(st.block) === owner);
	};
	/**
	 * Whether `targetHome` is a legitimate `CONTENT_NODE` target for merging split-born `b` back
	 * into its preceding stream's owner (either the owner's own stream home or a `CONTENT_NODE`
	 * inside that owner's display chain, walking past intermediate own split-born blocks when
	 * `rejectAll` merges multiple consecutive own splits in one frame).
	 */
	const isAllowedMergeTarget = (
		b: string,
		home: string,
		targetHome: string,
		seen = new Set<string>()
	): boolean => {
		if (seen.has(b)) return false;
		seen.add(b);
		const v = view();
		const o = v.own;
		const s = o.streamOf(b);
		if (s && s.home === home) {
			const streams = o.streamsIn(home);
			for (let i = streams.findIndex((x) => x.block === b) - 1; i >= 0; i--) {
				const owner = o.ownerOf(streams[i]!.block);
				if (typeof owner !== 'string' || owner === b || v.blocks.get(owner)?.deleted) continue;
				const ownerHome = o.streamOf(owner)?.home ?? owner;
				if (targetHome === ownerHome || contentOwnedBy(targetHome, owner)) return true;
				if (ownBlock(owner)) {
					const ownHome = foreignStreamHome(owner);
					if (ownHome !== null && isAllowedMergeTarget(owner, ownHome, targetHome, seen)) {
						return true;
					}
					continue;
				}
				return false;
			}
			return false;
		}
		const owner = o.ownerOf(home);
		const prevOwner = typeof owner === 'string' && !v.blocks.get(owner)?.deleted ? owner : home;
		const ownerHome = o.streamOf(prevOwner)?.home ?? prevOwner;
		return targetHome === ownerHome || contentOwnedBy(targetHome, prevOwner);
	};
	/**
	 * Pre-scan deleted own split boundaries and deleted own claims in `ds` in O(actual structs)
	 * so undo of a `splitAt` that relocated a claim `{ m }` can restore `{ m }`.
	 */
	let undoScanDone = false;
	const deletedOwnSplitHomes = new Map<string, string>(); // splitId -> home
	const deletedOwnClaims = new Set<string>(); // m
	const scanUndoDeletes = () => {
		if (undoScanDone) return;
		undoScanDone = true;
		if (ds.isEmpty()) return;
		for (const [client, ranges] of ds.clients) {
			if (!owns(client)) continue;
			for (const { clock, len } of ranges.getIds()) {
				eachItemInRange(client, clock, len, (item, startOff, endOff) => {
					const p = placeIn(item.id);
					if (!p) return;
					const home = contentBlockId(p.parent);
					if (home === null) return;
					if (item.content.str !== undefined || item.content.key !== undefined || item.content.type)
						return;
					const arr = item.content.getContent?.() ?? [];
					for (let i = startOff; i < endOff && i < arr.length; i++) {
						const v = arr[i];
						if (isBoundary(v) && ownBlock(v.s)) deletedOwnSplitHomes.set(v.s, home);
						else if (isClaimItem(v)) deletedOwnClaims.add(v.m);
					}
				});
			}
		}
	};
	/**
	 * Whether writing a merge claim `{ m }` into `CONTENT_NODE` `targetHome` is legitimately
	 * relocating an ALREADY-claimed block `m` during an own `splitAt` or its undo.
	 */
	const allowedRelocatedClaim = (m: string, targetHome: string): boolean => {
		const o = own();
		const topHolder = o.top(m);
		if (topHolder === undefined) return false;
		const rawOwner = o.ownerOf(m);
		const curOwner = typeof rawOwner === 'string' ? rawOwner : o.ownerOf(topHolder);
		if (typeof curOwner !== 'string') return false;
		// Case 1: Forward `splitAt` — frame writes an own split boundary in `targetHome`,
		// and `targetHome` belongs to `curOwner`'s display chain.
		scanFrameContent();
		if (
			(frameSplitsByHome.get(targetHome)?.length ?? 0) > 0 &&
			contentOwnedBy(targetHome, curOwner)
		) {
			return true;
		}
		// Case 2: Undo of `splitAt` — frame deletes an own `{ m }` claim and deletes an own
		// split boundary `{ s: oldSplit }` whose display currently holds `m`, restoring `{ m }`.
		scanUndoDeletes();
		if (deletedOwnClaims.has(m)) {
			for (const [oldSplit, oldHome] of deletedOwnSplitHomes) {
				if (curOwner !== oldSplit && topHolder !== oldSplit) continue;
				if (targetHome === oldHome || isAllowedMergeTarget(oldSplit, oldHome, targetHome)) {
					return true;
				}
			}
		}
		return false;
	};
	/** Whether `blockItemId` already has a stored `NONCE` attr in `doc`. */
	const hasStoredNonce = (blockItemId: Id): boolean => {
		const stored = storedStruct(doc, blockItemId.client, blockItemId.clock);
		if (!(stored instanceof Y.Item)) return false;
		const node = (stored.content as { type?: { _map?: Map<string, Struct> } } | undefined)?.type;
		const entry = node?._map?.get(NONCE);
		return entry instanceof Y.Item && !entry.deleted;
	};

	const relocatedForeignClaims = new Set<string>();
	let needsPostCheck = false;
	let wroteClaim = false;
	/** Whether splitting the `ContentString` item containing `id` (after `id` for `origin`, before `id` for `rightOrigin`) would cut a UTF-16 surrogate pair. */
	const splitsSurrogate = (id: Id | null | undefined, after: boolean): boolean => {
		if (!isId(id)) return false;
		const target = at(id);
		if (!(target instanceof Y.Item)) return false;
		const str = target.content.str;
		if (str === undefined) return false;
		const idx = id.clock - target.id.clock + (after ? 1 : 0);
		if (idx <= 0 || idx >= str.length) return false;
		const prev = str.charCodeAt(idx - 1);
		const next = str.charCodeAt(idx);
		return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
	};
	/** Whether any `(client, clock, len)` range in a hold record cuts a UTF-16 surrogate pair in half. */
	const holdSplitsSurrogate = (ids: readonly number[]): boolean => {
		for (let i = 0; i + 2 < ids.length; i += 3) {
			const c = ids[i]!,
				k = ids[i + 1]!,
				l = ids[i + 2]!;
			if (l <= 0) continue;
			if (splitsSurrogate({ client: c, clock: k }, false)) return true;
			if (splitsSurrogate({ client: c, clock: k + l - 1 }, true)) return true;
		}
		return false;
	};

	const allowed = (s: Struct & { content: Content }): boolean => {
		const raw = s as unknown as { origin?: Id | null; rightOrigin?: Id | null };
		if ((isId(raw.origin) && !at(raw.origin)) || (isId(raw.rightOrigin) && !at(raw.rightOrigin))) {
			needsPostCheck = true;
		}
		const place = placeIn(s.id);
		if (place === null) return false;
		const parent = nodeOf(place.parent);
		// Never allow root-level ContentHold (YP20 hides text from ANY root!) outside TEXT_DELETES_ROOT,
		// and never allow ContentMove (priority) anywhere for a suggest-only user.
		if (s.content.priority !== undefined) return false;
		if (s.content.ids !== undefined) {
			if (holdSplitsSurrogate(s.content.ids)) return false;
			if (parent.root === TEXT_DELETES_ROOT) {
				return s.content.ids.every((v, i) => i % 3 !== 0 || owns(v));
			}
			// YP31: hold inside a nested `'suggestion'` record node holds nothing until accepted.
			if (parent.name === 'suggestion') return !!parent.item && owns(parent.item.client);
			return false;
		}
		if (parent.root === ATTRIBUTION_ROOT) return place.key !== null;
		if (parent.root === SUGGEST_ROOT) {
			if (place.key === null) return false;
			const stored = suggestMap?.get(place.key);
			return !stored || owns(stored.id.client);
		}
		if (parent.name === 'suggestion') return !!parent.item && owns(parent.item.client);
		if (parent.root === TEXT_DELETES_ROOT) return isDeletedContent(s.content);

		if (parent.name === CONTENT_NODE) {
			if (isDeletedContent(s.content)) return true;
			// 1. Format mark (ContentFormat): at least one neighbor must be owned.
			if (s.content.key !== undefined) {
				return (
					(isId(raw.origin) && owns(raw.origin.client)) ||
					(isId(raw.rightOrigin) && owns(raw.rightOrigin.client))
				);
			}
			// 2. Plain text (ContentString) — fast path, no post-check needed if origins resolved.
			if (s.content.str !== undefined) return true;
			// 3. Inline atom node (ContentType of INLINE_NODE).
			if (s.content.type !== undefined) return s.content.type.name === INLINE_NODE;
			// 4. ContentAny: EVERY element must be a valid own boundary or an allowed merge claim.
			const arr = s.content.getContent?.();
			if (!arr || arr.length === 0) return false;
			const targetHome = contentBlockId(place.parent);
			if (targetHome === null) return false;
			needsPostCheck = true;
			for (const v of arr) {
				if (isBoundary(v)) {
					if (!ownBlock(v.s)) return false;
				} else if (isClaimItem(v)) {
					wroteClaim = true;
					if (ownBlock(v.m)) {
						const relocated = allowedRelocatedClaim(v.m, targetHome);
						if (relocated) relocatedForeignClaims.add(v.m);
						const home = foreignStreamHome(v.m);
						if (home !== null && !relocated && !isAllowedMergeTarget(v.m, home, targetHome)) {
							return false;
						}
					} else if (allowedRelocatedClaim(v.m, targetHome)) {
						relocatedForeignClaims.add(v.m);
					} else {
						return false;
					}
				} else {
					// Reject arbitrary/malformed payloads ([7], [null], [{x:1}], etc.) that would brick the doc.
					return false;
				}
			}
			return true;
		}
		if (parent.name === INLINE_NODE) return !!parent.item && owns(parent.item.client);
		if (parent.root === REGISTRY_KEY) {
			needsPostCheck = true;
			if (isDeletedContent(s.content))
				return (
					place.key === null ||
					!registryMap?.get(place.key) ||
					owns(registryMap.get(place.key)!.id.client)
				);
			if (place.key === null) {
				const arr = s.content.getContent?.();
				return (
					!!arr &&
					arr.length > 0 &&
					arr.every((v) => v != null && typeof v === 'object' && ownBlock((v as { b?: unknown }).b))
				);
			}
			const stored = registryMap?.get(place.key);
			return !stored || owns(stored.id.client);
		}
		if (parent.name === BLOCK_NODE) {
			needsPostCheck = true;
			if (place.key === null) {
				if (isDeletedContent(s.content)) return true;
				const arr = s.content.getContent?.();
				if (!arr || arr.length === 0) return false;
				for (const v of arr) {
					const b = v != null && typeof v === 'object' ? (v as { b?: unknown }).b : undefined;
					if (!ownBlock(b)) return false;
					// Never nest a foreign-stream split-born block inside an own block.
					if (foreignStreamHome(b as string) !== null && parent.item && owns(parent.item.client)) {
						return false;
					}
				}
				return true;
			}
			if (!parent.item || !owns(parent.item.client)) return false;
			if (isDeletedContent(s.content)) return true;
			if (place.key === NONCE) {
				scanFrameContent();
				const k = `${parent.item.client}:${parent.item.clock}`;
				if (hasStoredNonce(parent.item) || (frameNonceCounts.get(k) ?? 0) > 1) return false;
				return true;
			}
			if (place.key === TYPE) {
				const b = blockIdOf(parent.item);
				if (b && foreignStreamHome(b) !== null) {
					const t = s.content.getContent?.()[0];
					if (typeof t !== 'string' || (lookups.rendersContent && !lookups.rendersContent(t))) {
						return false;
					}
				}
				return true;
			}
			if (place.key.startsWith(DEL_PREFIX) || place.key.startsWith(WITHDRAW_PREFIX)) {
				const b = blockIdOf(parent.item);
				const home = b ? foreignStreamHome(b) : null;
				if (home !== null && !ds.has(s.id.client, s.id.clock) && !boundaryDeleted(b!, home)) {
					return false;
				}
			}
			return true;
		}
		return false;
	};
	for (const s of structs) {
		const { client, clock } = s.id;
		if (!(s instanceof Y.Item) || skip.has(client) || strip.has(client)) continue;
		const raw = s as unknown as { origin?: Id | null; rightOrigin?: Id | null };
		if (splitsSurrogate(raw.origin, true) || splitsSurrogate(raw.rightOrigin, false)) {
			strip.add(client);
			continue;
		}
		if (storedStruct(doc, client, clock) !== null) {
			// Held whole: nothing new. Else the engine integrates the unheld tail: only plain text in a block's content.
			const end = clock + s.length;
			let cur = clock;
			for (
				let st = storedStruct(doc, client, cur);
				st && cur < end;
				st = storedStruct(doc, client, cur)
			) {
				cur = st.id.clock + st.length;
			}
			if (cur >= end) continue;
			const p = s.parent !== null ? { key: s.parentSub, parent: s.parent } : placeIn(s.id);
			if (
				!owns(client) ||
				client === replica ||
				(s.content as Content).str === undefined ||
				!p ||
				p.key !== null ||
				nodeOf(p.parent).name !== CONTENT_NODE
			) {
				strip.add(client);
			}
			continue;
		}
		if (client === replica || !owns(client) || !allowed(s as Struct & { content: Content }))
			strip.add(client);
	}

	// Collect foreign claims actually written by non-stripped clients (checking every element!).
	const liveRelocated = new Set<string>();
	if (relocatedForeignClaims.size > 0) {
		for (const s of structs) {
			if (!(s instanceof Y.Item) || skip.has(s.id.client) || strip.has(s.id.client)) continue;
			const p = placeIn(s.id);
			if (!p || contentBlockId(p.parent) === null) continue;
			const content = (s as Struct & { content: Content }).content;
			if (content.str !== undefined || content.key !== undefined || content.type !== undefined)
				continue;
			for (const v of content.getContent?.() ?? []) {
				if (isClaimItem(v) && relocatedForeignClaims.has(v.m)) liveRelocated.add(v.m);
			}
		}
	}

	const deletes = Y.createIdSet();
	const isProtectedSplitBlock = (b: string | null): boolean => {
		if (!b) return false;
		const home = foreignStreamHome(b);
		return home !== null && !boundaryDeleted(b, home);
	};
	let droppedForeignClaimDelete = false;
	for (const [client, ranges] of ds.clients) {
		const held = heldClock(doc, client);
		if (!owns(client)) {
			// Deletes of what another user wrote (including future clocks past `held`!) are
			// dropped, except stored `{ m }` claim elements legitimately relocated in this frame
			// by an own split (`splitAt`). O(actual structs).
			for (const { clock, len } of ranges.getIds()) {
				if (clock >= held || liveRelocated.size === 0) {
					deletes.add(client, clock, len);
					continue;
				}
				const end = Math.min(clock + len, held);
				let cursor = clock;
				eachItemInRange(client, clock, end - clock, (item, startOff, endOff, inDoc) => {
					if (!inDoc) return;
					const absStart = item.id.clock + startOff;
					if (absStart > cursor) deletes.add(client, cursor, absStart - cursor);
					const inContent = item instanceof Y.Item && contentBlockId(item.parent) !== null;
					const arr =
						inContent &&
						item.content.str === undefined &&
						item.content.key === undefined &&
						item.content.type === undefined
							? (item.content.getContent?.() ?? [])
							: null;
					for (let i = startOff; i < endOff; i++) {
						const v = arr?.[i];
						if (isClaimItem(v) && liveRelocated.has(v.m)) {
							needsPostCheck = true;
						} else {
							if (isClaimItem(v)) droppedForeignClaimDelete = true;
							deletes.add(client, item.id.clock + i, 1);
						}
					}
					cursor = item.id.clock + endOff;
				});
				if (cursor < clock + len) deletes.add(client, cursor, clock + len - cursor);
			}
			continue;
		}
		// Own deletes: O(actual structs), never looping over unbounded sender lengths.
		for (const { clock, len } of ranges.getIds()) {
			eachItemInRange(client, clock, len, (item, startOff, endOff, inDoc) => {
				const p = placeIn(item.id);
				if (!p) return;
				const pn = nodeOf(p.parent);
				let dropAll = false;
				if (pn.root === REGISTRY_KEY) {
					needsPostCheck = true;
					if (p.key !== null && isProtectedSplitBlock(p.key)) dropAll = true;
					else if (p.key === null) {
						const arr = item.content.getContent?.() ?? [];
						for (let i = startOff; i < endOff && i < arr.length; i++) {
							const v = arr[i] as { b?: unknown } | undefined;
							if (typeof v?.b === 'string' && isProtectedSplitBlock(v.b)) {
								if (inDoc) deletes.add(client, item.id.clock + i, 1);
								else strip.add(client);
							}
						}
					}
				} else if (pn.name === BLOCK_NODE) {
					needsPostCheck = true;
					if (p.key === null) {
						const arr = item.content.getContent?.() ?? [];
						for (let i = startOff; i < endOff && i < arr.length; i++) {
							const v = arr[i] as { b?: unknown } | undefined;
							if (typeof v?.b === 'string' && isProtectedSplitBlock(v.b)) {
								if (inDoc) deletes.add(client, item.id.clock + i, 1);
								else strip.add(client);
							}
						}
					} else if (
						(p.key === NONCE || p.key === CONTENT || p.key === TYPE) &&
						isProtectedSplitBlock(blockIdOf(pn.item))
					) {
						dropAll = true;
					}
				} else if (pn.name === CONTENT_NODE) {
					if (
						item.content.str === undefined &&
						item.content.key === undefined &&
						item.content.type === undefined
					) {
						const arr = item.content.getContent?.() ?? [];
						for (let i = startOff; i < endOff && i < arr.length; i++) {
							const v = arr[i];
							if (isBoundary(v)) needsPostCheck = true;
							else if (isClaimItem(v)) {
								needsPostCheck = true;
								if (!ownBlock(v.m) && !liveRelocated.has(v.m)) {
									if (inDoc) deletes.add(client, item.id.clock + i, 1);
									else strip.add(client);
								}
							}
						}
					}
				}
				if (dropAll) {
					if (inDoc) deletes.add(client, item.id.clock + startOff, endOff - startOff);
					else strip.add(client);
				}
			});
		}
	}

	const rejectWholeFrame = () => {
		for (const s of structs) {
			if (
				s instanceof Y.Item &&
				!skip.has(s.id.client) &&
				storedStruct(doc, s.id.client, s.id.clock) === null
			) {
				strip.add(s.id.client);
			}
		}
		for (const [client, ranges] of ds.clients) {
			const held = heldClock(doc, client);
			const foreign = !owns(client);
			for (const { clock, len } of ranges.getIds()) {
				if (foreign) deletes.add(client, clock, len);
				else if (clock < held) deletes.add(client, clock, Math.min(len, held - clock));
			}
		}
	};

	// Never partially admit a split that wrote relocated claims while dropping a foreign claim delete.
	if (droppedForeignClaimDelete && liveRelocated.size > 0) {
		rejectWholeFrame();
		return { strip, deletes };
	}

	// Defense-in-depth invariant: any non-plain-text frame (or frame with unresolved origins /
	// pending structs) must integrate cleanly without leaving pending structs AND must preserve
	// every displayed foreign text/inline unit in exact document order under the room's semantics.
	if (needsPostCheck) {
		const stripAll = new Set([...skip, ...strip]);
		let bad = false;
		const copy = crdt.createDoc();
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
		const facade = crdt.doc.create(asEngineDoc(copy), lookups);
		try {
			const beforeForeign = visibleForeignSequence(copy, owns, lookups);
			const candidate = withoutClients(
				decoded,
				stripAll,
				doc,
				deletes.isEmpty() ? undefined : deletes,
				undefined,
				undefined,
				frame
			);
			Y.applyUpdate(copy, candidate);
			// Ensure every admitted new struct from THIS frame actually integrated (never adds
			// pendingStructs, while tolerating pre-existing pendingStructs from other editors).
			for (const s of structs) {
				if (
					s instanceof Y.Item &&
					!stripAll.has(s.id.client) &&
					storedStruct(doc, s.id.client, s.id.clock) === null &&
					storedStruct(copy, s.id.client, s.id.clock) === null
				) {
					bad = true;
					break;
				}
			}
			if (!bad) {
				// Ensure server reads (`room.read()` / `facade.toJSON()`) never throw after this frame.
				facade.toJSON();
			}
			if (!bad && beforeForeign.length > 0) {
				const afterForeign = visibleForeignSequence(copy, owns, lookups);
				if (afterForeign.length !== beforeForeign.length) {
					bad = true;
				} else if (wroteClaim) {
					for (let i = 0; i < beforeForeign.length; i++) {
						if (afterForeign[i] !== beforeForeign[i]) {
							bad = true;
							break;
						}
					}
				} else {
					const afterSet = new Set(afterForeign);
					for (const unit of beforeForeign) {
						if (!afterSet.has(unit)) {
							bad = true;
							break;
						}
					}
				}
			}
		} catch {
			bad = true;
		} finally {
			facade.dispose();
		}
		if (bad) rejectWholeFrame();
	}

	return { strip, deletes };
};
