/**
 * The suggest-only rule (`room.access.suggest`, `sugg.room.suggest`): what a
 * frame of a socket whose user may only suggest may write. Every struct must
 * be a suggestion's, under a client id of that user that is not the socket's
 * own replica (its writes are suggestion writers'):
 *
 * - a suggestion record (an attr of the root `suggest`), and what a record
 *   of its user holds (its attrs, its writer's id lists and operations);
 * - its own binding and profile (the attribution root: the trust rules
 *   check them);
 * - text in a block's backing text (an insertion; a split's boundary for its
 *   user's own block; a merge's claim of a block its user made — or a claim
 *   relocated by an own split/undo within the same display owner; a mark next
 *   to its user's own text), and an atom's attrs of an atom its user made;
 * - a block its user made (its registry entry, attrs, children's slots, with
 *   incarnation nonce `n` write-once and split-born blocks protected against
 *   deletion/re-nesting while their boundary stands) and a home slot naming
 *   such a block in any block's sequence;
 * - a hold record naming only its user's units (deleting its own text).
 *
 * Anything else strips the client from the frame, as a forged mark does, and
 * a delete of an item another user wrote (or of a split-born block's own
 * structural entries while its boundary stands) is dropped. As a final
 * invariant, any structural frame that would hide or drop even one displayed
 * text/inline unit owned by another user is rejected whole. Pure reads of the
 * room document and the frame.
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
	WITHDRAW_PREFIX
} from '../../crdt/schema.js';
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

/** Collect every displayed text/inline unit id (`client:clock`) NOT owned by `owns`. */
const visibleForeignUnits = (d: YDoc, owns: (client: number) => boolean): Set<string> => {
	const out = new Set<string>();
	const v = indexOf(asEngineDoc(d)).view();
	const cursors = new Map<unknown, ReturnType<typeof openRangeCursor>>();
	for (const id of v.order.ids) {
		const segs = v.own.display(id);
		if (!segs?.length) continue;
		for (const seg of segs) {
			let cur = cursors.get(seg.text);
			if (!cur) cursors.set(seg.text, (cur = openRangeCursor(seg.text)));
			for (const p of cur.read(seg.i0, seg.i1)) {
				if (p.len <= 0 || owns(p.id.client)) continue;
				for (let i = 0; i < p.len; i++) {
					out.add(`${p.id.client}:${p.id.clock + p.offset + i}`);
				}
			}
		}
	}
	return out;
};

