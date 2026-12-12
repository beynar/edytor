import { DEV } from 'esm-env';
import type { EngineDoc, EngineNode, EngineTransaction } from '../../engine-api.js';
import {
	type BlockId,
	type BlockRec,
	bySlot,
	type ChildSlot,
	type ContentItem,
	type DisplayOwnership,
	displaySlotOf,
	type DocOrder,
	documentOrder,
	type ModelView,
	type ProjectedBlock,
	REGISTRY_KEY,
	type ResolvedPlacement
} from '../../placement/model.js';
import {
	CONTENT,
	CONTENT_NODE,
	DOC_DATA_ROOT,
	hasDeleteMark,
	hasWithdrawMark,
	isNodeLike,
	NONCE
} from '../../schema.js';
import {
	changedUnder,
	engineOps,
	firstItem,
	itemOf,
	queuedTransactions,
	sequenceLength,
	type StoreStruct,
	walkRange
} from '../../structs.js';
import {
	gapOfItem,
	headOf,
	type LiveRow,
	placeRow,
	type RowItem,
	rowLength,
	rowOf,
	segmentAt,
	segmentClaims,
	segmentOfCut,
	segmentOfGap,
	shiftGap,
	streamOfSegment
} from '../rows.js';
import type {
	ContentRun,
	DisplayRoles,
	Folded,
	IndexReport,
	KindRole,
	RunView,
	RunViewDebug
} from '../runs.js';
import {
	addTo,
	type Cached,
	CONTENT_ATTR,
	DATA_SEQ_FACET,
	dataOf,
	type Deps,
	dropFrom,
	EMPTY_IDS,
	EMPTY_RUNS,
	ENTRY_FACET,
	facetOf,
	indexChecks,
	keyOf,
	runEquals,
	sameShape,
	SEQ_FACET,
	typeAttr
} from './shared.js';
import { cloneJsonSafe, sameItems } from '../../../utils/json.js';
import {
	byId,
	canonKey,
	type Claim,
	cmpStamp,
	DEAD,
	deepFreeze,
	displayOf,
	isRowMark,
	type Owner,
	type RangeReadStats,
	readSegs,
	scanText,
	type Stamp,
	type Stream
} from '../model.js';
import { getOr } from '../../../utils.js';
import { removedKeys } from '../streams.js';
import { cellKey, denseKey, keyBetween, LAST_CELL, unlistedCellKey } from '../../placement/keys.js';
import { listedColumns, unlistedRank } from '../../tables.js';
import {
	byTail,
	candidatesOf,
	collectSlots,
	cycleThrough,
	type Edge,
	edgeParentOf,
	homeOf,
	NO_SLOT,
	ownerOfNode,
	positionsOfItem,
	registryOwners,
	slotOwner,
	type SlotRef,
	type Slots,
	slotsBefore
} from '../../placement/resolve.js';
import {
	type BlockSlot,
	cmpStamp as cmpSlotStamp,
	isBlockSlot,
	isDataSlot,
	isRecord,
	sameUnit,
	type SeqItem,
	type Stamp as SlotStamp,
	type Unit,
	unitOf
} from '../../placement/slots.js';
import { Y } from '../../engine.js';
import { readData } from '../../data.js';
import {
	baseIdOf,
	incarnationId,
	incarnationNode,
	incarnationsOf,
	isIncarnationId,
	LIVE_WRITERS
} from '../../incarnations.js';
import { callEach } from '../../protocols/observable.js';

export type TextEdit = { item: RowItem; n: number };
export type TextEdits = { edits: TextEdit[]; scan: boolean; opaque: boolean };

/** One fold's effects: invalidated blocks, rescanned texts, rebuilt facets. */
export type FoldCtx = {
	invalidated: Set<BlockId>;
	/** Per home block: its text's edits, whether it rescans, whether every reader re-reads. */
	texts: Map<BlockId, { edits: TextEdit[]; scan: boolean; opaque: boolean; seen: Set<TextEdits> }>;
	/** The blocks whose entry or nonce changed: their delimiters are re-decided. */
	named: Set<BlockId>;
	table: boolean;
	/** The winning parents, before and after, of the blocks the fold touched. */
	parents: Set<BlockId>;
};

/** A slot in a children index: its display parent, rank and the island it displays out of. */
export type Slot = { parent: BlockId | null; rank: string; reset?: BlockId };
/** Each row's segments at its last placement: segment 0's block, then each cut's key and block. */
export type Placed = { head: BlockId | null; keys: string[]; blocks: (BlockId | null)[] };

/** The tree the change report last published. */
export type Published = {
	nodes: Map<
		BlockId,
		{
			parent: BlockId | null;
			index: number;
			type: string;
			data: unknown;
			runs: readonly ContentRun[];
		}
	>;
	order: Map<BlockId | null, readonly BlockId[]>;
	/** The children index version it was taken at. */
	kids: number;
};

/** A transaction as the fold reads it. */
export type Tx = {
	changed?: EngineTransaction['changed'];
	/** What the transaction did to items, in order: per item `kind, client, clock, len` (fork patch YP33). */
	log?: number[];
};

/** The index's self-checks (`indexChecks`), run after each fold and each report. */
export type SelfChecks = { check: () => void; checkPublished: (pub: Published) => void };

/**
 * What the self-checks read of one index: the facts it maintains
 * incrementally (compared with their rebuild from the replicated state) and
 * the reads they compare through.
 */
export type IndexFacts = {
	doc: EngineDoc;
	registry: EngineNode;
	blocks: ReadonlyMap<BlockId, BlockRec>;
	displaysMap: ReadonlyMap<BlockId, ReadonlySet<BlockId>>;
	rows: ReadonlyMap<BlockId, LiveRow>;
	streamIx: ReadonlyMap<BlockId, unknown>;
	delim: ReadonlyMap<BlockId, string>;
	placementsMap: ReadonlyMap<BlockId, ResolvedPlacement>;
	slotsByBlock: ReadonlyMap<BlockId, SlotRef[]>;
	edges: ReadonlyMap<BlockId, Edge | null>;
	rejected: ReadonlySet<BlockId>;
	kids0: Map<BlockId | null, ChildSlot[]>;
	kidsMap: Map<BlockId | null, ChildSlot[]>;
	slots: ReadonlyMap<BlockId, Slot>;
	dissolved: ReadonlySet<BlockId>;
	following: ReadonlySet<BlockId>;
	cache: ReadonlyMap<BlockId, Cached>;
	dirty: ReadonlySet<BlockId>;
	ownShim: DisplayOwnership;
	own0: DisplayOwnership;
	ownerOf: (b: BlockId) => Owner;
	streamOf: (b: BlockId) => Stream | undefined;
	sameClaims: (x: readonly Claim[], y: readonly Claim[]) => boolean;
	dissolve: (kids: Map<BlockId | null, ChildSlot[]>) => Set<BlockId>;
	noteFollowing: (id: BlockId) => void;
	ensurePlacements: () => void;
	computeFresh: (b: BlockId) => { fresh: readonly ContentRun[] };
	unfolded: () => boolean;
	reachable: (prev?: Published['nodes']) => Published;
};

/** One index per engine doc, shared by every binding (the doc's lifetime). */
const indexes = new WeakMap<EngineDoc, RunView>();
/** The doc's index — built on first use, torn down when the doc is destroyed. */
export const indexOf = (doc: EngineDoc): RunView => getOr(indexes, doc, () => buildIndex(doc));

const NOOP = () => {};
// Kind bitmask: layout=1, item=2, table=4, row=8, cell=16
const K_LAYOUT = 1;
const K_ITEM = 2;
const K_TABLE = 4;
const K_ROW = 8;
const K_CELL = 16;
const K_TABLEISH = K_TABLE | K_ROW | K_CELL;

