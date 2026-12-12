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

/**
 * THE liveness answer: `id` carries no live delete mark, owns
 * itself (`own.hidden` covers both: a delete-marked or unknown block owns
 * `DEAD`), and every display ancestor is live — i.e. it renders in
 * `project()`. Every op precondition, read and view consumer asks this.
 * O(depth).
 */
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

/**
 * The claims from `owner` down to `parent` (a block it displays through
 * merge claims), as each holder's claim index: the order the merged blocks'
 * children take after the owner's own children.
 */
const claimPath = (
	own: DisplayOwnership,
	owner: BlockId | null,
	parent: BlockId | null
): number[] => {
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
	if (!shows) return p === pl.parent && own.lined?.(p) ? { parent: p, rank: pl.rank } : null;
	if (
		p === pl.parent &&
		!own.childless?.(p) &&
		!own.lined?.(p) &&
		!own.passes?.(p) &&
		!own.sheds?.(p, b)
	)
		return null;
	const slot = displaySlotOf(own, placements, pl, b);
	return typeof slot.parent === 'string' && own.lined?.(slot.parent)
		? { parent: slot.parent, rank: slot.rank }
		: null;
};

/**
 * Where a placement DISPLAYS: its display parent and its rank in that
 * parent's children list. A live parent shows its children; a merged-away
 * one resolves to its claim owner, the merge destination (B+C merged while
 * A+B merged: C's children land on B, B is claimed by A → they display
 * under A). A delete-marked parent hides no unmarked child — promotion is
 * derived at read time (`del.blocks.promote`): the child takes the
 * deleted parent's slot, ranked just after it ({@link promotedRank}),
 * recursively. So whatever a peer split off, inserted or moved under a
 * block another writer deleted stays in the document. A childless owner (a
 * void kind, `own.childless`) sheds its children the same way: a
 * block a peer nests or splits under a block another peer retypes to a void
 * kind takes the void's slot on every replica, and returns under it if the
 * retype is undone. A block that displays out of an island — promoted out
 * of a deleted one, or under the owner of a merged-away one — names it
 * (`reset`, the innermost): while it still has the island's default child
 * kind it displays as its display parent's default child, as a delete or
 * merge of the island retypes the children it saw. A container (a list) is
 * a `reset` too: an item a peer adds to a list another peer's edit removes
 * shows as a paragraph, not as a bare item; a block promoted
 * INTO a container names the block it is promoted out of, so it shows as
 * the container's item as a delete's write makes it. A code line a peer adds
 * under a code block another peer deletes or merges shows as a paragraph,
 * not as a code line outside its code block. A line of an island declared
 * `lines` holds no children: they take the island's
 * slot, ranked in the line's order, with the island as `reset` — a block a
 * peer nested under a code line while an undone delete had made it a
 * paragraph shows right after the code block, and stays there when the
 * line is deleted. The layout rules pass the same way (`layout.*`):
 * a layout sheds a child that is no item of it into its own slot, right
 * after it (`own.sheds`, by the stored kind of `id`, the block placed), and
 * a block the layout rules do not display (`own.passes`: an empty or bare
 * item, a layout showing one item or none) hands its children its slot,
 * as a deleted one does — so the rank a dissolve's write gives the blocks
 * it moves (`promotedRank` of the layout's, then the item's) is the one
 * read here. `DEAD` only when the placement chain never reaches a live
 * parent (an unknown block).
 */
export const displaySlotOf = (
	own: DisplayOwnership,
	placements: ReadonlyMap<BlockId, ResolvedPlacement>,
	pl: ResolvedPlacement,
	id: BlockId
): { parent: Owner | null; rank: string; reset: BlockId | null } => {
	let { parent, rank } = pl,
		reset: BlockId | null = null,
		promoted: BlockId | null = null;
	const resets = (b: BlockId) => !!(own.island?.(b) || own.container?.(b));
	for (let hops = 0; parent !== null; hops++) {
		let owner = own.ownerOf(parent);
		if (owner === DEAD && !hops) {
			const r = own.rescue?.(id, parent);
			if (r !== undefined) owner = own.ownerOf((parent = r));
		}
		if (owner !== parent && resets(parent)) reset ??= parent;
		const live = owner === DEAD ? null : owner,
			out = live ?? parent,
			shed = live !== null && !!own.sheds?.(live, id),
			shows = live !== null && !own.childless?.(live) && !own.passes?.(live) && !shed,
			line = own.lined && lineSlot(own, placements, shows ? live : out, shows);
		if (line) {
			const slot = displaySlotOf(own, placements, placements.get(line.parent)!, line.parent);
			return {
				parent: slot.parent,
				rank: promotedRank(slot.rank, promotedRank(line.rank, rank)),
				reset: reset ?? line.parent
			};
		}
		if (shows) {
			if (promoted !== null && own.container?.(live)) reset ??= promoted;
			return {
				parent: live,
				rank:
					live !== parent
						? claimedRank(claimPath(own, live, parent), rank)
						: (own.slotRank?.(live, id, rank) ?? rank),
				reset
			};
		}
		promoted ??= out;
		const up = placements.get(out);
		if (!up || hops > placements.size) return { parent: DEAD, rank, reset };
		if (resets(out) || shed) reset ??= out;
		rank = promotedRank(up.rank, rank);
		parent = up.parent;
	}
	return { parent: null, rank, reset };
};

/** The parent under which block `id`'s placement DISPLAYS ({@link displaySlotOf}). */
export const displayParentOf = (
	own: DisplayOwnership,
	pl: ResolvedPlacement,
	placements: ReadonlyMap<BlockId, ResolvedPlacement>,
	id: BlockId
): Owner | null => displaySlotOf(own, placements, pl, id).parent;

/**
 * All visible children's lists at once: `parent|null → {id, rank}[]` sorted
 * by `(rank, id)` — ONE pass over `placements` plus one sort per list. This
 * is the order the projection emits; a promoted block's `rank` is its
 * promoted one ({@link displaySlotOf}).
 */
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

/** The order of a children list: by rank, ties by id ({@link compareIds}). */
export const bySlot = (
	a: { id: BlockId; rank: string },
	b: { id: BlockId; rank: string }
): number => (a.rank === b.rank ? compareIds(a.id, b.id) : a.rank < b.rank ? -1 : 1);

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