/** What a frame of a suggest-only socket may not write: the clients to strip, the deletes to drop. */
export const suggestOnly = (
	doc: YDoc,
	decoded: Decoded,
	skip: Set<number>,
	owns: (client: number) => boolean,
	replica: number | null,
	frame: Map<number, Struct[]> = runsOf(decoded.structs)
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
			if (pn.name === BLOCK_NODE && p.key === NONCE && pn.item) {
				const k = `${pn.item.client}:${pn.item.clock}`;
				frameNonceCounts.set(k, (frameNonceCounts.get(k) ?? 0) + 1);
				continue;
			}
			const home = contentBlockId(p.parent);
			if (home === null) continue;
			const v = (s as Struct & { content: Content }).content.getContent?.()[0];
			if (isBoundary(v)) {
				let list = frameSplits.get(v.s);
				if (!list) frameSplits.set(v.s, (list = []));
				list.push({ home, id: s.id });
				if (owns(s.id.client) && ownBlock(v.s)) {
					let byHome = frameSplitsByHome.get(home);
					if (!byHome) frameSplitsByHome.set(home, (byHome = []));
					byHome.push({ s: v.s, id: s.id });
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
				const v = it.content.getContent?.()[0];
				if (isBoundary(v) && v.s === b && !ds.has(it.id.client, it.id.clock)) return false;
			}
		}
		scanFrameContent();
		for (const entry of frameSplits.get(b) ?? []) {
			if (entry.home === home && !ds.has(entry.id.client, entry.id.clock)) return false;
		}
		return true;
	};
	/**
	 * The `CONTENT_NODE` home block id where a legitimate merge-back `{ m: b }` for split-born
	 * block `b` lands: the stream home of the live block currently owning the stream immediately
	 * preceding `b` in `home`'s content (matching `sourceOf` + `claimInto`).
	 */
	const mergeTargetContent = (b: string, home: string): string | null => {
		const v = view();
		const o = v.own;
		const s = o.streamOf(b);
		if (s && s.home === home) {
			const streams = o.streamsIn(home);
			for (let i = streams.findIndex((x) => x.block === b) - 1; i >= 0; i--) {
				const owner = o.ownerOf(streams[i]!.block);
				if (typeof owner === 'string' && owner !== b && !v.blocks.get(owner)?.deleted) {
					return o.streamOf(owner)?.home ?? owner;
				}
			}
			return null;
		}
		// Split created in the same frame as merge: target is `home`'s current display owner's text.
		const owner = o.ownerOf(home);
		return typeof owner === 'string' && !v.blocks.get(owner)?.deleted
			? (o.streamOf(owner)?.home ?? owner)
			: home;
	};
	/** Whether `CONTENT_NODE` `home` holds a stream currently displayed by `owner`. */
	const contentOwnedBy = (home: string, owner: string): boolean => {
		const o = own();
		if (o.ownerOf(home) === owner) return true;
		return o.streamsIn(home).some((st) => o.ownerOf(st.block) === owner);
	};
	/**
	 * Pre-scan deleted own split boundaries and deleted own foreign-block claims in `ds`
	 * so undo of a `splitAt` that relocated a foreign claim `{ m }` can restore `{ m }`
	 * back to its prior holder's `CONTENT_NODE`.
	 */
	let undoScanDone = false;
	const deletedOwnSplitHomes = new Map<string, string>(); // splitId -> home
	const deletedOwnForeignClaims = new Set<string>(); // m
	const scanUndoDeletes = () => {
		if (undoScanDone) return;
		undoScanDone = true;
		if (ds.isEmpty()) return;
		for (const [client, ranges] of ds.clients) {
			if (!owns(client)) continue;
			for (const { clock, len } of ranges.getIds()) {
				for (let k = clock; k < clock + len; k++) {
					const item = at({ client, clock: k });
					if (!(item instanceof Y.Item)) continue;
					const p = placeIn(item.id);
					if (!p) continue;
					const home = contentBlockId(p.parent);
					if (home === null) continue;
					const v = item.content.getContent?.()[0];
					if (isBoundary(v) && ownBlock(v.s)) deletedOwnSplitHomes.set(v.s, home);
					else if (isClaimItem(v) && !ownBlock(v.m)) deletedOwnForeignClaims.add(v.m);
				}
			}
		}
	};
	/**
	 * Whether writing a foreign-block merge claim `{ m }` into `CONTENT_NODE` `targetHome` is
	 * legitimately relocating an already-claimed foreign block during an own `splitAt` or its undo.
	 */
	const allowedRelocatedClaim = (m: string, targetHome: string): boolean => {
		const o = own();
		const topHolder = o.top(m);
		const curOwner = o.ownerOf(m);
		if (topHolder === undefined || typeof curOwner !== 'string') return false;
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
		// split boundary `{ s: oldSplit }` whose display currently holds `m`, restoring `{ m }`
		// into `oldSplit`'s home or preceding owner's content.
		scanUndoDeletes();
		if (deletedOwnForeignClaims.has(m)) {
			for (const [oldSplit, oldHome] of deletedOwnSplitHomes) {
				if (curOwner !== oldSplit && topHolder !== oldSplit) continue;
				if (targetHome === oldHome || targetHome === mergeTargetContent(oldSplit, oldHome)) {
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

	const relocatedForeignClaims = new Map<string, string>(); // m -> curOwner (for non-stripped writes)
	let needsPostCheck = false;

	const allowed = (s: Struct & { content: Content }): boolean => {
		const place = placeIn(s.id);
		if (place === null) return false;
		const parent = nodeOf(place.parent);
		const value = s.content.getContent?.()[0] as
			| { b?: unknown; m?: unknown; s?: unknown; n?: unknown }
			| undefined;
		if (parent.root === SUGGEST_ROOT || parent.root === ATTRIBUTION_ROOT) return true;
		if (parent.name === 'suggestion') return !!parent.item && owns(parent.item.client);
		if (parent.root === TEXT_DELETES_ROOT) {
			const ids = s.content.ids ?? [];
			return ids.every((v, i) => i % 3 !== 0 || owns(v));
		}
		if (parent.name === CONTENT_NODE) {
			// A mark (a format item: its key and value).
			if (s.content.key !== undefined) {
				const { origin, rightOrigin } = s as unknown as {
					origin: Id | null;
					rightOrigin: Id | null;
				};
				return (
					(isId(origin) && owns(origin.client)) || (isId(rightOrigin) && owns(rightOrigin.client))
				);
			}
			if (isBoundary(value)) {
				needsPostCheck = true;
				return ownBlock(value.s);
			}
			if (isClaimItem(value)) {
				needsPostCheck = true;
				const targetHome = contentBlockId(place.parent);
				if (targetHome === null) return false;
				if (ownBlock(value.m)) {
					const home = foreignStreamHome(value.m);
					return home === null || targetHome === mergeTargetContent(value.m, home);
				}
				if (allowedRelocatedClaim(value.m, targetHome)) {
					const curOwner = own().ownerOf(value.m);
					if (typeof curOwner === 'string') relocatedForeignClaims.set(value.m, curOwner);
					return true;
				}
				return false;
			}
			return true;
		}
		if (parent.name === INLINE_NODE) return !!parent.item && owns(parent.item.client);
		if (parent.root === REGISTRY_KEY) {
			needsPostCheck = true;
			// A top-level home slot of its own block, or its own block's entry (never another's).
			if (place.key === null) return ownBlock(value?.b);
			const stored = registryMap?.get(place.key);
			return !stored || owns(stored.id.client);
		}
		if (parent.name === BLOCK_NODE) {
			if (s.content.priority !== undefined) return false;
			if (place.key === null && value?.b !== undefined) {
				needsPostCheck = true;
				if (!ownBlock(value.b)) return false;
				// Never nest a foreign-stream split-born block inside an own created block.
				if (
					foreignStreamHome(value.b as string) !== null &&
					parent.item &&
					owns(parent.item.client)
				) {
					return false;
				}
				return true;
			}
			if (!parent.item || !owns(parent.item.client)) return false;
			if (place.key === NONCE) {
				needsPostCheck = true;
				scanFrameContent();
				const k = `${parent.item.client}:${parent.item.clock}`;
				if (hasStoredNonce(parent.item) || (frameNonceCounts.get(k) ?? 0) > 1) return false;
				return true;
			}
			if (place.key === CONTENT) {
				needsPostCheck = true;
				return true;
			}
			if (
				place.key !== null &&
				(place.key.startsWith(DEL_PREFIX) || place.key.startsWith(WITHDRAW_PREFIX))
			) {
				needsPostCheck = true;
				const b = blockIdOf(parent.item);
				const home = b ? foreignStreamHome(b) : null;
				if (home !== null && !boundaryDeleted(b!, home)) return false;
			}
			return true;
		}
		return false;
	};
	for (const s of structs) {
		const { client, clock } = s.id;
		if (!(s instanceof Y.Item) || skip.has(client) || strip.has(client)) continue;
		if (storedStruct(doc, client, clock) !== null) continue;
		if (client === replica || !owns(client) || !allowed(s as Struct & { content: Content }))
			strip.add(client);
	}
	// If any client that wrote a relocated foreign claim was stripped, don't exempt its delete.
	const liveRelocated = new Set<string>();
	if (relocatedForeignClaims.size > 0) {
		for (const s of structs) {
			if (!(s instanceof Y.Item) || skip.has(s.id.client) || strip.has(s.id.client)) continue;
			const p = placeIn(s.id);
			if (!p || contentBlockId(p.parent) === null) continue;
			const v = (s as Struct & { content: Content }).content.getContent?.()[0];
			if (isClaimItem(v) && relocatedForeignClaims.has(v.m)) liveRelocated.add(v.m);
		}
	}

	const deletes = Y.createIdSet();
	const isProtectedSplitBlock = (b: string | null): boolean => {
		if (!b) return false;
		const home = foreignStreamHome(b);
		return home !== null && !boundaryDeleted(b, home);
	};
	for (const [client, ranges] of ds.clients) {
		const held = heldClock(doc, client);
		if (!owns(client)) {
			// Deletes of what another user wrote are dropped, except a stored `{ m }` claim
			// legitimately relocated in this frame by an own split (`splitAt`).
			for (const { clock, len } of ranges.getIds()) {
				if (clock >= held) continue;
				const end = Math.min(clock + len, held);
				if (liveRelocated.size === 0) {
					deletes.add(client, clock, len);
					continue;
				}
				for (let k = clock; k < end; k++) {
					const stored = storedStruct(doc, client, k) as (Struct & { content: Content }) | null;
					const v = stored instanceof Y.Item ? stored.content.getContent?.()[0] : undefined;
					if (
						isClaimItem(v) &&
						liveRelocated.has(v.m) &&
						stored instanceof Y.Item &&
						contentBlockId(stored.parent) !== null
					) {
						needsPostCheck = true;
						continue;
					}
					deletes.add(client, k, 1);
				}
				if (clock + len > end) deletes.add(client, end, clock + len - end);
			}
			continue;
		}
		// Own deletes: protect split-born block's structural entries while its boundary stands,
		// and protect any foreign-block claim `{ m }` unless a replacement was written in this frame.
		for (const { clock, len } of ranges.getIds()) {
			for (let k = clock; k < clock + len; k++) {
				const item = at({ client, clock: k });
				if (!(item instanceof Y.Item)) continue;
				const p = placeIn(item.id);
				if (!p) continue;
				const pn = nodeOf(p.parent);
				const v = item.content.getContent?.()[0] as { b?: unknown; m?: unknown } | undefined;
				let drop = false;
				if (pn.root === REGISTRY_KEY) {
					needsPostCheck = true;
					if (p.key !== null && isProtectedSplitBlock(p.key)) drop = true;
					else if (p.key === null && typeof v?.b === 'string' && isProtectedSplitBlock(v.b))
						drop = true;
				} else if (pn.name === BLOCK_NODE) {
					needsPostCheck = true;
					if (p.key === null && typeof v?.b === 'string' && isProtectedSplitBlock(v.b)) {
						drop = true;
					} else if (
						(p.key === NONCE || p.key === CONTENT) &&
						isProtectedSplitBlock(blockIdOf(pn.item))
					) {
						drop = true;
					}
				} else if (pn.name === CONTENT_NODE) {
					if (isBoundary(v)) needsPostCheck = true;
					else if (isClaimItem(v)) {
						needsPostCheck = true;
						if (!ownBlock(v.m) && !liveRelocated.has(v.m)) drop = true;
					}
				}
				if (drop) {
					if (k < held) deletes.add(client, k, 1);
					else strip.add(client);
				}
			}
		}
	}

	// Defense-in-depth invariant: any admitted structural write/delete must preserve every
	// currently displayed text/inline unit owned by another user.
	if (needsPostCheck) {
		const beforeForeign = visibleForeignUnits(doc, owns);
		if (beforeForeign.size > 0) {
			const stripAll = new Set([...skip, ...strip]);
			let lost = false;
			try {
				const copy = crdt.createDoc();
				Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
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
				const afterForeign = visibleForeignUnits(copy, owns);
				for (const unit of beforeForeign) {
					if (!afterForeign.has(unit)) {
						lost = true;
						break;
					}
				}
			} catch {
				lost = true;
			}
			if (lost) {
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
					for (const { clock, len } of ranges.getIds()) {
						if (clock < held) deletes.add(client, clock, len);
					}
				}
			}
		}
	}

	return { strip, deletes };
};
