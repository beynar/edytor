import { DEAD, type Owner } from '../text/model.js';
import { claimedRank, compareIds, promotedRank } from './keys.js';
import type {
	BlockId,
	ChildSlot,
	DisplayOwnership,
	DocOrder,
	ModelView,
	ResolvedPlacement
} from './model.js';
import { getOr } from '../../utils.js';

export const isLiveIn = (v: Pick<ModelView, 'placements' | 'own'>, id: BlockId): boolean => {
	const slots = (v as { slots?: ReadonlyMap<BlockId, unknown> }).slots;
	if (slots) return slots.has(id);
	const { placements, own } = v;
	const seen = new Set<BlockId>();
	for (let cur: BlockId | null = id; cur !== null; ) {
		if (seen.has(cur) || own.hidden(cur)) return false;
		seen.add(cur);
		const pl = placements.get(cur);
		const dp: Owner | null = pl ? displaySlotOf(own, placements, pl, cur).parent : DEAD;
		if (dp === DEAD) return false;
		cur = dp;
	}
	return true;
};

const claimPath = (own: DisplayOwnership, owner: BlockId | null, parent: BlockId | null): number[] => {
	const path: number[] = [];
	for (let cur = parent, hops = 0; cur !== null && cur !== owner && hops < 256; hops++) {
		const holder = own.top(cur);
		if (holder === undefined) break;
		path.unshift(Math.max(0, own.claimIndex(holder, cur)));
		cur = holder;
	}
	return path;
};

const lineSlot = (
	own: DisplayOwnership,
	placements: ReadonlyMap<BlockId, ResolvedPlacement>,
	b: BlockId,
	shows: boolean
): { parent: BlockId; rank: string } | null => {
	const pl = placements.get(b);
	if (!pl || pl.parent === null) return null;
	const p = own.ownerOf(pl.parent);
	if (!shows)
		return p === pl.parent && own.lined?.(p) ? { parent: p, rank: pl.rank } : null;
	if (
		p === pl.parent &&
		!own.childless?.(p) &&
		!own.lined?.(p) &&
		!own.passes?.(p) &&
		!own.sheds?.(p, b)
	)
		return null;
	const slot = displaySlotOf(own, placements, pl, b);
	return slot.parent !== null && slot.parent !== DEAD && own.lined?.(slot.parent)
		? { parent: slot.parent, rank: slot.rank }
		: null;
};

export const displaySlotOf = (
	own: DisplayOwnership,
	placements: ReadonlyMap<BlockId, ResolvedPlacement>,
	pl: ResolvedPlacement,
	id: BlockId
): { parent: Owner | null; rank: string; reset: BlockId | null } => {
	let { parent, rank } = pl;
	let reset: BlockId | null = null;
	let promoted: BlockId | null = null;
	const resets = (b: BlockId) => own.island?.(b) === true || own.container?.(b) === true;
	for (let hops = 0; parent !== null; hops++) {
		const owner = own.ownerOf(parent);
		if (reset === null && owner !== parent && resets(parent)) reset = parent;
		const out = owner === DEAD ? parent : owner;
		const shows =
			owner !== DEAD &&
			!own.childless?.(owner) &&
			!own.passes?.(owner) &&
			!own.sheds?.(owner, id);
		const line = own.lined && lineSlot(own, placements, shows ? owner : out, shows);
		if (line) {
			const slot = displaySlotOf(own, placements, placements.get(line.parent)!, line.parent);
			return {
				parent: slot.parent,
				rank: promotedRank(slot.rank, promotedRank(line.rank, rank)),
				reset: reset ?? line.parent
			};
		}
		if (shows) {
			if (reset === null && promoted !== null && own.container?.(owner)) reset = promoted;
			return {
				parent: owner,
				rank:
					owner !== parent
						? claimedRank(claimPath(own, owner, parent), rank)
						: hops === 0
							? (own.slotRank?.(owner, id, rank) ?? rank)
							: rank,
				reset
			};
		}
		promoted ??= out;
		const up = placements.get(out);
		if (!up || hops > placements.size) return { parent: DEAD, rank, reset };
		if (reset === null && resets(out)) reset = out;
		rank = promotedRank(up.rank, rank);
		parent = up.parent;
	}
	return { parent: null, rank, reset };
};

export const displayParentOf = (
	own: DisplayOwnership,
	pl: ResolvedPlacement,
	placements: ReadonlyMap<BlockId, ResolvedPlacement>,
	id: BlockId
): Owner | null => displaySlotOf(own, placements, pl, id).parent;

export const childrenIndex = (
	placements: Map<BlockId, ResolvedPlacement>,
	own: DisplayOwnership
): Map<BlockId | null, ChildSlot[]> => {
	const index = new Map<BlockId | null, ChildSlot[]>();
	for (const [id, pl] of placements) {
		if (own.hidden(id)) continue;
		const { parent, rank, reset } = displaySlotOf(own, placements, pl, id);
		if (parent === DEAD) continue;
		getOr(index, parent, () => []).push(reset === null ? { id, rank } : { id, rank, reset });
	}
	for (const bucket of index.values()) bucket.sort(bySlot);
	return index;
};

export const bySlot = (a: { id: BlockId; rank: string }, b: { id: BlockId; rank: string }): number =>
	a.rank === b.rank ? compareIds(a.id, b.id) : a.rank < b.rank ? -1 : 1;

export const documentOrder = (kids: ModelView['kids']): DocOrder => {
	const ids: BlockId[] = [];
	const at = new Map<BlockId, number>();
	const stack = [...(kids.get(null) ?? [])].reverse();
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		at.set(next.id, ids.length);
		ids.push(next.id);
		const own = kids.get(next.id) ?? [];
		for (let i = own.length - 1; i >= 0; i--) stack.push(own[i]);
	}
	return { ids, at };
};