const buildIndex = (doc: EngineDoc): RunView => {
	let kids0 = new Map<BlockId | null, ChildSlot[]>();
	let slots0 = new Map<BlockId, Slot>();
	const registry = doc.get(REGISTRY_KEY);
	const dataRoot = doc.get(DOC_DATA_ROOT);

	const blocks = new Map<BlockId, BlockRec>();
	const shells = new Set<BlockId>();
	const cellFilled = new Set<BlockId>();
	const textConsumers = new Map<BlockId, Set<BlockId>>();
	const listConsumers = new Map<BlockId, Set<BlockId>>();

	const displaysMap = new Map<BlockId, Set<BlockId>>();
	const ownerSeeds = new Set<BlockId>();
	const ownerChanged = new Set<BlockId>();

	const rows = new Map<BlockId, LiveRow>();
	const delim = new Map<BlockId, string>();
	const streamIx = new Map<BlockId, { home: BlockId; cut: string | null }>();
	const placed = new Map<BlockId, Placed>();
	const reclaim = new Set<BlockId>();

	let roles: DisplayRoles | null = null;
	let retyped = false;

	let dissolved = new Set<BlockId>();
	const placementsMap = new Map<BlockId, ResolvedPlacement>();
	let seqEpoch = 0;
	const slotsByBlock = new Map<BlockId, SlotRef[]>();
	const rawOrder = new Map<BlockId | null, ChildSlot[]>();
	const edges = new Map<BlockId, Edge | null>();
	const fallen = new Set<BlockId>();
	const rejected = new Set<BlockId>();
	let kidsMap = kids0;
	let slots = slots0;
	const following = new Set<BlockId>();
	let kidsVersion = 0;
	const dirtyLists = new Set<BlockId | null>();
	const leftLists = new Set<BlockId>();
	let allListsDirty = true;
	let placementFull = true;
	const placementSeeds = new Set<BlockId>();
	const stateSeeds = new Set<BlockId>();
	const kindBits = new Map<BlockId, number>();
	let itemKinds = new Set<string>();
	let rowKinds = new Map<string, string>();
	let cellKinds = new Set<string>();
	let lineKinds = new Set<string>();
	let specialBlocks = 0;
	let layoutMode = false;

	const incarnations = new Map<BlockId, string[]>();
	const cache = new Map<BlockId, Cached>();
	const dirty = new Set<BlockId>();
	let version = 0;
	const frames = new Set<Folded>();
	const candidates = new Set<BlockId>();
	let reporting = false;

	// ── claim graph ──────────────────────────────────────────────
	const owners = new Map<BlockId, Owner>();
	const topOf = new Map<BlockId, { claimer: BlockId; stamp: Stamp }>();
	const topInv = new Map<BlockId, Set<BlockId>>();
	const claimersOf = new Map<BlockId, Set<BlockId>>();
	const claimTargets = new Map<BlockId, Set<BlockId>>();
	const effects = new Map<BlockId, Set<BlockId>>();

	const topClaim = (m: BlockId): { claimer: BlockId; stamp: Stamp } | undefined => {
		let best: { claimer: BlockId; stamp: Stamp } | undefined;
		for (const holder of claimersOf.get(m) ?? []) {
			const rec = blocks.get(holder);
			if (!rec || rec.deleted) continue;
			for (const c of rec.claims)
				if (c.m === m && (!best || cmpStamp(c.stamp, best.stamp) > 0))
					best = { claimer: holder, stamp: c.stamp };
		}
		return best;
	};
	const setTop = (m: BlockId, t: { claimer: BlockId; stamp: Stamp } | undefined): boolean => {
		const old = topOf.get(m);
		if (old?.claimer === t?.claimer && (!old || cmpStamp(old.stamp, t!.stamp) === 0)) return false;
		if (old) dropFrom(topInv, old.claimer, m);
		if (!t) topOf.delete(m);
		else {
			topOf.set(m, t);
			addTo(topInv, t.claimer, m);
		}
		return true;
	};
	const walkOwner = (b: BlockId): void => {
		const path: BlockId[] = [];
		let cur = b;
		let result: Owner;
		for (;;) {
			const known = owners.get(cur);
			if (known !== undefined) {
				result = known;
				break;
			}
			const rec = blocks.get(cur);
			if (!rec || rec.deleted) {
				result = DEAD;
				break;
			}
			const at = path.indexOf(cur);
			if (at >= 0) {
				let best = topOf.get(path[at])!;
				for (let i = at + 1; i < path.length; i++) {
					const t = topOf.get(path[i])!;
					if (cmpStamp(t.stamp, best.stamp) > 0) best = t;
				}
				result = best.claimer;
				break;
			}
			const t = topOf.get(cur);
			if (!t) {
				result = cur;
				break;
			}
			path.push(cur);
			cur = t.claimer;
		}
		if (blocks.has(cur)) owners.set(cur, result);
		for (const x of path) owners.set(x, result);
	};
	const ensureOwners = (): void => {
		if (!ownerSeeds.size) return;
		const affected = new Set<BlockId>();
		const stack: BlockId[] = [];
		const seeds = [...ownerSeeds];
		for (const x of ownerSeeds) {
			stack.push(x);
			for (const m of claimTargets.get(x) ?? []) if (setTop(m, topClaim(m))) stack.push(m);
			for (const c of blocks.get(x)?.claims ?? []) if (setTop(c.m, topClaim(c.m))) stack.push(c.m);
		}
		ownerSeeds.clear();
		claimTargets.clear();
		for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
			if (affected.has(x)) continue;
			affected.add(x);
			for (const m of topInv.get(x) ?? []) stack.push(m);
		}
		const before = new Map<BlockId, Owner | undefined>();
		for (const x of affected) {
			before.set(x, owners.get(x));
			owners.delete(x);
		}
		for (const x of affected) if (blocks.has(x)) walkOwner(x);
		for (const [x, was] of before) {
			const now = owners.get(x);
			if (now === was) continue;
			if (typeof was === 'string') dropFrom(displaysMap, was, x);
			if (typeof now === 'string') addTo(displaysMap, now, x);
			ownerChanged.add(x);
		}
		for (const x of seeds) {
			if (!blocks.has(x)) continue;
			ownerChanged.add(x);
			const o = owners.get(x);
			if (typeof o === 'string' && o !== x) ownerChanged.add(o);
		}
	};
	const ownerOf = (b: BlockId): Owner => (ensureOwners(), owners.get(b) ?? DEAD);
	const top = (m: BlockId): BlockId | undefined => (ensureOwners(), topOf.get(m)?.claimer);
	const displays = (owner: BlockId): readonly BlockId[] => (
		ensureOwners(),
		[...(displaysMap.get(owner) ?? [])]
	);

	const noteClaims = (id: BlockId, before: readonly Claim[], after: readonly Claim[]): void => {
		const fx = getOr(effects, id, () => new Set());
		for (const c of after) fx.add(c.m);
		const was = new Set(before.map((c) => c.m));
		const now = new Set(after.map((c) => c.m));
		for (const m of was)
			if (!now.has(m)) {
				dropFrom(claimersOf, m, id);
				addTo(claimTargets, id, m);
			}
		for (const m of now) if (!was.has(m)) addTo(claimersOf, m, id);
		ownerSeeds.add(id);
	};
	const addConsumers = (id: BlockId, out: Set<BlockId>): void => {
		out.add(id);
		for (const c of listConsumers.get(id) ?? []) out.add(c);
	};
	const invalidateBlock = (id: BlockId, ctx: FoldCtx, claimsBefore: Claim[] = []): void => {
		addConsumers(id, ctx.invalidated);
		for (const m of effects.get(id) ?? []) addConsumers(m, ctx.invalidated);
		for (const c of claimsBefore) addConsumers(c.m, ctx.invalidated);
	};

	// ── stream table ─────────────────────────────────────────────
	const boundsBy = new Map<BlockId, Map<string, { home: BlockId; n: unknown }>>();
	const streamOf = (b: BlockId): Stream | undefined => {
		const at = streamIx.get(b);
		const row = at && rows.get(at.home);
		const k = row ? segmentOfCut(row, at.cut) : -1;
		return k < 0 ? undefined : streamOfSegment(row!, k, b);
	};
	const streamsIn = (home: BlockId): Stream[] => {
		const row = rows.get(home);
		const out: Stream[] = [];
		for (let k = 0; row && k <= row.cuts.length; k++) {
			const b = headOf(row, k);
			if (b !== null) out.push(streamOfSegment(row, k, b));
		}
		return out;
	};
	const streamAt = (home: BlockId, i: number): Stream | undefined => {
		const row = rows.get(home);
		if (!row) return undefined;
		const k = segmentAt(row, i);
		const b = headOf(row, k);
		const st = b === null ? undefined : streamOfSegment(row, k, b);
		return st && st.start <= i && i <= st.end ? st : undefined;
	};
	const setRow = (home: BlockId, row: LiveRow | undefined, named: Set<BlockId>): void => {
		const old = rows.get(home);
		if (!row) rows.delete(home);
		else rows.set(home, row);
		if (old?.key === row?.key) return;
		for (const b of old?.bounds ?? []) {
			if (b.m !== undefined || row?.keyIndex.has(b.key)) continue;
			const by = boundsBy.get(b.s);
			if (by?.get(b.key)?.home === home) by.delete(b.key);
			if (by?.size === 0) boundsBy.delete(b.s);
			named.add(b.s);
		}
		for (const b of row?.bounds ?? []) {
			if (b.m !== undefined || old?.keyIndex.has(b.key)) continue;
			getOr(boundsBy, b.s, () => new Map()).set(b.key, { home, n: b.n });
			named.add(b.s);
		}
	};
	const scanRow = (home: BlockId): LiveRow | undefined => {
		const text = blocks.get(home)?.content;
		return text ? rowOf(scanText(home, text)) : undefined;
	};
	const removed = removedKeys(registry);
	const nobody = (s: BlockId): boolean => !blocks.has(s);
	const refreshDelims = (named: Iterable<BlockId>, homes: Set<BlockId>): void => {
		for (const s of named) {
			const rec = blocks.get(s);
			const gone = !rec && removed(s);
			let best: string | undefined;
			if (rec || gone)
				for (const [key, b] of boundsBy.get(s) ?? [])
					if ((gone || b.n === rec!.n) && (!best || byId(key, best) < 0)) best = key;
			const old = delim.get(s);
			if (old === best) {
				if (best !== undefined) homes.add(boundsBy.get(s)!.get(best)!.home);
				continue;
			}
			if (best === undefined) delim.delete(s);
			else delim.set(s, best);
			const was = old === undefined ? undefined : boundsBy.get(s)?.get(old)?.home;
			if (was !== undefined) homes.add(was);
			if (best !== undefined) homes.add(boundsBy.get(s)!.get(best)!.home);
			if (rows.has(s) || placed.has(s)) homes.add(s);
		}
	};
	const placeHome = (home: BlockId, invalidated: Set<BlockId>): void => {
		const row = rows.get(home);
		const before = placed.get(home) ?? { head: null, keys: [], blocks: [] };
		const now: Placed = { head: null, keys: [], blocks: [] };
		if (row) {
			placeRow(row, delim, nobody);
			now.head = row.head;
			row.cuts.forEach((j, k) => {
				now.keys.push(row.bounds[j].key);
				now.blocks.push(row.heads[k]);
			});
			placed.set(home, now);
		} else placed.delete(home);
		for (const x of [before, now]) {
			if (x.head !== null) reclaim.add(x.head);
			for (const b of x.blocks) if (b !== null) reclaim.add(b);
		}
		const [a, b] = [before.keys, now.keys];
		const same = (i: number, j: number) => a[i] === b[j] && before.blocks[i] === now.blocks[j];
		let p = 0;
		while (p < a.length && p < b.length && same(p, p)) p++;
		let q = 0;
		while (q < a.length - p && q < b.length - p && same(a.length - 1 - q, b.length - 1 - q)) q++;
		const from = before.head === now.head ? p : 0;
		const blockOf = (x: Placed, k: number) => (k === 0 ? x.head : x.blocks[k - 1]);
		for (let k = from; k <= a.length - q; k++) {
			const blk = blockOf(before, k);
			if (blk !== null) {
				if (streamIx.get(blk)?.home === home) streamIx.delete(blk);
				addConsumers(blk, invalidated);
			}
		}
		for (let k = from; k <= b.length - q; k++) {
			const blk = blockOf(now, k);
			if (blk !== null) {
				streamIx.set(blk, { home, cut: k === 0 ? null : b[k - 1] });
				addConsumers(blk, invalidated);
			}
		}
	};

	// ── claims ───────────────────────────────────────────────────
	const sameClaims = (x: readonly Claim[], y: readonly Claim[]): boolean =>
		x.length === y.length &&
		x.every((c, i) => c.m === y[i].m && cmpStamp(c.stamp, y[i].stamp) === 0);
	const claimsOf = (b: BlockId): Claim[] => {
		const at = streamIx.get(b);
		const row = at && rows.get(at.home);
		const k = row ? segmentOfCut(row, at.cut) : -1;
		const items = k < 0 ? [] : segmentClaims(row!, k);
		const implicit = blocks.get(b)?.implicit ?? [];
		return implicit.length ? [...implicit, ...items] : items;
	};
	const applyReclaims = (ctx: FoldCtx | null): void => {
		for (const b of reclaim) {
			const rec = blocks.get(b);
			if (!rec) continue;
			const before = rec.claims;
			const after = claimsOf(b);
			if (sameClaims(before, after)) continue;
			rec.claims = after;
			noteClaims(b, before, after);
			if (ctx) invalidateBlock(b, ctx, before);
		}
		reclaim.clear();
	};

	// ── layout and table rules ───────────────────────────────────
	const kindOf = (b: BlockId): KindRole | undefined => {
		const type = blocks.get(b)?.type;
		return roles && type !== undefined ? roles.of(type) : undefined;
	};
	const lineKind = (b: BlockId): string | undefined => kindOf(b)?.line;
	const itemKind = (b: BlockId): string | undefined => kindOf(b)?.layout;
	const rowKind = (b: BlockId): string | undefined => kindOf(b)?.table;
	const rowOfTable = (table: string): [string, string] | undefined => {
		const row = roles?.of(table).table;
		return row === undefined ? undefined : [row, roles!.of(row).child];
	};
	const cellKind = (b: BlockId): string | undefined => rowKinds.get(blocks.get(b)?.type ?? '');
	const columnsMemo = new WeakMap<object, Map<string, number> | null>();
	const columnsOf = (table: BlockId): Map<string, number> | null => {
		if (rowKind(table) === undefined) return null;
		const data = blocks.get(table)?.data;
		if (!data || typeof data !== 'object') return null;
		let index = columnsMemo.get(data);
		if (index === undefined) {
			const ids = listedColumns(data);
			columnsMemo.set(data, (index = ids && new Map(ids.map((id, i) => [id, i]))));
		}
		return index;
	};
	const columnOf = (cell: BlockId): string | undefined => {
		const c = (blocks.get(cell)?.data as { column?: unknown } | null | undefined)?.column;
		return typeof c === 'string' ? c : undefined;
	};
	const bit = (id: BlockId) => kindBits.get(id) ?? 0;
	const tableFacts = (b: BlockId, data: unknown): string => {
		if (!data || typeof data !== 'object') return '';
		const bits = bit(b),
			col = (data as { column?: unknown }).column;
		return bits & K_TABLE
			? JSON.stringify(listedColumns(data))
			: bits & K_CELL && typeof col === 'string'
				? col
				: '';
	};
	const cellRank = (row: BlockId, id: BlockId, rank: string): string | undefined => {
		const cell = cellKind(row);
		if (cell === undefined || blocks.get(id)?.type !== cell) return undefined;
		const table = placementsMap.get(row)?.parent;
		const index = typeof table === 'string' ? columnsOf(table) : null;
		if (!index) return undefined;
		const column = columnOf(id);
		const at = column === undefined ? undefined : index.get(column);
		if (at === undefined && column !== undefined && shells.has(id))
			return unlistedCellKey(unlistedRank(column));
		return at === undefined ? LAST_CELL + rank : cellKey(at);
	};

	const toIds = (xs: readonly { id: BlockId }[]) => xs.map((x) => x.id);
	type Shown = { id: BlockId; kids: BlockId[] };
	type TableCtx =
		| { table: BlockId }
		| { columns: Map<string, number> | null; seen: Set<string>; filled: Set<string> }
		| null;
	const dissolveVisit = (
		kids: Map<BlockId | null, ChildSlot[]>,
		out: Set<BlockId>,
		ids: readonly BlockId[],
		layout: boolean,
		ctx: TableCtx = null
	): Shown[] => {
		const shown: Shown[] = [];
		for (const id of ids) {
			const bits = bit(id),
				childIds = toIds(kids.get(id) ?? []);
			if (bits & K_TABLEISH) {
				const table = ctx && 'table' in ctx ? ctx.table : null;
				let nextCtx: TableCtx = null;
				if (bits & K_TABLE) nextCtx = { table: id };
				else if (bits & K_ROW && table !== null) {
					const columns = columnsOf(table),
						filled = new Set<string>();
					if (columns)
						for (const cid of childIds) {
							const c = columnOf(cid);
							if (c !== undefined && holdsUnit(cid)) filled.add(c);
						}
					nextCtx = { columns, seen: new Set(), filled };
				}
				const sub = dissolveVisit(kids, out, childIds, false, nextCtx);
				let shows = false;
				if (bits & K_TABLE) shows = sub.some((x) => !!(bit(x.id) & K_ROW));
				else if (bits & K_ROW) shows = table !== null && sub.some((x) => !!(bit(x.id) & K_CELL));
				else if (ctx && 'columns' in ctx) {
					const col = ctx.columns ? columnOf(id) : undefined;
					if (col === undefined) shows = true;
					else if (
						(ctx.columns!.has(col) || shells.has(id)) &&
						!ctx.seen.has(col) &&
						(!ctx.filled.has(col) || holdsUnit(id))
					)
						((shows = true), ctx.seen.add(col));
				}
				if (shows) shown.push({ id, kids: toIds(sub) });
				else {
					out.add(id);
					for (const x of sub) if (!(bit(x.id) & K_TABLEISH)) shown.push(x);
				}
				continue;
			}
			const own = (bits & K_LAYOUT) !== 0;
			const sub = dissolveVisit(kids, out, childIds, own);
			if (own) {
				if (sub.length > 1) shown.push({ id, kids: [] });
				else {
					out.add(id);
					for (const k of sub) {
						out.add(k.id);
						for (const kid of k.kids) shown.push({ id: kid, kids: [] });
					}
				}
			} else if (bits & K_ITEM && (!layout || !sub.length)) {
				out.add(id);
				shown.push(...sub);
			} else shown.push({ id, kids: toIds(sub) });
		}
		return shown;
	};
	const dissolve = (kids: Map<BlockId | null, ChildSlot[]>): Set<BlockId> => {
		const out = new Set<BlockId>();
		return (dissolveVisit(kids, out, toIds(kids.get(null) ?? []), false), out);
	};
	const redissolve = (
		changed: Map<BlockId, [BlockId | null | undefined, BlockId | null | undefined]>,
		kinds: Iterable<BlockId>
	): Set<BlockId> => {
		const flips = new Set<BlockId>(),
			roots = new Set<BlockId>(),
			climb = (b: BlockId | null | undefined): void => {
				let top: BlockId | undefined;
				for (let x = b; typeof x === 'string' && bit(x); x = slots0.get(x)?.parent) top = x;
				if (top !== undefined) roots.add(top);
			};
		for (const [id, [from, to]] of changed) (climb(id), climb(from), climb(to));
		for (const id of kinds) {
			climb(id);
			climb(slots0.get(id)?.parent);
			for (const k of kids0.get(id) ?? []) climb(k.id);
			if (!bit(id) && dissolved.delete(id)) flips.add(id);
		}
		for (const root of roots) {
			const s = slots0.get(root);
			if (!s) continue;
			const nodes: BlockId[] = [];
			const stack = [root];
			for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
				nodes.push(x);
				for (const k of kids0.get(x) ?? []) stack.push(k.id);
			}
			const out = new Set<BlockId>();
			dissolveVisit(kids0, out, [root], s.parent !== null && itemKind(s.parent) !== undefined);
			for (const x of nodes)
				if (out.has(x) !== dissolved.has(x))
					(out.has(x) ? dissolved.add(x) : dissolved.delete(x), flips.add(x));
		}
		for (const id of changed.keys()) if (!slots0.has(id) && dissolved.delete(id)) flips.add(id);
		return flips;
	};

	// ── placements and children index ────────────────────────────
	const kept = engineOps(Y).isKeptReplaced;
	let orderCache: DocOrder | null = null;
	const ownShim: DisplayOwnership = {
		ownerOf,
		hidden: (b) => ownerOf(b) !== b || dissolved.has(b),
		childless: (b) => !!kindOf(b)?.childless,
		island: (b) => !!kindOf(b)?.island,
		container: (b) => !!kindOf(b)?.container,
		lined: (b) => lineKind(b) !== undefined,
		passes: (b) => dissolved.has(b),
		sheds: (owner, child) => {
			const only = itemKind(owner) ?? rowKind(owner) ?? cellKind(owner);
			return only !== undefined && blocks.get(child)?.type !== only;
		},
		slotRank: cellRank,
		top,
		claimIndex: (holder, m) => blocks.get(holder)?.claims.findIndex((c) => c.m === m) ?? -1,
		streamOf,
		streamsIn,
		streamAt,
		display: (b) => displayOf(b, blocks, ownShim)
	};
	const own0: DisplayOwnership = {
		...ownShim,
		hidden: (b) => ownerOf(b) !== b,
		passes: () => false
	};
	const noteKind = (id: BlockId): void => {
		const old = bit(id),
			type = blocks.get(id)?.type;
		let bits = 0;
		if (type !== undefined) {
			const item = itemKind(id),
				r = rowOfTable(type);
			if (item !== undefined) {
				bits |= K_LAYOUT;
				if (!itemKinds.has(item)) placementFull = true;
			}
			if (itemKinds.has(type)) bits |= K_ITEM;
			if (r !== undefined) {
				bits |= K_TABLE;
				if (rowKinds.get(r[0]) !== r[1]) placementFull = true;
			}
			if (rowKinds.has(type)) bits |= K_ROW;
			if (cellKinds.has(type)) bits |= K_CELL;
			if (lineKind(id) !== undefined && !lineKinds.has(lineKind(id)!)) placementFull = true;
		}
		specialBlocks += (bits ? 1 : 0) - (old ? 1 : 0);
		bits ? kindBits.set(id, bits) : kindBits.delete(id);
		if (!(bits & K_CELL)) cellFilled.delete(id);
		if (layoutMode !== specialBlocks > 0) placementFull = true;
	};
	const slotIn = (own: DisplayOwnership, id: BlockId): Slot | undefined => {
		const pl = placementsMap.get(id);
		if (!pl || !blocks.has(id) || own.hidden(id)) return undefined;
		const { parent, rank, reset } = displaySlotOf(own, placementsMap, pl, id);
		return parent === DEAD
			? undefined
			: reset === null
				? { parent, rank }
				: { parent, rank, reset };
	};
	const seek = (list: readonly ChildSlot[], x: { id: BlockId; rank: string }): number => {
		let lo = 0;
		let hi = list.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (bySlot(list[mid], x) < 0) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	};
	const buildKids = (
		own: DisplayOwnership
	): [Map<BlockId | null, ChildSlot[]>, Map<BlockId, Slot>] => {
		const kids = new Map<BlockId | null, ChildSlot[]>();
		const at = new Map<BlockId, Slot>();
		for (const id of placementsMap.keys()) {
			const s = slotIn(own, id);
			if (!s) continue;
			at.set(id, s);
			const slot: ChildSlot =
				s.reset === undefined ? { id, rank: s.rank } : { id, rank: s.rank, reset: s.reset };
			getOr(kids, s.parent, () => []).push(slot);
		}
		for (const list of kids.values()) list.sort(bySlot);
		return [kids, at];
	};
	const patch = (
		kids: Map<BlockId | null, ChildSlot[]>,
		slotMap: Map<BlockId, Slot>,
		own: DisplayOwnership,
		affected: Iterable<BlockId>
	): Map<BlockId, [BlockId | null | undefined, BlockId | null | undefined]> => {
		const changed = new Map<BlockId, [BlockId | null | undefined, BlockId | null | undefined]>();
		const copies = new Map<BlockId | null, ChildSlot[]>();
		const rem = new Map<BlockId | null, [BlockId, string][]>();
		const ins = new Map<BlockId | null, ChildSlot[]>();
		const list = (p: BlockId | null): ChildSlot[] =>
			getOr(copies, p, () => [...(kids.get(p) ?? [])]);
		for (const id of affected) {
			const old = slotMap.get(id);
			const next = slotIn(own, id);
			if (
				old?.parent === next?.parent &&
				old?.rank === next?.rank &&
				old?.reset === next?.reset &&
				!old === !next
			)
				continue;
			if (old) getOr(rem, old.parent, () => []).push([id, old.rank]);
			if (next) {
				const slot: ChildSlot =
					next.reset === undefined
						? { id, rank: next.rank }
						: { id, rank: next.rank, reset: next.reset };
				getOr(ins, next.parent, () => []).push(slot);
				slotMap.set(id, next);
			} else {
				slotMap.delete(id);
				if (kids === kidsMap) leftLists.add(id);
			}
			changed.set(id, [old?.parent, next?.parent]);
		}
		for (const [p, drops] of rem) {
			const l = list(p);
			if (drops.length <= 8) {
				for (const [id, rank] of drops) {
					const at = seek(l, { id, rank });
					if (l[at]?.id === id) l.splice(at, 1);
				}
			} else {
				const s = new Set(drops.map(([id]) => id));
				let w = 0;
				for (let i = 0; i < l.length; i++) if (!s.has(l[i]!.id)) l[w++] = l[i]!;
				l.length = w;
			}
		}
		for (const [p, added] of ins) {
			const l = list(p);
			if (added.length <= 8) for (const slot of added) l.splice(seek(l, slot), 0, slot);
			else (l.push(...added), l.sort(bySlot));
		}
		for (const [p, l] of copies) {
			if (!l.length) kids.delete(p);
			else kids.set(p, l);
			if (kids === kidsMap) dirtyLists.add(p);
		}
		return changed;
	};
	const reach = (seeds: Iterable<BlockId>): Set<BlockId> => {
		const out = new Set<BlockId>();
		const stack = [...seeds];
		for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
			if (out.has(x)) continue;
			out.add(x);
			for (const c of rawOrder.get(x) ?? []) stack.push(c.id);
			for (const d of displaysMap.get(x) ?? [])
				if (d !== x) for (const c of rawOrder.get(d) ?? []) stack.push(c.id);
		}
		return out;
	};
	const noteFollowing = (id: BlockId): void => {
		const slot = slots.get(id);
		const follows =
			slot !== undefined &&
			(slot.reset !== undefined ||
				(slot.parent !== null && lineKind(slot.parent) !== undefined) ||
				lineKinds.has(blocks.get(id)?.type ?? ''));
		if (follows) following.add(id);
		else following.delete(id);
	};

	// ── edges, keys and acceptance ───────────────────────────────
	let slotsRead = false;
	let collected: Slots | null = null;
	let collectedAt = -1;
	const readSlots = (): void => {
		slotsRead = true;
		slotsByBlock.clear();
		collected = collectSlots(doc, registryOwners(registry, kept));
		collectedAt = seqEpoch;
		for (const [b, refs] of collected.slots) slotsByBlock.set(b, refs);
	};
	const putSlot = (b: BlockId, u: Unit, ref: SlotRef | null): void => {
		const list = (slotsByBlock.get(b) ?? []).filter((x) => !sameUnit(x, u));
		if (ref) list.push(ref);
		if (list.length) slotsByBlock.set(b, list);
		else slotsByBlock.delete(b);
	};
	const homeFor = (id: BlockId) => (
		!slotsRead && readSlots(),
		homeOf(registry, kept, slotsByBlock, id)
	);
	const reslot = (node: EngineNode): void => {
		if (!slotsRead) return;
		const owner = ownerOfNode(registry, kept, node);
		for (let it = firstItem<SeqItem>(node); it !== null; it = it.right)
			for (const { value, unit, via } of positionsOfItem(doc, it)) {
				if (via !== null) continue;
				const b = (value as BlockSlot).b;
				putSlot(b, unit, owner === undefined ? null : { parent: owner, ...unit });
				for (const id of new Set([b, slotOwner(registry, kept, b, unit.c)])) {
					const rec = blocks.get(id);
					if (rec) rec.home = homeOf(registry, kept, slotsByBlock, id);
					placementSeeds.add(id);
				}
			}
	};
	let known: Map<SlotRef, SeqItem> | null = null;
	const candidatesFor = (id: BlockId): Edge[] => {
		const home = blocks.get(id)?.home ?? homeFor(id);
		return home ? candidatesOf(doc, registry, kept, home, known?.get(home)) : [];
	};
	const edgeParent = (id: BlockId): BlockId | null | undefined => {
		const home = blocks.get(id)?.home ?? homeFor(id);
		return home ? edgeParentOf(doc, registry, kept, home) : undefined;
	};
	const rawList = (parent: BlockId | null): ChildSlot[] => getOr(rawOrder, parent, () => []);
	let placedEpoch = 0;
	let keyed = true;
	const setPlacement = (id: BlockId, pl: ResolvedPlacement | undefined): void => {
		debug.placements++;
		placedEpoch++;
		const old = placementsMap.get(id);
		if (keyed && old) {
			const l = rawList(old.parent);
			const at = seek(l, { id, rank: old.rank });
			if (l[at]?.id === id) l.splice(at, 1);
			if (!l.length) rawOrder.delete(old.parent);
		}
		if (!pl) placementsMap.delete(id);
		else {
			placementsMap.set(id, pl);
			if (keyed) {
				const l = rawList(pl.parent);
				const slot = { id, rank: pl.rank };
				l.splice(seek(l, slot), 0, slot);
			}
		}
	};
	const leftKey = (id: BlockId, edge: Edge, place: (b: BlockId) => void): string | undefined => {
		const home = blocks.get(id)?.home ?? homeFor(id)!;
		for (const e of slotsBefore(doc, edge, home)) {
			const b = slotOwner(registry, kept, (e.value as { b: BlockId }).b, e.unit.c);
			if (b === id) continue;
			const h = blocks.get(b)?.home ?? homeFor(b);
			if (!h || !sameUnit(h, e.unit)) continue;
			place(b);
			const pl = placementsMap.get(b);
			if (pl && pl.parent === edge.parent && !rejected.has(b) && edges.get(b)?.via === e.via)
				return pl.rank;
		}
		return undefined;
	};
	const keyFor = (id: BlockId, edge: Edge, place: (b: BlockId) => void): string => {
		for (;;) {
			const before = placedEpoch;
			const lrank = leftKey(id, edge, place);
			if (placedEpoch !== before) continue;
			const list = rawOrder.get(edge.parent as BlockId | null) ?? [];
			const i = lrank === undefined ? 0 : seek(list, { id: '', rank: lrank }) + 1;
			return keyBetween(lrank, list[i]?.rank);
		}
	};
	const tailKey = (id: BlockId, stamp: SlotStamp): string => {
		const tail = [...rejected]
			.filter((x) => x !== id)
			.map((x) => ({ id: x, stamp: edges.get(x)?.stamp ?? NO_SLOT }))
			.sort(byTail);
		const list = rawOrder.get(null) ?? [];
		const me = { id, stamp };
		let at = 0;
		while (at < tail.length && byTail(tail[at]!, me) < 0) at++;
		const prev =
			at > 0
				? placementsMap.get(tail[at - 1]!.id)?.rank
				: list[list.length - tail.length - 1]?.rank;
		return keyBetween(prev, at < tail.length ? placementsMap.get(tail[at]!.id)?.rank : undefined);
	};
	const reject = (id: BlockId, edge: Edge | null): void => {
		edges.set(id, edge);
		if (placementsMap.has(id)) setPlacement(id, undefined);
		fallen.delete(id);
		rejected.add(id);
		setPlacement(id, { parent: null, rank: keyed ? tailKey(id, edge?.stamp ?? NO_SLOT) : '' });
	};
	const sameEdge = (a: Edge, b: Edge): boolean =>
		a.parent === b.parent && a.via === b.via && cmpSlotStamp(a.stamp, b.stamp) === 0;
	const admits = (id: BlockId, edge: Edge): { ok: boolean; drop: BlockId | null } => {
		const parent = edge.parent;
		if (parent === undefined || (parent !== null && !blocks.has(parent)))
			return { ok: false, drop: null };
		const cycle = cycleThrough(placementsMap, ownerOf, id, parent);
		if (!cycle) return { ok: true, drop: null };
		let min = id;
		let minStamp = edge.stamp;
		for (const m of cycle) {
			const e = m === id ? edge : edges.get(m);
			if (m !== id && e && cmpSlotStamp(e.stamp, minStamp) < 0) [min, minStamp] = [m, e.stamp];
		}
		return min === id ? { ok: false, drop: null } : { ok: true, drop: min };
	};
	const settle = (id: BlockId, place: (b: BlockId) => void, from = 0): BlockId[] => {
		const changed = [id];
		const cands = candidatesFor(id);
		for (let n = from; n < cands.length; n++) {
			const edge = cands[n]!;
			const rank = keyed ? keyFor(id, edge, place) : '';
			const { ok, drop } = admits(id, edge);
			if (!ok) continue;
			edges.set(id, edge);
			rejected.delete(id);
			if (n > 0) fallen.add(id);
			else fallen.delete(id);
			if (placementsMap.has(id)) setPlacement(id, undefined);
			setPlacement(id, { parent: edge.parent as BlockId | null, rank });
			if (drop !== null) {
				const now = edges.get(drop);
				const at = now ? candidatesFor(drop).findIndex((c) => sameEdge(c, now)) : -1;
				changed.push(...settle(drop, NOOP, at + 1));
			}
			return changed;
		}
		reject(id, cands[0] ?? null);
		return changed;
	};
	const retryFallen = (moved: Set<BlockId>): void => {
		for (let round = 0; round < fallen.size + rejected.size + 2; round++) {
			let changed = false;
			const below = [...rejected, ...fallen]
				.map((x) => ({ id: x, stamp: candidatesFor(x)[0]?.stamp ?? NO_SLOT }))
				.sort((a, b) => -byTail(a, b));
			for (const { id } of below) {
				const cands = candidatesFor(id);
				const now = edges.get(id);
				const at =
					rejected.has(id) || !now ? cands.length : cands.findIndex((c) => sameEdge(c, now));
				let rises = false;
				for (let n = 0; n < (at < 0 ? cands.length : at); n++)
					if (admits(id, cands[n]!).ok) {
						rises = true;
						break;
					}
				if (!rises) continue;
				for (const x of settle(id, NOOP)) moved.add(x);
				changed = true;
			}
			if (!changed) break;
		}
	};
	const rebuildPlacements = (): void => {
		placementFull = false;
		placementSeeds.clear();
		stateSeeds.clear();
		ownerChanged.clear();
		const declared = roles?.declared();
		itemKinds = new Set(declared?.items);
		lineKinds = new Set(declared?.lines);
		rowKinds = new Map(declared?.rows);
		for (const [b, rec] of blocks) {
			const item = itemKind(b);
			if (item !== undefined) itemKinds.add(item);
			const line = lineKind(b);
			if (line !== undefined) lineKinds.add(line);
			const r = rowOfTable(rec.type);
			if (r !== undefined) rowKinds.set(r[0], r[1]);
		}
		cellKinds = new Set(rowKinds.values());
		kindBits.clear();
		specialBlocks = 0;
		for (const b of blocks.keys()) noteKind(b);
		placementFull = false;
		const {
			slots: found,
			items,
			places
		} = collected && collectedAt === seqEpoch ? collected : collectSlots(doc, blocks.values());
		collected = null;
		slotsByBlock.clear();
		for (const [b, refs] of found) slotsByBlock.set(b, refs);
		slotsRead = true;
		placementsMap.clear();
		edges.clear();
		rawOrder.clear();
		fallen.clear();
		rejected.clear();
		[keyed, known] = [false, items];
		for (const id of blocks.keys()) settle(id, NOOP);
		if (fallen.size + rejected.size > 0) retryFallen(new Set());
		[keyed, known] = [true, null];
		for (const [owner, list] of places)
			for (const e of list) {
				const b = slotOwner(registry, kept, (e.value as BlockSlot).b, e.unit.c);
				const pl = placementsMap.get(b);
				const h = blocks.get(b)?.home;
				if (pl?.parent !== owner || rejected.has(b) || !h || !sameUnit(h, e.unit)) continue;
				if (edges.get(b)?.via !== e.via) continue;
				const l = rawList(owner);
				pl.rank = denseKey(l.length);
				l.push({ id: b, rank: pl.rank });
			}
		const tail = [...rejected].map((x) => ({ id: x, stamp: edges.get(x)?.stamp ?? NO_SLOT }));
		rejected.clear();
		for (const { id } of tail.sort(byTail)) reject(id, edges.get(id) ?? null);
		layoutMode = specialBlocks > 0;
		dissolved = new Set();
		[kids0, slots0] = buildKids(own0);
		if (layoutMode) {
			dissolved = dissolve(kids0);
			[kidsMap, slots] = buildKids(ownShim);
		} else [kidsMap, slots] = [kids0, slots0];
		following.clear();
		for (const id of slots.keys()) noteFollowing(id);
		orderCache = null;
		kidsVersion++;
		allListsDirty = true;
	};
	const ensurePlacements = (): void => {
		ensureOwners();
		if (placementFull || (placementSeeds.size > 64 && placementSeeds.size >= placementsMap.size))
			return rebuildPlacements();
		if (!(placementSeeds.size + stateSeeds.size + ownerChanged.size)) return;
		const moved = new Set<BlockId>();
		const seeds = new Set(placementSeeds);
		const done = new Set<BlockId>();
		const place = (id: BlockId): void => {
			if (done.has(id) || !seeds.has(id)) return;
			done.add(id);
			if (!blocks.has(id)) {
				if (placementsMap.has(id)) {
					setPlacement(id, undefined);
					edges.delete(id);
					fallen.delete(id);
					rejected.delete(id);
					moved.add(id);
				}
				return;
			}
			const topEdge = candidatesFor(id)[0] ?? null;
			const old = edges.get(id);
			if (
				topEdge &&
				old &&
				!rejected.has(id) &&
				!fallen.has(id) &&
				placementsMap.has(id) &&
				sameEdge(topEdge, old)
			)
				return;
			for (const x of settle(id, place)) moved.add(x);
		};
		for (const id of seeds) place(id);
		for (const o of ownerChanged)
			for (const c of [...(rawOrder.get(o) ?? [])]) {
				const edge = edges.get(c.id);
				if (
					edge &&
					!rejected.has(c.id) &&
					edge.parent !== undefined &&
					cycleThrough(placementsMap, ownerOf, c.id, edge.parent)
				)
					for (const x of settle(c.id, NOOP)) moved.add(x);
			}
		if (rejected.size + fallen.size > 0 && (moved.size > 0 || ownerChanged.size > 0))
			retryFallen(moved);
		const seeds2 = new Set<BlockId>([...moved, ...stateSeeds, ...ownerChanged]);
		const kinds = [...stateSeeds];
		placementSeeds.clear();
		stateSeeds.clear();
		ownerChanged.clear();
		const affected = reach(seeds2);
		let touched: Iterable<BlockId> = affected;
		const changed = patch(kids0, slots0, own0, affected);
		let any = changed.size > 0;
		if (layoutMode) {
			const flips = redissolve(changed, kinds);
			const again = flips.size ? reach([...affected, ...flips]) : affected;
			any = patch(kidsMap, slots, ownShim, again).size > 0 || any;
			touched = again;
		}
		for (const id of touched) noteFollowing(id);
		if (any) {
			orderCache = null;
			kidsVersion++;
		}
	};

	const typeOf = (id: BlockId): string => {
		const stored = blocks.get(id)?.type ?? 'unknown';
		const slot = slots.get(id);
		if (!roles || !slot) return stored;
		const { parent: under, reset } = slot;
		const line = under === null || !lineKinds.size ? undefined : lineKind(under);
		if (line !== undefined) return line;
		const lined = lineKinds.has(stored);
		const from = reset === undefined ? undefined : (blocks.get(reset)?.type ?? null);
		const plain = roles.of(null).child;
		if (!lined && (from === undefined || stored !== roles.of(from).child)) {
			if (stored === plain && under !== null) {
				const { container, child } = roles.of(typeOf(under));
				if (container && roles.of(child).rendersContent) return child;
			}
			return stored;
		}
		if (!lined && typeof from === 'string' && roles.of(from).container)
			for (let u = under; u !== null; u = slots.get(u)?.parent ?? null) {
				const t = roles.of(typeOf(u));
				if (t.container && t.child === stored && stored !== plain) return stored;
			}
		const kind = roles.of(under === null ? null : typeOf(under)).child;
		return roles.of(kind).rendersContent || !roles.of(stored).rendersContent
			? kind
			: lined
				? plain
				: stored;
	};
	const order = (): DocOrder => (orderCache ??= documentOrder(kidsMap));

	// ── block records ────────────────────────────────────────────
	const nodeAt = (id: BlockId): unknown => {
		const v = registry.getAttr(id);
		return isNodeLike(v) || !isIncarnationId(id)
			? v
			: (incarnationNode(registry, id, kept) ?? undefined);
	};
	const buildRec = (id: BlockId, node: EngineNode): BlockRec => {
		const content = node.getAttr(CONTENT);
		const derived = isIncarnationId(id);
		const keyDeleted = derived ? (blocks.get(baseIdOf(id))?.deleted ?? true) : false;
		const implicit: Claim[] = derived
			? []
			: incarnationsOf(registry, id, kept).map((x, i) => ({
					m: x.id,
					stamp: { c: -1, k: -1 - i }
				}));
		return {
			id,
			node,
			type: typeAttr(node),
			data: readData(node),
			n: node.getAttr(NONCE),
			deleted: hasDeleteMark(node) || keyDeleted,
			content: isNodeLike(content) ? content : undefined,
			implicit,
			claims: [],
			home: homeFor(id)
		};
	};
	const noteShell = (id: BlockId): void => {
		const rec = blocks.get(id);
		const was = shells.has(id);
		if (!isIncarnationId(id) && rec && !rec.deleted && hasWithdrawMark(rec.node)) shells.add(id);
		else shells.delete(id);
		if (was !== shells.has(id) && rec && cellKinds.has(rec.type)) stateSeeds.add(id);
	};
	const updateBlockRec = (id: BlockId): void => {
		const old = blocks.get(id);
		const node = nodeAt(id);
		if (!isNodeLike(node)) blocks.delete(id);
		else {
			const rec = buildRec(id, node);
			blocks.set(id, rec);
			rec.claims = claimsOf(id);
			reclaim.add(id);
		}
		const rec = blocks.get(id);
		if (old?.node !== rec?.node) {
			if (old) reslot(old.node);
			if (rec) reslot(rec.node);
		}
		noteShell(id);
		noteClaims(id, old?.claims ?? [], rec?.claims ?? []);
		placementSeeds.add(id);
		if (!old !== !rec) {
			stateSeeds.add(id);
			for (const c of rawOrder.get(id) ?? []) placementSeeds.add(c.id);
		}
		if (old?.type !== rec?.type) {
			noteKind(id);
			if (!old || !rec || !roles || !sameShape(roles, old.type, rec.type)) stateSeeds.add(id);
		}
	};
	const syncIncarnations = (id: BlockId): string[] => {
		if (isIncarnationId(id)) return [];
		const before = incarnations.get(id) ?? [];
		const now = incarnationsOf(registry, id, kept).map((x) => x.id);
		if (now.length) incarnations.set(id, now);
		else incarnations.delete(id);
		const all = [...new Set([...before, ...now])];
		for (const v of all) updateBlockRec(v);
		return all;
	};

	// ── run cache ────────────────────────────────────────────────
	const rangeStats: RangeReadStats = { items: 0, markers: 0 };
	const internMap = new Map<string, unknown>();
	const debug: RunViewDebug & {
		folds: number;
		foldedPairs: number;
		foldedStructs: number;
		placements: number;
	} = {
		recomputes: 0,
		recomputed: new Set<BlockId>(),
		folds: 0,
		foldedPairs: 0,
		foldedStructs: 0,
		placements: 0,
		get itemsWalked() {
			return rangeStats.items;
		},
		get markersWalked() {
			return rangeStats.markers;
		},
		get frames() {
			return frames.size;
		},
		reset() {
			debug.recomputes =
				debug.folds =
				debug.foldedPairs =
				debug.foldedStructs =
				debug.placements =
					0;
			rangeStats.items = rangeStats.markers = 0;
			debug.recomputed.clear();
		}
	};
	const intern = <T>(v: T): T => {
		const key = canonKey(cloneJsonSafe(v));
		return getOr(internMap, key, () => deepFreeze(JSON.parse(key))) as T;
	};
	const applyDeps = (b: BlockId, deps: Deps): void => {
		const old = cache.get(b)?.deps;
		if (old) {
			for (const k of old.texts) dropFrom(textConsumers, k, b);
			for (const k of old.lists) dropFrom(listConsumers, k, b);
		}
		for (const k of deps.texts) addTo(textConsumers, k, b);
		for (const k of deps.lists) addTo(listConsumers, k, b);
	};
	const computeFresh = (b: BlockId): { fresh: ContentRun[]; deps: Deps } => {
		const deps: Deps = { texts: new Set(), lists: new Set([b]) };
		const segs =
			displayOf(b, blocks, ownShim, (x, home) => {
				deps.lists.add(x);
				if (home !== undefined) deps.texts.add(home);
				for (const c of blocks.get(x)?.claims ?? []) deps.lists.add(c.m);
			}) ?? [];
		const fresh: ContentRun[] = [];
		for (const item of readSegs(segs, rangeStats)) {
			if (item.kind === 'text') {
				const last = fresh[fresh.length - 1];
				const marks = item.marks === undefined ? undefined : intern(item.marks);
				if (last?.kind === 'text' && last.marks === marks)
					(last as { text: string }).text += item.text;
				else fresh.push({ kind: 'text', text: item.text, ...(marks && { marks }) } as ContentRun);
			} else {
				fresh.push({
					kind: 'inline',
					id: item.id,
					type: item.type,
					...(item.data !== undefined && { data: intern(item.data) })
				} as ContentRun);
			}
		}
		return { fresh, deps };
	};
	const reconcile = (
		old: readonly ContentRun[] | undefined,
		fresh: ContentRun[]
	): readonly ContentRun[] => {
		if (!old) return Object.freeze(fresh.map((r) => Object.freeze(r)));
		let s = 0;
		const n = Math.min(old.length, fresh.length);
		while (s < n && runEquals(old[s], fresh[s])) s++;
		if (s === old.length && s === fresh.length) return old;
		let eo = old.length - 1;
		let ef = fresh.length - 1;
		while (eo >= s && ef >= s && runEquals(old[eo], fresh[ef])) (eo--, ef--);
		const out: ContentRun[] = new Array(fresh.length);
		for (let i = 0; i < s; i++) out[i] = old[i];
		for (let i = s; i <= ef; i++) out[i] = Object.freeze(fresh[i]);
		for (let i = eo + 1; i < old.length; i++) out[fresh.length - (old.length - i)] = old[i];
		return Object.freeze(out);
	};
	const computeRuns = (b: BlockId): void => {
		const { fresh, deps } = computeFresh(b);
		const runs = reconcile(cache.get(b)?.runs, fresh);
		applyDeps(b, deps);
		cache.set(b, { runs, deps });
		dirty.delete(b);
		debug.recomputes++;
		debug.recomputed.add(b);
	};

	// ── fold ─────────────────────────────────────────────────────
	const NO_EDITS: TextEdits = Object.freeze({ edits: [], scan: false, opaque: false }) as TextEdits;
	const holdsBoundary = (s: StoreStruct, from: number, to: number): boolean => {
		const arr = s.content?.arr;
		if (!arr) return false;
		for (let k = from - s.id.clock; k < to - s.id.clock; k++) if (isRowMark(arr[k])) return true;
		return false;
	};
	type SeqChange = { blocks: Set<BlockId>; data: boolean };
	type Cursor = readonly [from: number, seen?: number];

	const makeEditIndex = (
		log: readonly number[],
		[from, seen]: Cursor,
		pairs?: Map<EngineNode, Set<string | null>>
	) => {
		const texts = new Map<EngineNode, TextEdits>();
		const seqs = new Map<EngineNode, SeqChange>();
		const rehome = new Set<BlockId>();
		let structs = 0;
		const seqOf = (node: EngineNode): SeqChange =>
			getOr(seqs, node, () => ({ blocks: new Set(), data: false }));
		const note = (s: StoreStruct): void => {
			if (pairs && isNodeLike(s.parent)) getOr(pairs, s.parent, () => new Set()).add(s.parentSub);
		};
		const noteUnit = (
			e: SeqChange,
			owner: BlockId | null | undefined,
			value: unknown,
			c: number,
			k: number,
			inserted: boolean | null
		): void => {
			if (isBlockSlot(value)) {
				e.blocks.add(slotOwner(registry, kept, value.b, c));
				if (inserted === null || (inserted && owner === undefined)) return;
				putSlot(value.b, { c, k }, inserted ? { parent: owner as BlockId | null, c, k } : null);
				rehome.add(value.b);
			} else if (isDataSlot(value)) e.data = true;
		};
		const run = (i: number, k: number, n: number): void => {
			const kind = log[i]!;
			walkRange(Y, doc, log[i + 1]!, k, Math.abs(n), (s, a, b) => {
				structs++;
				note(s);
				const it = s as SeqItem;
				if (it.mover) {
					note(it.mover);
					seqOf(it.mover.parent as EngineNode);
				}
				const parent = s.parent as EngineNode;
				if (s.parentSub !== null || !isNodeLike(parent) || !it.content) return;
				if (parent.name === CONTENT_NODE) {
					if (kind > 1) return;
					const e = getOr(texts, parent, () => ({ edits: [], scan: false, opaque: false }));
					if (s.countable !== true) e.opaque = true;
					else if (holdsBoundary(s, a, b)) e.scan = true;
					else e.edits.push({ item: s as RowItem, n: n < 0 ? a - b : b - a });
					return;
				}
				const e = seqOf(parent);
				const owner = ownerOfNode(registry, kept, parent);
				const inserted = kind > 1 ? null : n > 0;
				if (isRecord(it)) {
					const ids = it.content.ids!;
					for (let j = 0; j < ids.length; j += 3)
						for (let m = 0; m < ids[j + 2]!; m++) {
							const u = unitOf(doc, { c: ids[j]!, k: ids[j + 1]! + m });
							if (u) noteUnit(e, owner, u.value, ids[j]!, ids[j + 1]! + m, null);
						}
				} else if (it.content.arr)
					for (let m = a; m < b; m++)
						noteUnit(e, owner, it.content.arr[m - s.id.clock], s.id.client, m, inserted);
			});
		};
		if (from > 0 && log[from - 1] !== seen)
			run(from - 4, log[from - 2]! + Math.abs(seen!), log[from - 1]! - seen!);
		for (let i = from; i < log.length; i += 4) run(i, log[i + 2]!, log[i + 3]!);
		return { texts, seqs, structs, rehome };
	};
	type EditLookup = ReturnType<typeof makeEditIndex>;

	const runs = (b: BlockId): readonly ContentRun[] => {
		syncAll();
		if (dirty.has(b) || !cache.has(b)) computeRuns(b);
		return cache.get(b)?.runs ?? EMPTY_RUNS;
	};
	const noteText = (ctx: FoldCtx, id: BlockId, e: TextEdits | null): void => {
		const t = getOr(ctx.texts, id, () => ({
			edits: [],
			scan: false,
			opaque: false,
			seen: new Set<TextEdits>()
		}));
		if (!e) t.scan = t.opaque = true;
		else if (!t.seen.has(e)) {
			t.seen.add(e);
			t.scan ||= e.scan;
			t.opaque ||= e.opaque;
			for (const x of e.edits) t.edits.push(x);
		}
	};
	const foldBlock = (
		id: BlockId,
		facets: ReadonlySet<string>,
		edits: readonly (TextEdits | null)[],
		ctx: FoldCtx,
		editsOf: EditLookup
	): boolean => {
		// bits: 1=entry, 2=structure, 4=meta, 8=content, 16=seq, 32=non-ignore
		let f = 0;
		for (const x of facets) {
			if (x === ENTRY_FACET) f |= 1 | 32;
			else {
				const k = facetOf(x);
				if (k === 'structure') f |= 2 | 32;
				else if (k === 'meta') f |= 4 | 32;
				else if (k === 'content') f |= 8 | 32;
				else if (k === 'seq') f |= 16 | 32;
			}
		}
		const addParent = () => {
			const p = shells.size ? edgeParent(id) : undefined;
			if (typeof p === 'string') ctx.parents.add(p);
		};
		addParent();
		if (f & 3) {
			const [claimsBefore, typeBefore] = [blocks.get(id)?.claims, blocks.get(id)?.type];
			updateBlockRec(id);
			if (typeBefore !== undefined && blocks.get(id)?.type !== typeBefore) retyped = true;
			if (f & 1 || facets.has(NONCE) || facets.has(CONTENT_ATTR)) {
				ctx.table = true;
				ctx.named.add(id);
				noteText(ctx, id, null);
			}
			for (const v of syncIncarnations(id)) {
				ctx.table = true;
				ctx.named.add(v);
				noteText(ctx, v, null);
				invalidateBlock(v, ctx);
			}
			invalidateBlock(id, ctx, claimsBefore);
		} else {
			if (!blocks.has(id)) updateBlockRec(id);
			const rec = blocks.get(id);
			if (rec && (f & 4 || (f & 16 && editsOf.seqs.get(rec.node)?.data))) {
				const was = rec.type;
				const facts = tableFacts(id, rec.data);
				rec.type = typeAttr(rec.node);
				rec.data = readData(rec.node);
				if (rec.type !== was) {
					retyped = true;
					noteKind(id);
				}
				if (tableFacts(id, rec.data) !== facts || (roles && !sameShape(roles, was, rec.type)))
					stateSeeds.add(id);
			}
		}
		addParent();
		if (f & 8) for (const e of edits) noteText(ctx, id, e);
		return (f & 32) !== 0;
	};
	const foldTexts = (ctx: FoldCtx): void => {
		const homes = new Set<BlockId>();
		const gapsOf = new Map<BlockId, number[] | null>();
		for (const [home, t] of ctx.texts) {
			const text = blocks.get(home)?.content;
			const row = rows.get(home);
			let gaps: number[] | null = [];
			let fresh = t.scan || !row || !text || row.text !== text;
			if (!fresh) {
				for (const e of t.edits) {
					const gap = gapOfItem(row!, e.item);
					if (gap < 0 || !shiftGap(row!, gap, e.n)) {
						fresh = true;
						break;
					}
					gaps.push(gap);
				}
				if (!fresh && rowLength(row!) !== sequenceLength(text!)) fresh = true;
			}
			if (fresh) {
				const next = scanRow(home);
				const same = next && row && next.key === row.key;
				if (same) [next.cuts, next.heads, next.head] = [row.cuts, row.heads, row.head];
				setRow(home, next, ctx.named);
				if (!same) homes.add(home);
				gaps = [];
				if (next)
					for (const e of t.edits) {
						const gap = gapOfItem(next, e.item);
						if (gap < 0) {
							gaps = null;
							break;
						}
						gaps.push(gap);
					}
			}
			gapsOf.set(home, t.opaque ? null : gaps);
		}
		refreshDelims(ctx.named, homes);
		if (homes.size) ctx.table = true;
		for (const home of homes) placeHome(home, ctx.invalidated);
		for (const [home, gaps] of gapsOf) {
			if (!gaps) {
				for (const c of textConsumers.get(home) ?? []) ctx.invalidated.add(c);
				continue;
			}
			const row = rows.get(home);
			if (!row) continue;
			for (const gap of gaps) {
				const b = headOf(row, segmentOfGap(row, gap));
				const owner = b === null ? DEAD : ownerOf(b);
				if (typeof owner === 'string') ctx.invalidated.add(owner);
			}
		}
	};
	const streamHolds = (id: BlockId): boolean => {
		const st = streamOf(id);
		return st !== undefined && st.end - st.start > st.inert.length;
	};
	const holdsUnit = (id: BlockId): boolean =>
		streamHolds(id) || (incarnations.get(id)?.some(streamHolds) ?? false);
	const syncCellFilled = (id: BlockId): void => {
		const has = !!(bit(id) & K_CELL) && holdsUnit(id);
		if (has !== cellFilled.has(id))
			(has ? cellFilled.add(id) : cellFilled.delete(id), stateSeeds.add(id));
	};
	const settleShells = (affected: Iterable<BlockId>, ctx: FoldCtx | null): void => {
		if (!shells.size) return;
		let quiet = true;
		for (const x of affected) {
			const id = baseIdOf(x);
			if (shells.has(id) && (blocks.get(id)?.deleted !== false || !holdsUnit(id))) {
				quiet = false;
				break;
			}
		}
		if (quiet) return;
		const alive = new Set<BlockId>(),
			up: BlockId[] = [],
			hold = (id: BlockId) => !alive.has(id) && (alive.add(id), up.push(id));
		for (const id of shells) if (holdsUnit(id)) hold(id);
		for (const s of shells) {
			const node = alive.has(s) ? undefined : blocks.get(s)?.node;
			if (!node) continue;
			for (let it = firstItem<SeqItem>(node); it && !alive.has(s); it = it.right)
				for (const e of positionsOfItem(doc, it)) {
					const b = slotOwner(registry, kept, (e.value as BlockSlot).b, e.unit.c),
						rec = blocks.get(b);
					if (rec && !rec.deleted && !shells.has(b) && edgeParent(b) === s) {
						hold(s);
						break;
					}
				}
		}
		for (let id = up.pop(); id !== undefined; id = up.pop()) {
			const p = edgeParent(id);
			if (typeof p === 'string' && shells.has(p)) hold(p);
		}
		const flipDel = (id: BlockId, rec: BlockRec, del: boolean) => {
			if (rec.deleted === del) return;
			rec.deleted = del;
			ownerSeeds.add(id);
			if (ctx) invalidateBlock(id, ctx);
		};
		for (const id of shells) {
			const rec = blocks.get(id)!,
				del = !alive.has(id);
			if (rec.deleted === del) continue;
			flipDel(id, rec, del);
			for (const v of incarnations.get(id) ?? []) {
				const inc = blocks.get(v);
				if (inc) flipDel(v, inc, hasDeleteMark(inc.node) || del);
			}
		}
	};

	const locate = (type: EngineNode, sub: string | null): [BlockId, string, boolean] | null => {
		if (type === registry) return typeof sub === 'string' ? [sub, ENTRY_FACET, false] : null;
		let below: EngineNode | null = null;
		for (let cur = type; ; ) {
			const it = cur._item;
			const parent = it?.parent as EngineNode | undefined;
			if (parent === registry) {
				let id = it!.parentSub;
				if (typeof id !== 'string') return null;
				if (it!.deleted && kept(it)) {
					const item = itemOf(cur)!;
					if (item.id.client < LIVE_WRITERS) return null;
					id = incarnationId(id, item);
				}
				if (!below)
					return [id, sub === CONTENT ? CONTENT_ATTR : sub === null ? SEQ_FACET : sub, false];
				const facet = below._item?.parentSub ?? CONTENT;
				return [id, facet, sub === null && below === type && facet === CONTENT];
			}
			if (!isNodeLike(parent)) return null;
			below = cur;
			cur = parent;
		}
	};

	const fold = (
		changed: Map<unknown, Set<string | null>>,
		editsOf: EditLookup
	): Map<BlockId, Set<string>> => {
		const touched = new Map<BlockId, Set<string>>();
		const edits = new Map<BlockId, (TextEdits | null)[]>();
		let derived = changed.has(dataRoot);
		debug.folds++;
		for (const [type, subs] of changed) {
			debug.foldedPairs += subs.size;
			for (const sub of subs) {
				const hit = locate(type as EngineNode, sub);
				if (!hit) continue;
				const [id, facet, seq] = hit;
				getOr(touched, id, () => new Set()).add(facet);
				if (facet === CONTENT)
					getOr(edits, id, () => []).push(
						seq ? (editsOf.texts.get(type as EngineNode) ?? NO_EDITS) : null
					);
			}
		}
		const ctx: FoldCtx = {
			invalidated: new Set(),
			texts: new Map(),
			named: new Set(),
			table: false,
			parents: new Set()
		};
		for (const [node, ch] of editsOf.seqs) {
			seqEpoch++;
			for (const b of ch.blocks) placementSeeds.add(b);
			if (ch.blocks.size || ch.data) derived = true;
			const owner = ownerOfNode(registry, kept, node);
			if (typeof owner === 'string') {
				const facets = getOr(touched, owner, () => new Set());
				facets.add(SEQ_FACET);
				if (ch.data) facets.add(DATA_SEQ_FACET);
			}
		}
		for (const b of editsOf.rehome)
			for (const id of [b, ...(incarnations.get(b) ?? [])]) {
				const rec = blocks.get(id);
				if (!rec) continue;
				const home = homeFor(id);
				if (home?.c !== rec.home?.c || home?.k !== rec.home?.k) placementSeeds.add(id);
				rec.home = home;
			}
		for (const [id, facets] of touched)
			if (foldBlock(id, facets, edits.get(id) ?? [], ctx, editsOf)) derived = true;
		foldTexts(ctx);
		if (reclaim.size) applyReclaims(ctx);
		if (shells.size)
			settleShells(
				ctx.table
					? shells
					: [
							...touched.keys(),
							...ctx.parents,
							...[...ctx.texts.keys()].flatMap((home) => streamsIn(home).map((st) => st.block))
						],
				ctx
			);
		for (const b of ctx.invalidated) (dirty.add(b), syncCellFilled(b));
		if (DEV && indexChecks.on) checker().check();
		if (derived) version++;
		if (reporting) {
			for (const id of touched.keys()) candidates.add(id);
			for (const id of ctx.invalidated) candidates.add(id);
		}
		for (const f of frames)
			for (const [id, facets] of touched)
				for (const x of facets) getOr(f.touched, id, () => new Set()).add(x);
		return touched;
	};

	const cursors = new WeakMap<Tx, Cursor>();
	const NONE: Cursor = [0];
	const past = (log: readonly number[], [from, seen]: Cursor): boolean =>
		log.length !== from || log[from - 1] !== seen;
	const committed = new WeakSet<Tx>();

	const syncPending = (tr: Tx | null | undefined): boolean => {
		const log = tr?.log;
		const cursor = cursors.get(tr!) ?? NONE;
		if (!log || !past(log, cursor)) return false;
		cursors.set(tr!, [log.length, log[log.length - 1]]);
		for (const f of frames) f.wrote = true;
		const pairs = new Map<EngineNode, Set<string | null>>();
		const edits = makeEditIndex(log, cursor, pairs);
		debug.foldedStructs += edits.structs;
		fold(pairs, edits);
		return true;
	};
	const syncAll = (): void => {
		for (const tr of queuedTransactions(doc) as Tx[]) if (!committed.has(tr)) syncPending(tr);
	};
	const unfolded = (): boolean =>
		(queuedTransactions(doc) as Tx[]).some(
			(tr) => !committed.has(tr) && tr.log !== undefined && past(tr.log, cursors.get(tr) ?? NONE)
		);
	const onCommit = (tr: Tx): void => {
		if (!changedUnder(tr as { changed: Map<unknown, unknown> }, [registry])) return;
		const cursor = cursors.get(tr) ?? NONE;
		cursors.delete(tr);
		committed.add(tr);
		fold(tr.changed ?? new Map(), makeEditIndex(tr.log ?? [], cursor));
	};

	// ── change report ────────────────────────────────────────────
	const docData = (): Record<string, unknown> => cloneJsonSafe(readData(dataRoot) ?? {});
	let dataChanged = false;
	const itemsOf = (id: BlockId): ContentItem[] => runs(id).map((r) => ({ ...r }));
	const projectBlock = (id: BlockId): ProjectedBlock => ({
		id,
		type: typeOf(id),
		data: dataOf(blocks.get(id)!),
		content: itemsOf(id),
		children: (kidsMap.get(id) ?? []).map((k) => projectBlock(k.id))
	});

	let published: Published | null = null;
	const reportSubs = new Set<(r: IndexReport, origin: unknown, local: boolean) => void>();

	const reachable = (prev?: Published['nodes']): Published => {
		ensurePlacements();
		const nodes: Published['nodes'] = new Map();
		const orderMap: Published['order'] = new Map();
		const stack: (BlockId | null)[] = [null];
		for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
			const ks = kidsMap.get(parent) ?? [];
			if (!ks.length) continue;
			orderMap.set(parent, Object.freeze(ks.map((k) => k.id)));
			for (let i = ks.length - 1; i >= 0; i--) stack.push(ks[i].id);
			ks.forEach(({ id }, index) => {
				const old = prev?.get(id);
				nodes.set(
					id,
					old
						? { ...old, parent, index }
						: { parent, index, type: typeOf(id), data: blocks.get(id)!.data, runs: runs(id) }
				);
			});
		}
		return { nodes, order: orderMap, kids: kidsVersion };
	};

	const advance = (
		pub: Published,
		r: IndexReport,
		covered: Set<BlockId>,
		reparented: Set<BlockId>,
		lists: Iterable<BlockId | null>,
		left: Iterable<BlockId>
	): void => {
		const { nodes, order: orderMap } = pub;
		const shown = (x: BlockId): boolean => {
			for (let c: BlockId | null = x; c !== null; ) {
				const slot = slots.get(c);
				if (!slot) return false;
				c = slot.parent;
			}
			return true;
		};
		const drop = (id: BlockId): void => {
			const ks = orderMap.get(id);
			if (ks) {
				orderMap.delete(id);
				r.order.set(id, EMPTY_IDS);
				for (const k of ks) if (!shown(k)) drop(k);
			}
			nodes.delete(id);
		};
		for (const id of left) {
			const o = nodes.get(id);
			if (!o || shown(id)) continue;
			if (o.parent === null || shown(o.parent)) r.removed.add(id);
			drop(id);
		}
		const fresh = new Map<BlockId, { parent: BlockId | null; index: number }>();
		for (const p of lists) {
			if (p !== null && !shown(p)) continue;
			const ks = kidsMap.get(p) ?? [];
			const prev = orderMap.get(p);
			if (!ks.length) {
				if (prev) {
					orderMap.delete(p);
					r.order.set(p, EMPTY_IDS);
				}
				continue;
			}
			const ids = ks.map((k) => k.id);
			if (!prev || !sameItems(prev, ids)) {
				const frozen = Object.freeze(ids);
				orderMap.set(p, frozen);
				r.order.set(p, frozen);
			}
			ks.forEach(({ id }, index) => {
				const n = nodes.get(id);
				if (!n) fresh.set(id, { parent: p, index });
				else if (n.parent !== p || n.index !== index) {
					r.moved.add(id);
					if (n.parent !== p) reparented.add(id);
					n.parent = p;
					n.index = index;
				}
			});
		}
		const add = (b: ProjectedBlock, parent: BlockId | null, index: number): void => {
			if (!nodes.has(b.id)) {
				covered.add(b.id);
				nodes.set(b.id, {
					parent,
					index,
					type: typeOf(b.id),
					data: blocks.get(b.id)!.data,
					runs: runs(b.id)
				});
			}
			if (b.children.length && !orderMap.has(b.id)) {
				const ids = Object.freeze(b.children.map((c) => c.id));
				orderMap.set(b.id, ids);
				r.order.set(b.id, ids);
			}
			b.children.forEach((c, i) => add(c, b.id, i));
		};
		for (const [id, at] of fresh) {
			let under = false;
			for (
				let c = slots.get(id)?.parent ?? null;
				c !== null && !under;
				c = slots.get(c)?.parent ?? null
			)
				under = fresh.has(c);
			if (under || covered.has(id)) continue;
			const b = projectBlock(id);
			r.added.set(id, b);
			add(b, at.parent, at.index);
		}
	};

	let followingBefore: BlockId[] = [];
	let dataKey = '';
	const report = (): IndexReport | null => {
		const pub = published!;
		syncAll();
		ensurePlacements();
		const r: IndexReport = {
			added: new Map(),
			removed: new Set(),
			moved: new Set(),
			meta: new Map(),
			content: new Map(),
			order: new Map()
		};
		if (dataChanged) {
			dataChanged = false;
			const data = docData();
			const key = keyOf(data);
			if (key !== dataKey) [r.data, dataKey] = [data, key];
		}
		if (kidsVersion === pub.kids && !candidates.size) return r.data ? r : null;
		const covered = new Set<BlockId>();
		const reparented = new Set<BlockId>();
		const kidsChanged = kidsVersion !== pub.kids;
		if (kidsChanged)
			advance(
				pub,
				r,
				covered,
				reparented,
				allListsDirty ? new Set([...pub.order.keys(), ...kidsMap.keys()]) : [...dirtyLists],
				allListsDirty ? [...pub.nodes.keys()] : leftLists
			);
		const meta = (id: BlockId, n: NonNullable<ReturnType<typeof pub.nodes.get>>) => {
			const rec = blocks.get(id)!;
			const type = typeOf(id);
			r.meta.set(id, { type, data: dataOf(rec) });
			n.type = type;
			n.data = rec.data;
		};
		for (const id of candidates) {
			const n = pub.nodes.get(id);
			if (!n || covered.has(id)) continue;
			const rec = blocks.get(id)!;
			if (typeOf(id) !== n.type || keyOf(rec.data) !== keyOf(n.data)) meta(id, n);
			const next = runs(id);
			if (next !== n.runs) {
				if (next.length !== n.runs.length || !next.every((x, i) => runEquals(x, n.runs[i])))
					r.content.set(id, next);
				n.runs = next;
			}
		}
		if (kidsChanged || retyped) {
			const now = [...following];
			for (const id of [...reparented, ...now, ...followingBefore]) {
				const n = pub.nodes.get(id);
				if (n && !candidates.has(id) && !covered.has(id) && typeOf(id) !== n.type) meta(id, n);
			}
			followingBefore = now;
		}
		for (const id of r.meta.keys())
			for (const { id: kid } of kidsMap.get(id) ?? []) {
				const n = pub.nodes.get(kid);
				if (n && !covered.has(kid) && !r.meta.has(kid) && typeOf(kid) !== n.type) meta(kid, n);
			}
		retyped = false;
		candidates.clear();
		pub.kids = kidsVersion;
		dirtyLists.clear();
		leftLists.clear();
		allListsDirty = false;
		if (DEV && indexChecks.on) checker().checkPublished(pub);
		return r.added.size +
			r.removed.size +
			r.moved.size +
			r.meta.size +
			r.content.size +
			r.order.size || r.data
			? r
			: null;
	};

	const publish = (origin: unknown, local: boolean): void => {
		const r = report();
		if (r) callEach('[edytor-doc] change', [...reportSubs], r, origin, local);
	};
	const onUpdate = (_u: Uint8Array, origin: unknown, _d: EngineDoc, tr: unknown): void => {
		if ((tr as Tx).changed?.has(dataRoot)) dataChanged = true;
		publish(origin, (tr as { local?: boolean }).local === true);
	};
	const onReport = (
		cb: (r: IndexReport, origin: unknown, local: boolean) => void
	): (() => void) => {
		if (!reportSubs.size) {
			syncAll();
			published = reachable();
			dataKey = keyOf(docData());
			candidates.clear();
			reporting = true;
			doc.on('update', onUpdate);
		}
		reportSubs.add(cb);
		return () => {
			if (!reportSubs.delete(cb) || reportSubs.size) return;
			doc.off('update', onUpdate);
			published = null;
			reporting = false;
			candidates.clear();
		};
	};

	let checks: SelfChecks | undefined;
	const checker = (): SelfChecks =>
		(checks ??= indexChecks.of!({
			doc,
			registry,
			blocks,
			displaysMap,
			rows,
			streamIx,
			get delim() {
				return delim;
			},
			placementsMap,
			slotsByBlock,
			edges,
			rejected,
			get kids0() {
				return kids0;
			},
			get kidsMap() {
				return kidsMap;
			},
			get slots() {
				return slots;
			},
			get dissolved() {
				return dissolved;
			},
			following,
			cache,
			dirty,
			ownShim,
			own0,
			ownerOf,
			streamOf,
			sameClaims,
			dissolve,
			noteFollowing,
			ensurePlacements,
			computeFresh,
			unfolded,
			reachable
		}));

	const ctx: ModelView & { readonly slots: typeof slots } = {
		blocks,
		own: ownShim,
		get placements() {
			ensurePlacements();
			return placementsMap;
		},
		get kids() {
			ensurePlacements();
			return kidsMap;
		},
		get slots() {
			ensurePlacements();
			return slots;
		},
		get order() {
			ensurePlacements();
			return order();
		},
		intern,
		displays,
		accepted: (id) => (ensurePlacements(), rejected.has(id) ? null : (edges.get(id) ?? null))
	};
	const rawCtx: ModelView & { readonly slots: typeof slots0 } = {
		blocks,
		own: own0,
		get placements() {
			ensurePlacements();
			return placementsMap;
		},
		get kids() {
			ensurePlacements();
			return kids0;
		},
		get slots() {
			ensurePlacements();
			return slots0;
		},
		get order() {
			ensurePlacements();
			return documentOrder(kids0);
		},
		intern,
		displays,
		accepted: (id) => (ensurePlacements(), rejected.has(id) ? null : (edges.get(id) ?? null))
	};

	// ── initial scan ─────────────────────────────────────────────
	const initNamed = new Set<BlockId>();
	registry.forEachAttr((v: unknown, id: string) => {
		if (!isNodeLike(v)) return;
		updateBlockRec(id);
		for (const b of [id, ...syncIncarnations(id)]) setRow(b, scanRow(b), initNamed);
	});
	const initHomes = new Set<BlockId>(rows.keys());
	refreshDelims(initNamed, initHomes);
	for (const home of initHomes) placeHome(home, new Set());
	applyReclaims(null);
	settleShells(shells, null);
	for (const [id, bits] of kindBits) if (bits & K_CELL && holdsUnit(id)) cellFilled.add(id);

	doc.on('commit', onCommit);
	const teardown = (): void => {
		doc.off('commit', onCommit);
		doc.off('destroy', teardown);
		doc.off('update', onUpdate);
		indexes.delete(doc);
	};
	doc.on('destroy', teardown);

	return {
		version: () => (syncAll(), version),
		runs,
		contentItems: (b) => (syncAll(), blocks.get(b)?.deleted === false ? itemsOf(b) : []),
		contentJSON: (b) =>
			runs(b).map((r) =>
				r.kind === 'text'
					? { text: r.text, ...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) }) }
					: { id: r.id, type: r.type, data: r.data === undefined ? {} : cloneJsonSafe(r.data) }
			),
		view: (tr?: unknown): ModelView => {
			syncAll();
			if (tr !== undefined && !committed.has(tr as Tx)) syncPending(tr as Tx);
			return ctx;
		},
		rawView: (): ModelView => (syncAll(), rawCtx),
		displayType: (id) => {
			if (!roles) return undefined;
			syncAll();
			ensurePlacements();
			const shown = blocks.has(id) ? typeOf(id) : undefined;
			return shown === blocks.get(id)?.type ? undefined : shown;
		},
		dissolved: (id) => (syncAll(), ensurePlacements(), dissolved.has(id)),
		dissolvedIds: () => (syncAll(), ensurePlacements(), dissolved),
		project: (root?: BlockId): ProjectedBlock[] => {
			syncAll();
			ensurePlacements();
			return root === undefined
				? (kidsMap.get(null) ?? []).map((k) => projectBlock(k.id))
				: [projectBlock(root)];
		},
		roles: (next) => {
			roles = next;
			placementFull = true;
			version++;
			if (reportSubs.size && !doc._transaction) publish(null, false);
		},
		track: () => {
			syncAll();
			const f: Folded = { touched: new Map(), wrote: false };
			frames.add(f);
			return {
				end: () => (syncAll(), frames.delete(f), f),
				quiet: (write) => {
					syncAll();
					const g: Folded = { touched: new Map(), wrote: false };
					frames.delete(f);
					frames.add(g);
					try {
						write();
						syncAll();
					} finally {
						frames.delete(g);
						frames.add(f);
						f.wrote ||= g.wrote;
					}
				}
			};
		},
		onReport,
		debug
	};
};
