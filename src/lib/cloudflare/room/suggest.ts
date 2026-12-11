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
 * - text in a block's backing text (an insertion; a split's boundary; a
 *   merge's claim of a block its user made; a mark next to its user's own
 *   text), and an atom's attrs of an atom its user made;
 * - a block its user made (its registry entry, attrs, children's slots) and
 *   a home slot naming such a block in any block's sequence;
 * - a hold record naming only its user's units (deleting its own text).
 *
 * Anything else strips the client from the frame, as a forged mark does, and
 * a delete of an item another user wrote is dropped. Residuals: a mark both of
 * whose ends touch its user's text covers what lies between them, and its user
 * may delete its own accepted text directly (the room reads no record's
 * decisions). Pure reads of the room document and the frame.
 */
import { Y } from '../../crdt/engine.js';
import {
	ATTRIBUTION_ROOT,
	BLOCK_NODE,
	CONTENT_NODE,
	DEL_PREFIX,
	INLINE_NODE,
	REGISTRY_KEY,
	SUGGEST_ROOT,
	TEXT_DELETES_ROOT,
	WITHDRAW_PREFIX
} from '../../crdt/schema.js';
import { asEngineDoc, firstItem } from '../../crdt/structs.js';
import { isBoundary, isClaimItem } from '../../crdt/text/items.js';
import { indexOf } from '../../crdt/text/runs.js';
import type { YDoc } from '../../crdt/index.js';
import type { Decoded, Struct } from './context.js';
import { isId } from './forged.js';
import { heldClock, runsOf, storedStruct, structAt } from './updates.js';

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

/** What a frame of a suggest-only socket may not write: the clients to strip, the deletes to drop. */
export const suggestOnly = (
	doc: YDoc,
	{ structs, ds }: Decoded,
	skip: Set<number>,
	owns: (client: number) => boolean,
	replica: number | null,
	frame: Map<number, Struct[]> = runsOf(structs)
): { strip: Set<number>; deletes: Decoded['ds'] } => {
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
	let cachedOwn: ReturnType<ReturnType<typeof indexOf>['view']>['own'] | null = null;
	const own = () => (cachedOwn ??= indexOf(asEngineDoc(doc)).view().own);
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
	const frameClaims = new Map<string, { home: string; id: Id; item: Struct }[]>();
	const scanFrameContent = () => {
		if (frameContentScanned) return;
		frameContentScanned = true;
		for (const s of structs) {
			if (!(s instanceof Y.Item)) continue;
			const p = placeIn(s.id);
			if (!p) continue;
			const home = contentBlockId(p.parent);
			if (home === null) continue;
			const v = (s as Struct & { content: Content }).content.getContent?.()[0];
			if (isBoundary(v)) {
				let list = frameSplits.get(v.s);
				if (!list) frameSplits.set(v.s, (list = []));
				list.push({ home, id: s.id });
			} else if (isClaimItem(v) && owns(s.id.client)) {
				let list = frameClaims.get(v.m);
				if (!list) frameClaims.set(v.m, (list = []));
				list.push({ home, id: s.id, item: s });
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
	/** Whether a frame merge claim item `{ m: b }` is placed inside `b`'s own stream (a self-claim). */
	const isInsideOwnStream = (
		item: Struct,
		b: string,
		docStream: ReturnType<ReturnType<typeof own>['streamOf']>
	): boolean => {
		const seen = new Set<Struct>();
		let cur: Id | null = (item as unknown as { origin?: Id | null }).origin ?? null;
		while (cur !== null) {
			const stored = storedStruct(doc, cur.client, cur.clock);
			if (stored) {
				if (!(stored instanceof Y.Item)) return false;
				const si = stored as unknown as SeqItem;
				const v = si.content.getContent?.()[0];
				if (isBoundary(v) && v.s === b) return true;
				if (docStream) {
					const pos = Y.indexOfId(doc, stored.id, 0);
					if (pos) {
						if (pos.index >= docStream.start && pos.index < docStream.end) return true;
						if (si.deleted && pos.index === docStream.start) {
							for (let p = si.left ?? null; p; p = p.left ?? null) {
								if (p.deleted) continue;
								const pv = p.content.getContent?.()[0];
								return isBoundary(pv) && pv.s === b;
							}
						}
					}
				}
				return false;
			}
			const fItem = structAt(frame.get(cur.client) ?? [], cur.clock);
			if (!(fItem instanceof Y.Item) || seen.has(fItem)) return false;
			seen.add(fItem);
			const v = (fItem as Struct & { content: Content }).content.getContent?.()[0];
			if (isBoundary(v) && v.s === b) return true;
			cur = (fItem as unknown as { origin?: Id | null }).origin ?? null;
		}
		return false;
	};
	/** Whether a live non-self merge claim `{ m: b }` exists in `home`'s content (doc or owned frame item). */
	const hasLiveMergeClaim = (b: string, home: string): boolean => {
		const docStream = own().streamOf(b);
		if (docStream && docStream.home === home) {
			const claimer = own().top(b);
			if (claimer !== undefined && claimer !== b) {
				for (let it = firstItem<SeqItem>(docStream.text); it; it = it.right) {
					if (it.deleted) continue;
					const v = it.content.getContent?.()[0];
					if (isClaimItem(v) && v.m === b && !ds.has(it.id.client, it.id.clock)) return true;
				}
			}
		}
		scanFrameContent();
		for (const entry of frameClaims.get(b) ?? []) {
			if (
				entry.home === home &&
				!ds.has(entry.id.client, entry.id.clock) &&
				!isInsideOwnStream(entry.item, b, docStream)
			) {
				return true;
			}
		}
		return false;
	};
	const allowed = (s: Struct & { content: Content }): boolean => {
		const place = placeIn(s.id);
		if (place === null) return false;
		const parent = nodeOf(place.parent);
		const value = s.content.getContent?.()[0] as { b?: unknown; m?: unknown } | undefined;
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
			if (value?.m !== undefined) {
				if (!ownBlock(value.m)) return false;
				const home = foreignStreamHome(value.m as string);
				return home === null || contentBlockId(place.parent) === home;
			}
			return true;
		}
		if (parent.name === INLINE_NODE) return !!parent.item && owns(parent.item.client);
		if (parent.root === REGISTRY_KEY) {
			// A top-level home slot of its own block, or its own block's entry (never another's).
			if (place.key === null) return ownBlock(value?.b);
			const stored = registryMap?.get(place.key);
			return !stored || owns(stored.id.client);
		}
		if (parent.name === BLOCK_NODE) {
			if (s.content.priority !== undefined) return false;
			if (place.key === null && value?.b !== undefined) return ownBlock(value.b);
			if (!parent.item || !owns(parent.item.client)) return false;
			if (
				place.key !== null &&
				(place.key.startsWith(DEL_PREFIX) || place.key.startsWith(WITHDRAW_PREFIX))
			) {
				const b = blockIdOf(parent.item);
				const home = b ? foreignStreamHome(b) : null;
				if (home !== null && !boundaryDeleted(b!, home) && !hasLiveMergeClaim(b!, home)) {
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
		if (storedStruct(doc, client, clock) !== null) continue;
		if (client === replica || !owns(client) || !allowed(s as Struct & { content: Content }))
			strip.add(client);
	}
	// Deletes of what another user wrote are dropped.
	const deletes = Y.createIdSet();
	for (const [client, ranges] of ds.clients)
		if (!owns(client))
			for (const { clock, len } of ranges.getIds())
				if (clock < heldClock(doc, client)) deletes.add(client, clock, len);
	return { strip, deletes };
};
