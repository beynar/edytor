import { isArr, isString, max, min, newMap, newSet } from '../../../utils/collections.js';
import { DEV } from 'esm-env';
import type { EngineDoc, EngineNode, EngineTransaction } from '../../engine-api.js';
import {
	toIds,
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
	storeOf,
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
	resolveOwner,
	scanText,
	type SeqItem as TextItem,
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

// A parent or a resolved owner can also be the root or a sentinel.
const NOOP = () => {};
const freeze = Object.freeze;
const newArr = <T>(): T[] => [];
const addAll = <T>(s: Set<T>, xs?: Iterable<T>): void => {
	if (xs) for (const x of xs) s.add(x);
};
const toggle = <T>(s: Set<T>, x: T, on: boolean) => (on ? s.add(x) : s.delete(x));
const put = <K, V>(m: Map<K, V>, k: K, v: V | undefined) =>
	v === undefined ? m.delete(k) : m.set(k, v);
const clearAll = (...xs: { clear(): void }[]) => xs.forEach((x) => x.clear());
const FACET_BITS: Record<string, number> = { structure: 34, meta: 36, content: 40, seq: 48 };
// Kind bitmask: layout=1, item=2, table=4, row=8, cell=16
const K_LAYOUT = 1;
const K_ITEM = 2;
const K_TABLE = 4;
const K_ROW = 8;
const K_CELL = 16;
const K_TABLEISH = K_TABLE | K_ROW | K_CELL;

const buildIndex = (doc: EngineDoc): RunView => {
	let kids0 = newMap<BlockId | null, ChildSlot[]>();
	let slots0 = newMap<BlockId, Slot>();
	const registry = doc.get(REGISTRY_KEY);
	const dataRoot = doc.get(DOC_DATA_ROOT);

	const blocks = newMap<BlockId, BlockRec>();
	const recordOf = (id: BlockId) => blocks.get(id);
	const shells = newSet<BlockId>();
	const cellFilled = newSet<BlockId>();
	const spanCells = newSet<BlockId>();
	let promotedCells = newSet<BlockId>();
	const textConsumers = newMap<BlockId, Set<BlockId>>();
	const listConsumers = newMap<BlockId, Set<BlockId>>();

	const displaysMap = newMap<BlockId, Set<BlockId>>();
	const ownerSeeds = newSet<BlockId>();
	const queueSpans = () => addAll(ownerSeeds, spanCells);
	const ownerChanged = newSet<BlockId>();

	const rows = newMap<BlockId, LiveRow>();
	const delim = newMap<BlockId, string>();
	const streamIx = newMap<BlockId, { home: BlockId; cut: string | null }>();
	const placed = newMap<BlockId, Placed>();
	const reclaim = newSet<BlockId>();

	let roles: DisplayRoles | null = null;
	let retyped = false;

	let dissolved = newSet<BlockId>();
	const placementsMap = newMap<BlockId, ResolvedPlacement>();
	const placementOf = (id: BlockId) => placementsMap.get(id);
	let seqEpoch = 0;
	const slotsByBlock = newMap<BlockId, SlotRef[]>();
	const rawOrder = newMap<BlockId | null, ChildSlot[]>();
	const edges = newMap<BlockId, Edge | null>();
	const edgeOf = (id: BlockId) => edges.get(id);
	const fallen = newSet<BlockId>();
	const rejected = newSet<BlockId>();
	let kidsMap = kids0;
	let slots = slots0;
	const following = newSet<BlockId>();
	let kidsVersion = 0;
	const dirtyLists = newSet<BlockId | null>();
	const leftLists = newSet<BlockId>();
	let allListsDirty = true;
	let placementFull = true;
	const placementSeeds = newSet<BlockId>();
	const stateSeeds = newSet<BlockId>();
	const kindBits = newMap<BlockId, number>();
	let itemKinds = newSet<string>();
	let rowKinds = newMap<string, string>();
	let cellKinds = newSet<string>();
	let lineKinds = newSet<string>();
	let specialBlocks = 0;
	let layoutMode = false;

	const incarnations = newMap<BlockId, string[]>();
	const cache = newMap<BlockId, Cached>();
	const dirty = newSet<BlockId>();
	let version = 0;
	const frames = newSet<Folded>();
	const candidates = newSet<BlockId>();
	let reporting = false;

	// ── claim graph ──────────────────────────────────────────────
	const owners = newMap<BlockId, Owner>();
	const topOf = newMap<BlockId, { claimer: BlockId; stamp: Stamp }>();
	const claimersOf = newMap<BlockId, Set<BlockId>>();
	const effects = newMap<BlockId, Set<BlockId>>();

	// A merge puts the tail of the visible cell in the source stream.
	// A concurrent row/column deletion can remove that source from the
	// grid but cannot discard the stream while a live anchor owns it.
	// Follow nested merges to a live holder. A cycle of deleted cells
	// cannot rescue itself, even if it had an owner in the last fold.
	const tombstones = new WeakSet<BlockRec>();
	const claimers = (id: BlockId) => claimersOf.get(id) ?? [];
	// Ignore a new holder in a row or column another writer removed.
	// A surviving span or a moved cell may still own the merged text.
	const inactive = (r: BlockRec) => {
		if (tombstones.has(r)) return true;
		const id = r.id;
		if (!spanCells.has(id)) return false;
		const row = edgeParent(id);
		if (!row) return false;
		if (
			recordOf(row)?.deleted &&
			!(shells.has(row) && !shells.has(id)) &&
			spanList(id, 'spanRows')?.every((x) => recordOf(x)?.deleted)
		)
			return true;
		const table = edgeParent(row);
		const columns = columnsOf(table);
		return !!columns && !shells.has(id) && !columns.has(effectiveColOf(id, columns)!);
	};
	const isCell = (id: BlockId) => !!(bit(id) & K_CELL);
	const claimed = (id: BlockId) => {
		const seen = newSet([id]);
		for (const x of seen)
			for (const h of claimers(x)) {
				const r = recordOf(h);
				if (r && isCell(h)) {
					if (inactive(r)) seen.add(h);
					else if (!r.deleted) return true;
				}
			}
		return false;
	};
	const topClaim = (m: BlockId): { claimer: BlockId; stamp: Stamp } | undefined => {
		let best: { claimer: BlockId; stamp: Stamp } | undefined;
		for (const holder of claimers(m)) {
			const rec = recordOf(holder);
			if (!rec || rec.deleted) continue;
			for (const c of rec.claims)
				if (c.m === m && (!best || cmpStamp(c.stamp, best.stamp) > 0))
					best = { claimer: holder, stamp: c.stamp };
		}
		return best;
	};
	const setDeleted = (rec: BlockRec, del: boolean, ctx?: FoldCtx | null) => {
		const id = rec.id;
		if (rec.deleted === del) return;
		rec.deleted = del;
		ownerSeeds.add(id);
		if (bit(id) & (K_ROW | K_TABLE)) queueSpans();
		if (ctx) invalidateBlock(id, ctx);
		else addConsumers(id, dirty);
		// Incarnations follow the effective base deletion, independently
		// of whether their records were loaded before or after a rescue.
		for (const v of incarnations.get(id) ?? []) {
			const inc = recordOf(v);
			if (inc) setDeleted(inc, hasDeleteMark(inc.node) || del, ctx);
		}
	};
	const ensureOwners = (ctx?: FoldCtx) => {
		if (!ownerSeeds.size) return;
		// Traverse outgoing claims once. Wake non-inactive blocks before
		// checking inactive ones so liveness does not depend on seed order.
		const seeds = [...ownerSeeds];
		for (const x of ownerSeeds) {
			const r = recordOf(x);
			if (!r) continue;
			if (!inactive(r) && r.deleted && !shells.has(x) && !isIncarnationId(x))
				setDeleted(r, false, ctx);
			for (const c of r.claims) ownerSeeds.add(c.m);
		}
		for (const x of ownerSeeds) {
			const r = recordOf(x);
			if (r && inactive(r))
				setDeleted(r, !isCell(x) || !claimed(x) || (shells.has(x) && r.deleted), ctx);
		}
		const before = newMap<BlockId, Owner | undefined>();
		for (const x of ownerSeeds) {
			const old = topOf.get(x),
				next = topClaim(x);
			if (
				isCell(x) &&
				(old?.claimer !== next?.claimer || (old && next && cmpStamp(old.stamp, next.stamp)))
			) {
				dirty.add(x);
				if (next) dirty.add(next.claimer);
				ctx?.invalidated.add(x);
				ownerChanged.add(x);
			}
			put(topOf, x, next);
			before.set(x, owners.get(x));
			owners.delete(x);
		}
		for (const x of ownerSeeds) if (blocks.has(x)) resolveOwner(x, blocks, topOf, owners);
		ownerSeeds.clear();
		for (const [x, was] of before) {
			const now = owners.get(x);
			if (now === was) continue;
			if (isString(was)) dropFrom(displaysMap, was, x);
			if (isString(now)) addTo(displaysMap, now, x);
			ownerChanged.add(x);
		}
		for (const x of seeds) {
			if (!blocks.has(x)) continue;
			ownerChanged.add(x);
			const o = owners.get(x);
			if (isString(o) && o !== x) ownerChanged.add(o);
		}
	};
	const ownerOf = (b: BlockId): Owner => (ensureOwners(), owners.get(b) ?? DEAD);
	const top = (m: BlockId): BlockId | undefined => (ensureOwners(), topOf.get(m)?.claimer);
	const displays = (owner: BlockId): readonly BlockId[] => (
		ensureOwners(),
		[...(displaysMap.get(owner) ?? [])]
	);

	const noteClaims = (id: BlockId, before: readonly Claim[], after: readonly Claim[]): void => {
		const fx = getOr(effects, id, newSet);
		const was = newSet(before.map((c) => c.m));
		const now = newSet(after.map((c) => c.m));
		for (const m of was) if (!now.has(m)) (dropFrom(claimersOf, m, id), ownerSeeds.add(m));
		for (const m of now) (fx.add(m), !was.has(m) && addTo(claimersOf, m, id));
		ownerSeeds.add(id);
	};
	const addConsumers = (id: BlockId, out: Set<BlockId>): void => {
		out.add(id);
		addAll(out, listConsumers.get(id));
	};
	const invalidateBlock = (id: BlockId, ctx: FoldCtx, claimsBefore: Claim[] = []): void => {
		addConsumers(id, ctx.invalidated);
		for (const m of effects.get(id) ?? []) addConsumers(m, ctx.invalidated);
		for (const c of claimsBefore) addConsumers(c.m, ctx.invalidated);
	};

	// ── stream table ─────────────────────────────────────────────
	const boundsBy = newMap<BlockId, Map<string, { home: BlockId; n: unknown }>>();
	const segOf = (b: BlockId): [LiveRow, number] | undefined => {
		const at = streamIx.get(b);
		const row = at && rows.get(at.home);
		const k = row ? segmentOfCut(row, at.cut) : -1;
		return k < 0 ? undefined : [row!, k];
	};
	const streamOf = (b: BlockId): Stream | undefined => {
		const s = segOf(b);
		return s && streamOfSegment(s[0], s[1], b);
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
		put(rows, home, row);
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
			getOr(boundsBy, b.s, newMap).set(b.key, { home, n: b.n });
			named.add(b.s);
		}
	};
	const scanRow = (home: BlockId): LiveRow | undefined => {
		const text = recordOf(home)?.content;
		return text ? rowOf(scanText(home, text)) : undefined;
	};
	const removed = removedKeys(registry);
	const nobody = (s: BlockId): boolean => !blocks.has(s);
	const refreshDelims = (named: Iterable<BlockId>, homes: Set<BlockId>): void => {
		for (const s of named) {
			const rec = recordOf(s),
				gone = !rec && removed(s),
				by = boundsBy.get(s),
				addHome = (k: string | undefined) => {
					const h = k === undefined ? undefined : by?.get(k)?.home;
					if (h !== undefined) homes.add(h);
				};
			let best: string | undefined;
			if (rec || gone)
				for (const [key, b] of by ?? [])
					if ((gone || b.n === rec!.n) && (!best || byId(key, best) < 0)) best = key;
			const old = delim.get(s);
			if (old === best) {
				addHome(best);
				continue;
			}
			put(delim, s, best);
			addHome(old);
			addHome(best);
			if (rows.has(s) || placed.has(s)) homes.add(s);
		}
	};
	const emptyPlaced = (): Placed => ({ head: null, keys: [], blocks: [] });
	const placeHome = (home: BlockId, invalidated: Set<BlockId>): void => {
		const row = rows.get(home);
		const before = placed.get(home) ?? emptyPlaced();
		let now: Placed = emptyPlaced();
		if (row) {
			placeRow(row, delim, nobody);
			now = {
				head: row.head,
				keys: row.cuts.map((j) => row.bounds[j].key),
				blocks: row.heads
			};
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
		const sweep = (x: Placed, end: number, set: boolean) => {
			for (let k = from; k <= end; k++) {
				const blk = k === 0 ? x.head : x.blocks[k - 1];
				if (blk !== null) {
					if (set) streamIx.set(blk, { home, cut: k === 0 ? null : b[k - 1] });
					else if (streamIx.get(blk)?.home === home) streamIx.delete(blk);
					addConsumers(blk, invalidated);
				}
			}
		};
		sweep(before, a.length - q, false);
		sweep(now, b.length - q, true);
	};

	// ── claims ───────────────────────────────────────────────────
	const sameClaims = (x: readonly Claim[], y: readonly Claim[]): boolean =>
		x.length === y.length &&
		x.every((c, i) => c.m === y[i].m && cmpStamp(c.stamp, y[i].stamp) === 0);
	const claimsOf = (b: BlockId): Claim[] => {
		const s = segOf(b),
			items = s ? segmentClaims(s[0], s[1]) : [],
			implicit = recordOf(b)?.implicit;
		return implicit?.length ? [...implicit, ...items] : items;
	};
	const applyReclaims = (ctx: FoldCtx | null): void => {
		for (const b of reclaim) {
			const rec = recordOf(b);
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
		const type = recordOf(b)?.type;
		return roles && type !== undefined ? roles.of(type) : undefined;
	};
	const cellKind = (b: BlockId): string | undefined => rowKinds.get(recordOf(b)?.type ?? '');
	const columnsMemo = new WeakMap<object, Map<string, number> | null>();
	const columnsOf = (table: BlockId | null | undefined): Map<string, number> | null => {
		if (!table || !(bit(table) & K_TABLE)) return null;
		const data = recordOf(table)?.data;
		if (!data || typeof data !== 'object') return null;
		let index = columnsMemo.get(data);
		if (index === undefined) {
			const ids = listedColumns(data);
			columnsMemo.set(data, (index = ids && newMap(ids.map((id, i) => [id, i]))));
		}
		return index;
	};
	const cellData = (cell: BlockId) =>
		recordOf(cell)?.data as Record<string, unknown> | null | undefined;
	const columnOf = (cell: BlockId): string | undefined => {
		const c = cellData(cell)?.column;
		return isString(c) ? c : undefined;
	};
	const spanOf = (
		d: Record<string, unknown> | null | undefined,
		key: 'spanRows' | 'spanCols'
	): readonly string[] | undefined => {
		const a = d?.[key];
		return isArr(a) && a.length ? (a as readonly string[]) : undefined;
	};
	const spanList = (cell: BlockId, key: 'spanRows' | 'spanCols') => spanOf(cellData(cell), key);
	const cellHasSpan = (cell: BlockId): boolean => {
		if (spanCells.has(cell)) return true;
		const d = cellData(cell);
		return (d?.colspan as number) > 1 || (d?.rowspan as number) > 1;
	};
	const noteSpanCell = (id: BlockId): void => {
		const d = bit(id) & K_CELL ? cellData(id) : undefined;
		toggle(spanCells, id, !!(spanOf(d, 'spanRows') || spanOf(d, 'spanCols')));
	};
	const effectiveColOf = (cell: BlockId, index: Map<string, number> | null): string | undefined => {
		const col = columnOf(cell);
		return !index || col === undefined || index.has(col) || shells.has(cell)
			? col
			: (spanList(cell, 'spanCols')?.find((c) => index.has(c)) ?? col);
	};
	const bit = (id: BlockId) => kindBits.get(id) ?? 0;
	const tableFacts = (b: BlockId): string => {
		const data = cellData(b);
		if (!data || typeof data !== 'object') return '';
		const bits = bit(b),
			d = data as Record<string, unknown>;
		if (bits & K_TABLE) return JSON.stringify(listedColumns(data));
		if (!(bits & K_CELL)) return '';
		const col = columnOf(b) ?? '';
		return d.colspan || d.rowspan || d.spanRows || d.spanCols
			? `${col}|${JSON.stringify([d.colspan, d.rowspan, d.spanRows, d.spanCols])}`
			: col;
	};
	const rescue = (id: BlockId, deadParent: BlockId): BlockId | undefined => {
		const sr = bit(id) & K_CELL ? spanList(id, 'spanRows') : undefined,
			tbl = sr && placementOf(deadParent)?.parent;
		if (!isString(tbl) || !(bit(tbl) & K_TABLE)) return undefined;
		return sr!.find((r) => bit(r) & K_ROW && ownerOf(r) === r && placementOf(r)?.parent === tbl);
	};
	const cellRank = (row: BlockId, id: BlockId, rank: string): string | undefined => {
		const cell = cellKind(row);
		if (cell === undefined || recordOf(id)?.type !== cell) return undefined;
		const table = placementOf(row)?.parent;
		const index = columnsOf(table);
		if (!index) return undefined;
		const column = effectiveColOf(id, index);
		const at = column === undefined ? undefined : index.get(column);
		if (at === undefined && column !== undefined && shells.has(id))
			return unlistedCellKey(unlistedRank(column));
		return at === undefined ? LAST_CELL + rank : cellKey(at);
	};

	type Shown = { id: BlockId; kids: BlockId[] };
	type TableCtx =
		| BlockId
		| {
				columns: Map<string, number> | null;
				seen: Set<string>;
				best: Map<string, number>;
				merged: Set<string>;
		  }
		| null;
	const cellScore = (id: BlockId) => (cellHasContent(id) ? 2 : 0) + (cellHasSpan(id) ? 1 : 0);
	// A promotion, split/merge placeholder or withdrawn shell kept alive by a
	// peer's edit can collide with a restored merge source. Keep both visible.
	const cellFromSpan = (id: BlockId) =>
		id.startsWith('tp_') ||
		id.startsWith('tc_') ||
		shells.has(id) ||
		cellHasSpan(id) ||
		(displaysMap.get(id)?.size ?? 0) > 1 ||
		!!edgeOf(id)?.via ||
		(shells.size > 0 && recordOf(id)?.claims.some((c) => shells.has(c.m)));
	const runDissolve = (
		kids: Map<BlockId | null, ChildSlot[]>,
		roots: readonly BlockId[],
		rootLayout: boolean,
		prom?: Set<BlockId>
	): Set<BlockId> => {
		const out = newSet<BlockId>();
		const visit = (ids: readonly BlockId[], layout: boolean, ctx: TableCtx = null): Shown[] => {
			const shown: Shown[] = [];
			for (const id of ids) {
				const bits = bit(id),
					childIds = toIds(kids.get(id) ?? []);
				if (bits & K_TABLEISH) {
					const table = isString(ctx) ? ctx : null;
					let nextCtx: TableCtx = null;
					if (bits & K_TABLE) nextCtx = id;
					else if (bits & K_ROW && table !== null) {
						const columns = columnsOf(table),
							best = newMap<string, number>(),
							merged = newSet<string>();
						if (columns)
							for (const cid of childIds) {
								const c = effectiveColOf(cid, columns);
								if (c !== undefined && (columns.has(c) || shells.has(cid))) {
									const sc = cellScore(cid);
									if (sc > (best.get(c) ?? -1)) best.set(c, sc);
									if (cellFromSpan(cid)) merged.add(c);
								}
							}
						nextCtx = { columns, seen: newSet(), best, merged };
					}
					const sub = visit(childIds, false, nextCtx);
					let shows = false;
					let promoted = false;
					if (bits & K_TABLE) shows = sub.some((x) => bit(x.id) & K_ROW);
					else if (bits & K_ROW) shows = table !== null && sub.some((x) => bit(x.id) & K_CELL);
					else if (ctx && !isString(ctx)) {
						const col = ctx.columns ? effectiveColOf(id, ctx.columns) : undefined;
						if (col === undefined) shows = true;
						else if (ctx.columns!.has(col) || shells.has(id)) {
							if (!ctx.seen.has(col) && cellScore(id) === ctx.best.get(col))
								((shows = true), ctx.seen.add(col));
							else if (ctx.merged.has(col) && cellHasContent(id))
								((promoted = true), prom?.add(id));
						}
					}
					if (shows) shown.push({ id, kids: toIds(sub) });
					else if (!promoted) {
						out.add(id);
						for (const x of sub) if (!(bit(x.id) & K_TABLEISH)) shown.push(x);
					}
					continue;
				}
				const own = (bits & K_LAYOUT) !== 0;
				const sub = visit(childIds, own);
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
		return (visit(roots, rootLayout), out);
	};
	const dissolve = (kids: Map<BlockId | null, ChildSlot[]>, prom?: Set<BlockId>): Set<BlockId> =>
		runDissolve(kids, toIds(kids.get(null) ?? []), false, prom);
	const redissolve = (
		changed: Map<BlockId, [BlockId | null | undefined, BlockId | null | undefined]>,
		kinds: Iterable<BlockId>
	): Set<BlockId> => {
		const flips = newSet<BlockId>(),
			roots = newSet<BlockId>(),
			syncSet = (set: Set<BlockId>, has: boolean, x: BlockId) =>
				has !== set.has(x) && (toggle(set, x, has), flips.add(x)),
			sync = (x: BlockId, d: boolean, p: boolean) => (
				syncSet(dissolved, d, x),
				syncSet(promotedCells, p, x)
			),
			climb = (b: BlockId | null | undefined): void => {
				let top: BlockId | undefined;
				for (let x = b; isString(x) && bit(x); x = slots0.get(x)?.parent) top = x;
				if (top !== undefined) roots.add(top);
			};
		for (const [id, [from, to]] of changed) (climb(id), climb(from), climb(to));
		for (const id of kinds) {
			climb(id);
			climb(slots0.get(id)?.parent);
			for (const k of kids0.get(id) ?? []) climb(k.id);
			if (!bit(id)) sync(id, false, false);
		}
		for (const root of roots) {
			const s = slots0.get(root);
			if (!s) continue;
			const nodes: BlockId[] = [],
				stack = [root],
				prom = newSet<BlockId>();
			for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
				nodes.push(x);
				for (const k of kids0.get(x) ?? []) stack.push(k.id);
			}
			const out = runDissolve(
				kids0,
				[root],
				s.parent !== null && !!(bit(s.parent) & K_LAYOUT),
				prom
			);
			for (const x of nodes) sync(x, out.has(x), prom.has(x));
		}
		for (const id of changed.keys()) if (!slots0.has(id)) sync(id, false, false);
		return flips;
	};

	// ── placements and children index ────────────────────────────
	const kept = engineOps(Y).isKeptReplaced;
	let orderCache: DocOrder | null = null;
	const sepClockOf = (c: number, k: number): number => {
		const store = storeOf(doc),
			arr = store.clients.get(c);
		let at = k - 1;
		while (arr?.length && at >= arr[0]!.id.clock && at < store.getClock(c)) {
			const it = store.getItem({ client: c, clock: at }) as {
				id: { clock: number };
				content?: { key?: unknown };
			};
			if (!isString(it?.content?.key)) break;
			at = it.id.clock - 1;
		}
		return at;
	};
	const cellStreamOf = (
		x: BlockId,
		separator?: (client: number, clock: number, claimClock: number) => void
	) => {
		const s = streamOf(x),
			cs = s && isCell(x) ? claimersOf.get(x) : undefined;
		if (!cs?.size) return s;
		// A deleted destination has no winning claim. Its separator must
		// disappear too when the source becomes visible again.
		const win = topOf.get(x)?.stamp,
			lose = newMap<number, Map<number, number>>();
		let left = 0;
		for (const h of cs)
			for (const c of recordOf(h)?.claims ?? []) {
				const { c: cc, k: ck } = c.stamp;
				if (c.m === x && (cc !== win?.c || ck !== win?.k)) {
					const sk = sepClockOf(cc, ck),
						ks = getOr(lose, cc, newMap<number, number>);
					if (!ks.has(sk)) (ks.set(sk, ck), left++);
				}
			}
		if (!left) return s;
		const { start, end, inert } = s!,
			inertSet = newSet(inert),
			extra: number[] = [];
		let at = 0;
		for (let it = firstItem<TextItem>(s!.text); it && at < end && left; it = it.right) {
			if (it.deleted || !it.countable) continue;
			const len = it.length,
				str = at + len > start ? it.content.str : null,
				{ client, clock } = it.id,
				need = isString(str) ? lose.get(client) : undefined;
			if (need)
				for (let i = max(0, start - at); i < len && at + i < end; i++) {
					if (inertSet.has(at + i) || str![i] !== '\n') continue;
					const k = clock + i,
						ck = need.get(k);
					if (ck !== undefined)
						(need.delete(k), left--, extra.push(at + i), separator?.(client, k, ck));
				}
			at += len;
		}
		return extra.length ? { ...s!, inert: [...inert, ...extra].sort((a, b) => a - b) } : s;
	};
	const hasKind = (k: 'childless' | 'island' | 'container' | 'line') => (b: BlockId) =>
		!!kindOf(b)?.[k];
	const shedsBase = (owner: BlockId, child: BlockId) => {
		const k = kindOf(owner);
		const only = k?.layout ?? k?.table ?? cellKind(owner);
		return only !== undefined && recordOf(child)?.type !== only;
	};
	const ownShim: DisplayOwnership = {
		ownerOf,
		cell: isCell,
		hidden: (b) => ownerOf(b) !== b || dissolved.has(b),
		childless: hasKind('childless'),
		island: hasKind('island'),
		container: hasKind('container'),
		lined: hasKind('line'),
		passes: (b) => dissolved.has(b),
		sheds: (owner, child) =>
			shedsBase(owner, child) || (!!(bit(owner) & K_ROW) && promotedCells.has(child)),
		slotRank: cellRank,
		rescue,
		top,
		claimIndex: (holder, m) => recordOf(holder)?.claims.findIndex((c) => c.m === m) ?? -1,
		streamOf: (id) => cellStreamOf(id),
		cellSeparators: cellStreamOf,
		streamsIn,
		streamAt,
		display: (b) => displayOf(b, blocks, ownShim)
	};
	const own0: DisplayOwnership = {
		...ownShim,
		hidden: (b) => ownerOf(b) !== b,
		passes: () => false,
		sheds: shedsBase
	};
	const noteKind = (id: BlockId): void => {
		const old = bit(id),
			type = recordOf(id)?.type;
		let bits = 0;
		if (type !== undefined) {
			const k = roles?.of(type);
			if (k?.layout !== undefined) {
				bits |= K_LAYOUT;
				if (!itemKinds.has(k.layout)) placementFull = true;
			}
			if (itemKinds.has(type)) bits |= K_ITEM;
			if (k?.table !== undefined) {
				bits |= K_TABLE;
				if (rowKinds.get(k.table) !== roles!.of(k.table).child) placementFull = true;
			}
			if (rowKinds.has(type)) bits |= K_ROW;
			if (cellKinds.has(type)) bits |= K_CELL;
			if (k?.line !== undefined && !lineKinds.has(k.line)) placementFull = true;
		}
		specialBlocks += +!!bits - +!!old;
		put(kindBits, id, bits || undefined);
		if (bits & K_CELL) noteSpanCell(id);
		else (cellFilled.delete(id), spanCells.delete(id));
		if (layoutMode !== specialBlocks > 0) placementFull = true;
	};
	const slotIn = (own: DisplayOwnership, id: BlockId): Slot | undefined => {
		const pl = placementOf(id);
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
	const childSlot = (id: BlockId, { rank, reset }: Slot): ChildSlot =>
		reset === undefined ? { id, rank } : { id, rank, reset };
	const dropSlot = (l: ChildSlot[], id: BlockId, rank: string): void => {
		const at = seek(l, { id, rank });
		if (l[at]?.id === id) l.splice(at, 1);
	};
	const addSlot = (l: ChildSlot[], slot: ChildSlot): void => {
		l.splice(seek(l, slot), 0, slot);
	};
	const buildKids = (
		own: DisplayOwnership
	): [Map<BlockId | null, ChildSlot[]>, Map<BlockId, Slot>] => {
		const kids = newMap<BlockId | null, ChildSlot[]>();
		const at = newMap<BlockId, Slot>();
		for (const id of placementsMap.keys()) {
			const s = slotIn(own, id);
			if (!s) continue;
			at.set(id, s);
			getOr(kids, s.parent, newArr).push(childSlot(id, s));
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
		const changed = newMap<BlockId, [BlockId | null | undefined, BlockId | null | undefined]>();
		const copies = newMap<BlockId | null, ChildSlot[]>();
		const rem = newMap<BlockId | null, [BlockId, string][]>();
		const ins = newMap<BlockId | null, ChildSlot[]>();
		const list = (p: BlockId | null): ChildSlot[] =>
			getOr(copies, p, () => [...(kids.get(p) ?? [])]);
		for (const id of affected) {
			const old = slotMap.get(id),
				next = slotIn(own, id);
			if (old?.parent === next?.parent && old?.rank === next?.rank && old?.reset === next?.reset)
				continue;
			if (old) getOr(rem, old.parent, newArr).push([id, old.rank]);
			if (next) {
				getOr(ins, next.parent, newArr).push(childSlot(id, next));
				slotMap.set(id, next);
			} else {
				slotMap.delete(id);
				if (kids === kidsMap) leftLists.add(id);
			}
			changed.set(id, [old?.parent, next?.parent]);
		}
		for (const [p, drops] of rem) {
			const l = list(p);
			if (drops.length <= 8) for (const [id, rank] of drops) dropSlot(l, id, rank);
			else {
				const s = newSet(drops.map(([id]) => id));
				copies.set(
					p,
					l.filter((x) => !s.has(x.id))
				);
			}
		}
		for (const [p, added] of ins) {
			const l = list(p);
			if (added.length <= 8) for (const slot of added) addSlot(l, slot);
			else (l.push(...added), l.sort(bySlot));
		}
		for (const [p, l] of copies) {
			put(kids, p, l.length ? l : undefined);
			if (kids === kidsMap) dirtyLists.add(p);
		}
		return changed;
	};
	const reach = (seeds: Iterable<BlockId>): Set<BlockId> => {
		const out = newSet<BlockId>();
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
		toggle(
			following,
			id,
			slot !== undefined &&
				(slot.reset !== undefined ||
					(slot.parent !== null && kindOf(slot.parent)?.line !== undefined) ||
					lineKinds.has(recordOf(id)?.type ?? ''))
		);
	};

	// ── edges, keys and acceptance ───────────────────────────────
	let slotsRead = false;
	let collected: Slots | null = null;
	let collectedAt = -1;
	const loadSlots = (found: Map<BlockId, SlotRef[]>): void => {
		slotsByBlock.clear();
		for (const [b, refs] of found) slotsByBlock.set(b, refs);
		slotsRead = true;
	};
	const readSlots = (): void => {
		collected = collectSlots(doc, registryOwners(registry, kept));
		collectedAt = seqEpoch;
		loadSlots(collected.slots);
	};
	const putSlot = (b: BlockId, u: Unit, ref: SlotRef | null): void => {
		const list = (slotsByBlock.get(b) ?? []).filter((x) => !sameUnit(x, u));
		if (ref) list.push(ref);
		put(slotsByBlock, b, list.length ? list : undefined);
	};
	const slotOf = (b: BlockId, c: number) => slotOwner(registry, kept, b, c);
	const nodeOwner = (node: EngineNode) => ownerOfNode(registry, kept, node);
	const homeFor = (id: BlockId) => (
		!slotsRead && readSlots(),
		homeOf(registry, kept, slotsByBlock, id)
	);
	const homeOfBlock = (id: BlockId) => recordOf(id)?.home ?? homeFor(id);
	const reslot = (node: EngineNode): void => {
		if (!slotsRead) return;
		const owner = nodeOwner(node);
		for (let it = firstItem<SeqItem>(node); it !== null; it = it.right)
			for (const { value, unit, via } of positionsOfItem(doc, it)) {
				if (via !== null) continue;
				const b = (value as BlockSlot).b;
				putSlot(b, unit, owner === undefined ? null : { parent: owner, ...unit });
				for (const id of newSet([b, slotOf(b, unit.c)])) {
					const rec = recordOf(id);
					if (rec) rec.home = homeFor(id);
					placementSeeds.add(id);
				}
			}
	};
	let known: Map<SlotRef, SeqItem> | null = null;
	const candidatesFor = (id: BlockId): Edge[] => {
		const home = homeOfBlock(id);
		return home ? candidatesOf(doc, registry, kept, home, known?.get(home)) : [];
	};
	const edgeParent = (id: BlockId): BlockId | null | undefined => {
		const home = homeOfBlock(id);
		return home ? edgeParentOf(doc, registry, kept, home) : undefined;
	};
	const rawList = (parent: BlockId | null): ChildSlot[] =>
		getOr(rawOrder, parent, newArr<ChildSlot>);
	let placedEpoch = 0;
	let keyed = true;
	const setPlacement = (id: BlockId, pl: ResolvedPlacement | undefined): void => {
		debug.placements++;
		placedEpoch++;
		const old = placementOf(id);
		if (keyed && old) {
			const l = rawList(old.parent);
			dropSlot(l, id, old.rank);
			if (!l.length) rawOrder.delete(old.parent);
		}
		put(placementsMap, id, pl);
		if (pl && keyed) addSlot(rawList(pl.parent), { id, rank: pl.rank });
	};
	const leftKey = (id: BlockId, edge: Edge, place: (b: BlockId) => void): string | undefined => {
		for (const e of slotsBefore(doc, edge, homeOfBlock(id)!)) {
			const b = slotOf((e.value as { b: BlockId }).b, e.unit.c);
			if (b === id) continue;
			const h = homeOfBlock(b);
			if (!h || !sameUnit(h, e.unit)) continue;
			place(b);
			const pl = placementOf(b);
			if (pl && pl.parent === edge.parent && !rejected.has(b) && edgeOf(b)?.via === e.via)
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
	const stamped = (ids: Iterable<BlockId>) =>
		[...ids].map((x) => ({ id: x, stamp: edgeOf(x)?.stamp ?? NO_SLOT })).sort(byTail);
	const tailKey = (id: BlockId, stamp: SlotStamp): string => {
		const tail = stamped(rejected).filter((x) => x.id !== id);
		const list = rawOrder.get(null) ?? [];
		const me = { id, stamp };
		let at = 0;
		while (at < tail.length && byTail(tail[at]!, me) < 0) at++;
		const prev =
			at > 0 ? placementOf(tail[at - 1]!.id)?.rank : list[list.length - tail.length - 1]?.rank;
		return keyBetween(prev, at < tail.length ? placementOf(tail[at]!.id)?.rank : undefined);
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
	const edgeAt = (cands: Edge[], now: Edge | null | undefined) =>
		now ? cands.findIndex((c) => sameEdge(c, now)) : -1;
	const admits = (id: BlockId, edge: Edge): BlockId | null | false => {
		const parent = edge.parent;
		if (parent === undefined || (parent !== null && !blocks.has(parent))) return false;
		const cycle = cycleThrough(placementsMap, ownerOf, id, parent);
		if (!cycle) return null;
		let min = id,
			minStamp = edge.stamp;
		for (const m of cycle) {
			const e = m === id ? edge : edgeOf(m);
			if (m !== id && e && cmpSlotStamp(e.stamp, minStamp) < 0) [min, minStamp] = [m, e.stamp];
		}
		return min === id ? false : min;
	};
	const settle = (id: BlockId, place: (b: BlockId) => void, from = 0): BlockId[] => {
		const changed = [id];
		const cands = candidatesFor(id);
		for (let n = from; n < cands.length; n++) {
			const edge = cands[n]!;
			const rank = keyed ? keyFor(id, edge, place) : '';
			const drop = admits(id, edge);
			if (drop === false) continue;
			edges.set(id, edge);
			rejected.delete(id);
			toggle(fallen, id, n > 0);
			setPlacement(id, { parent: edge.parent as BlockId | null, rank });
			if (drop !== null)
				changed.push(...settle(drop, NOOP, edgeAt(candidatesFor(drop), edgeOf(drop)) + 1));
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
				const cands = candidatesFor(id),
					at = rejected.has(id) ? -1 : edgeAt(cands, edgeOf(id));
				if (!cands.slice(0, at < 0 ? cands.length : at).some((c) => admits(id, c) !== false))
					continue;
				addAll(moved, settle(id, NOOP));
				changed = true;
			}
			if (!changed) break;
		}
	};
	const rebuildPlacements = (): void => {
		placementFull = false;
		clearAll(placementSeeds, stateSeeds, ownerChanged);
		const declared = roles?.declared();
		itemKinds = newSet(declared?.items);
		lineKinds = newSet(declared?.lines);
		rowKinds = newMap(declared?.rows);
		if (roles)
			for (const { type } of blocks.values()) {
				const k = roles.of(type);
				if (k.layout !== undefined) itemKinds.add(k.layout);
				if (k.line !== undefined) lineKinds.add(k.line);
				if (k.table !== undefined) rowKinds.set(k.table, roles.of(k.table).child);
			}
		cellKinds = newSet(rowKinds.values());
		kindBits.clear();
		specialBlocks = 0;
		for (const b of blocks.keys()) noteKind(b);
		queueSpans();
		// A reader may already have cached runs before table roles were
		// adopted. Re-fold the holders as well as their claimed sources.
		for (const [x, { claimer }] of topOf) {
			ownerSeeds.add(x);
			dirty.add(claimer);
		}
		for (const id of cache.keys()) if (bit(id) & K_CELL) (dirty.add(id), candidates.add(id));
		settleAndOwn(shells, null);
		for (const id of kindBits.keys()) syncCellFilled(id);
		placementFull = false;
		const {
			slots: found,
			items,
			places
		} = collected && collectedAt === seqEpoch ? collected : collectSlots(doc, blocks.values());
		collected = null;
		loadSlots(found);
		clearAll(placementsMap, edges, rawOrder, fallen, rejected);
		[keyed, known] = [false, items];
		for (const id of blocks.keys()) settle(id, NOOP);
		if (fallen.size + rejected.size > 0) retryFallen(newSet());
		[keyed, known] = [true, null];
		for (const [owner, list] of places)
			for (const e of list) {
				const b = slotOf((e.value as BlockSlot).b, e.unit.c);
				const pl = placementOf(b);
				const h = recordOf(b)?.home;
				if (
					pl?.parent !== owner ||
					rejected.has(b) ||
					!h ||
					!sameUnit(h, e.unit) ||
					edgeOf(b)?.via !== e.via
				)
					continue;
				const l = rawList(owner);
				pl.rank = denseKey(l.length);
				l.push({ id: b, rank: pl.rank });
			}
		const tail = stamped(rejected);
		rejected.clear();
		for (const { id } of tail) reject(id, edgeOf(id) ?? null);
		layoutMode = specialBlocks > 0;
		dissolved = newSet();
		promotedCells = newSet();
		[kids0, slots0] = buildKids(own0);
		if (layoutMode) {
			dissolved = dissolve(kids0, promotedCells);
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
		const moved = newSet<BlockId>();
		const seeds = newSet(placementSeeds);
		const done = newSet<BlockId>();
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
			const old = edgeOf(id);
			if (
				topEdge &&
				old &&
				!rejected.has(id) &&
				!fallen.has(id) &&
				placementsMap.has(id) &&
				sameEdge(topEdge, old)
			)
				return;
			addAll(moved, settle(id, place));
		};
		for (const id of seeds) place(id);
		for (const o of ownerChanged)
			for (const c of [...(rawOrder.get(o) ?? [])]) {
				const edge = edgeOf(c.id);
				if (
					edge &&
					!rejected.has(c.id) &&
					edge.parent !== undefined &&
					cycleThrough(placementsMap, ownerOf, c.id, edge.parent)
				)
					addAll(moved, settle(c.id, NOOP));
			}
		if (rejected.size + fallen.size > 0 && (moved.size > 0 || ownerChanged.size > 0))
			retryFallen(moved);
		const seeds2 = newSet([...moved, ...stateSeeds, ...ownerChanged]);
		for (const o of ownerChanged) syncCellFilled(o);
		const kinds = [...stateSeeds];
		if (seeds2.size) for (const id of spanCells) (seeds2.add(id), kinds.push(id));
		clearAll(placementSeeds, stateSeeds, ownerChanged);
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
		const stored = recordOf(id)?.type ?? 'unknown';
		const slot = slots.get(id);
		if (!roles || !slot) return stored;
		const ro = roles.of;
		const { parent: under, reset } = slot;
		const line = under === null || !lineKinds.size ? undefined : kindOf(under)?.line;
		if (line !== undefined) return line;
		const lined = lineKinds.has(stored);
		const from = reset === undefined ? undefined : (recordOf(reset)?.type ?? null);
		const plain = ro(null).child;
		if (!lined && (from === undefined || stored !== ro(from).child)) {
			if (stored === plain && under !== null) {
				const { container, child } = ro(typeOf(under));
				if (container && ro(child).rendersContent) return child;
			}
			return stored;
		}
		if (!lined && isString(from) && ro(from).container)
			for (let u = under; u !== null; u = slots.get(u)?.parent ?? null) {
				const t = ro(typeOf(u));
				if (t.container && t.child === stored && stored !== plain) return stored;
			}
		const kind = ro(under === null ? null : typeOf(under)).child;
		return ro(kind).rendersContent || !ro(stored).rendersContent ? kind : lined ? plain : stored;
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
		const keyDeleted = derived ? (recordOf(baseIdOf(id))?.deleted ?? true) : false;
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
		const rec = recordOf(id),
			was = shells.has(id);
		toggle(shells, id, !isIncarnationId(id) && !!rec && !rec.deleted && hasWithdrawMark(rec.node));
		if (was !== shells.has(id) && rec && cellKinds.has(rec.type)) stateSeeds.add(id);
	};
	const updateBlockRec = (id: BlockId): void => {
		const old = recordOf(id);
		const node = nodeAt(id);
		if (!isNodeLike(node)) blocks.delete(id);
		else {
			const rec = buildRec(id, node);
			if (rec.deleted && !isIncarnationId(id)) tombstones.add(rec);
			blocks.set(id, rec);
			rec.claims = claimsOf(id);
			reclaim.add(id);
		}
		const rec = recordOf(id);
		if (old?.node !== rec?.node) {
			if (old) reslot(old.node);
			if (rec) reslot(rec.node);
		}
		if (old?.type !== rec?.type) {
			noteKind(id);
			if (!old || !rec || !roles || !sameShape(roles, old.type, rec.type)) stateSeeds.add(id);
		}
		noteShell(id);
		noteSpanCell(id);
		if (bit(id) & K_TABLE || (bit(id) & K_ROW && old?.deleted !== rec?.deleted)) queueSpans();
		noteClaims(id, old?.claims ?? [], rec?.claims ?? []);
		placementSeeds.add(id);
		if (!old !== !rec) {
			stateSeeds.add(id);
			for (const c of rawOrder.get(id) ?? []) placementSeeds.add(c.id);
		}
	};
	const syncIncarnations = (id: BlockId): string[] => {
		if (isIncarnationId(id)) return [];
		const before = incarnations.get(id) ?? [];
		const now = incarnationsOf(registry, id, kept).map((x) => x.id);
		put(incarnations, id, now.length ? now : undefined);
		const all = [...newSet([...before, ...now])];
		for (const v of all) updateBlockRec(v);
		return all;
	};

	// ── run cache ────────────────────────────────────────────────
	const rangeStats: RangeReadStats = { items: 0, markers: 0 };
	const internMap = newMap<string, unknown>();
	const debug: RunViewDebug & {
		folds: number;
		foldedPairs: number;
		foldedStructs: number;
		placements: number;
	} = {
		recomputes: 0,
		recomputed: newSet<BlockId>(),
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
		const deps: Deps = { texts: newSet(), lists: newSet([b]) };
		const segs =
			displayOf(b, blocks, ownShim, (x, home) => {
				deps.lists.add(x);
				if (home !== undefined) deps.texts.add(home);
				for (const c of recordOf(x)?.claims ?? []) deps.lists.add(c.m);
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
		if (!old) return freeze(fresh.map((r) => freeze(r)));
		let s = 0;
		const n = min(old.length, fresh.length);
		while (s < n && runEquals(old[s], fresh[s])) s++;
		if (s === old.length && s === fresh.length) return old;
		let eo = old.length - 1;
		let ef = fresh.length - 1;
		while (eo >= s && ef >= s && runEquals(old[eo], fresh[ef])) (eo--, ef--);
		return freeze(
			old.slice(0, s).concat(
				fresh.slice(s, ef + 1).map((r) => freeze(r)),
				old.slice(eo + 1)
			)
		);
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
	const textEdits = (): TextEdits => ({ edits: [], scan: false, opaque: false });
	const NO_EDITS: TextEdits = freeze(textEdits()) as TextEdits;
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
		const texts = newMap<EngineNode, TextEdits>();
		const seqs = newMap<EngineNode, SeqChange>();
		const rehome = newSet<BlockId>();
		let structs = 0;
		const seqOf = (node: EngineNode): SeqChange =>
			getOr(seqs, node, () => ({ blocks: newSet(), data: false }));
		const note = (s: StoreStruct): void => {
			if (pairs && isNodeLike(s.parent)) getOr(pairs, s.parent, newSet).add(s.parentSub);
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
				e.blocks.add(slotOf(value.b, c));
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
					const e = getOr(texts, parent, textEdits);
					if (s.countable !== true) e.opaque = true;
					else if (holdsBoundary(s, a, b)) e.scan = true;
					else e.edits.push({ item: s as RowItem, n: n < 0 ? a - b : b - a });
					return;
				}
				const e = seqOf(parent),
					owner = nodeOwner(parent),
					inserted = kind > 1 ? null : n > 0;
				if (isRecord(it)) {
					const ids = it.content.ids!;
					for (let j = 0; j < ids.length; j += 3)
						for (let m = 0; m < ids[j + 2]!; m++) {
							const c = ids[j]!,
								clock = ids[j + 1]! + m,
								u = unitOf(doc, { c, k: clock });
							if (u) noteUnit(e, owner, u.value, c, clock, null);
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
		const t = getOr(ctx.texts, id, () => ({ ...textEdits(), seen: newSet<TextEdits>() }));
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
		for (const x of facets) f |= x === ENTRY_FACET ? 33 : (FACET_BITS[facetOf(x)] ?? 0);
		const addParent = () => {
			const p = shells.size ? edgeParent(id) : undefined;
			if (isString(p)) ctx.parents.add(p);
		};
		addParent();
		if (f & 3) {
			const old = recordOf(id),
				claimsBefore = old?.claims,
				typeBefore = old?.type;
			const markTable = (b: BlockId) => (
				(ctx.table = true),
				ctx.named.add(b),
				noteText(ctx, b, null)
			);
			updateBlockRec(id);
			if (typeBefore !== undefined && recordOf(id)?.type !== typeBefore) retyped = true;
			if (f & 1 || facets.has(NONCE) || facets.has(CONTENT_ATTR)) markTable(id);
			for (const v of syncIncarnations(id)) (markTable(v), invalidateBlock(v, ctx));
			invalidateBlock(id, ctx, claimsBefore);
		} else {
			if (!blocks.has(id)) updateBlockRec(id);
			const rec = recordOf(id);
			if (rec && (f & 4 || (f & 16 && editsOf.seqs.get(rec.node)?.data))) {
				const was = rec.type;
				const facts = tableFacts(id);
				rec.type = typeAttr(rec.node);
				rec.data = readData(rec.node);
				if (rec.type !== was) {
					retyped = true;
					noteKind(id);
				} else noteSpanCell(id);
				if (tableFacts(id) !== facts || (roles && !sameShape(roles, was, rec.type))) {
					stateSeeds.add(id);
					if (bit(id) & K_TABLE) queueSpans();
					ownerSeeds.add(id);
				}
			}
		}
		addParent();
		if (f & 8) for (const e of edits) noteText(ctx, id, e);
		return (f & 32) !== 0;
	};
	const foldTexts = (ctx: FoldCtx): void => {
		const homes = newSet<BlockId>();
		const gapsOf = newMap<BlockId, number[] | null>();
		for (const [home, t] of ctx.texts) {
			const text = recordOf(home)?.content,
				row = rows.get(home),
				scanGaps = (r: LiveRow, shift: boolean): number[] | null => {
					const out: number[] = [];
					for (const e of t.edits) {
						const gap = gapOfItem(r, e.item);
						if (gap < 0 || (shift && !shiftGap(r, gap, e.n))) return null;
						out.push(gap);
					}
					return out;
				};
			let gaps = !t.scan && row && text && row.text === text ? scanGaps(row, true) : null;
			if (gaps && rowLength(row!) !== sequenceLength(text!)) gaps = null;
			if (!gaps) {
				const next = scanRow(home);
				const same = next && row && next.key === row.key;
				if (same) [next.cuts, next.heads, next.head] = [row.cuts, row.heads, row.head];
				setRow(home, next, ctx.named);
				if (!same) homes.add(home);
				gaps = next ? scanGaps(next, false) : [];
			}
			gapsOf.set(home, t.opaque ? null : gaps);
		}
		refreshDelims(ctx.named, homes);
		if (homes.size) ctx.table = true;
		for (const home of homes) placeHome(home, ctx.invalidated);
		// Reading an edited gap can resolve nested cell claims before
		// the end of this fold. Keep their invalidation in the same report.
		if (gapsOf.size && ownerSeeds.size) ensureOwners(ctx);
		for (const [home, gaps] of gapsOf) {
			if (!gaps) {
				addAll(ctx.invalidated, textConsumers.get(home));
				continue;
			}
			const row = rows.get(home);
			if (!row) continue;
			for (const gap of gaps) {
				const b = headOf(row, segmentOfGap(row, gap));
				const owner = b === null ? DEAD : ownerOf(b);
				if (isString(owner)) ctx.invalidated.add(owner);
			}
		}
	};
	const streamHolds = (id: BlockId): boolean => {
		const st = cellStreamOf(id);
		return st !== undefined && st.end - st.start > st.inert.length;
	};
	const holdsUnit = (id: BlockId): boolean =>
		streamHolds(id) || (incarnations.get(id)?.some(streamHolds) ?? false);
	const cellHasContent = (id: BlockId): boolean => {
		ensureOwners();
		if (holdsUnit(id)) return true;
		const ds = displaysMap.get(id);
		if (!ds || ds.size < 2) return false;
		for (const d of ds) if (d !== id && holdsUnit(d)) return true;
		return false;
	};
	const hasDupCol = (id: BlockId): boolean => {
		const p = slots0.get(id)?.parent;
		if (!isString(p) || !(bit(p) & K_ROW)) return false;
		const t = slots0.get(p)?.parent;
		const cols = columnsOf(t);
		const col = effectiveColOf(id, cols);
		if (col === undefined) return false;
		for (const k of kids0.get(p) ?? [])
			if (k.id !== id && effectiveColOf(k.id, cols) === col) return true;
		return false;
	};
	const syncCellFilled = (id: BlockId): void => {
		if (!(bit(id) & K_CELL)) return;
		const has = cellHasContent(id);
		if (has !== cellFilled.has(id)) {
			toggle(cellFilled, id, has);
			if (hasDupCol(id)) stateSeeds.add(id);
		}
	};
	const shellHolds = (id: BlockId): boolean =>
		holdsUnit(id) || !!recordOf(id)?.claims.some((c) => !recordOf(c.m)?.home && holdsUnit(c.m));
	const settleShells = (affected: Iterable<BlockId>, ctx: FoldCtx | null): boolean => {
		if (!shells.size) return false;
		const dirtyShell = (id: BlockId) =>
			shells.has(id) && (recordOf(id)?.deleted !== false || !shellHolds(id));
		let quiet = true;
		outer: for (const x of affected) {
			const id = baseIdOf(x);
			if (
				dirtyShell(id) ||
				(spanCells.size && bit(id) & K_TABLEISH) ||
				recordOf(id)?.claims.length
			) {
				quiet = false;
				break;
			}
			for (const h of claimers(id))
				if (dirtyShell(h)) {
					quiet = false;
					break outer;
				}
		}
		if (quiet) return false;
		const alive = newSet<BlockId>(),
			up: BlockId[] = [],
			hold = (id: BlockId) => !alive.has(id) && (alive.add(id), up.push(id));
		for (const id of shells) if (shellHolds(id)) hold(id);
		for (const s of shells) {
			const node = alive.has(s) ? undefined : recordOf(s)?.node;
			if (!node) continue;
			for (let it = firstItem<SeqItem>(node); it && !alive.has(s); it = it.right)
				for (const e of positionsOfItem(doc, it)) {
					const b = slotOf((e.value as BlockSlot).b, e.unit.c),
						rec = recordOf(b);
					if (rec && !rec.deleted && !shells.has(b) && edgeParent(b) === s) {
						hold(s);
						break;
					}
				}
		}
		for (let id = up.pop(); id !== undefined; id = up.pop()) {
			const p = edgeParent(id);
			if (isString(p) && shells.has(p)) hold(p);
		}
		let flipped = false;
		for (const id of shells) {
			const rec = recordOf(id)!,
				del = !alive.has(id) || (inactive(rec) && !(isCell(id) && claimed(id)));
			if (rec.deleted === del) continue;
			setDeleted(rec, del, ctx);
			flipped = true;
		}
		return flipped;
	};
	const settleAndOwn = (affected: Iterable<BlockId>, ctx: FoldCtx | null): void => {
		const c = ctx ?? undefined;
		ensureOwners(c);
		for (
			let list: Iterable<BlockId> = affected, n = 0;
			n <= shells.size && settleShells(list, ctx);
			n++
		)
			(ensureOwners(c), (list = shells));
	};

	const locate = (type: EngineNode, sub: string | null): [BlockId, string, boolean] | null => {
		if (type === registry) return isString(sub) ? [sub, ENTRY_FACET, false] : null;
		let below: EngineNode | null = null;
		for (let cur = type; ; ) {
			const it = cur._item;
			const parent = it?.parent as EngineNode | undefined;
			if (parent === registry) {
				let id = it!.parentSub;
				if (!isString(id)) return null;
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
		const touched = newMap<BlockId, Set<string>>();
		const edits = newMap<BlockId, (TextEdits | null)[]>();
		let derived = changed.has(dataRoot);
		debug.folds++;
		for (const [type, subs] of changed) {
			debug.foldedPairs += subs.size;
			for (const sub of subs) {
				const hit = locate(type as EngineNode, sub);
				if (!hit) continue;
				const [id, facet, seq] = hit;
				getOr(touched, id, newSet).add(facet);
				if (facet === CONTENT)
					getOr(edits, id, newArr).push(
						seq ? (editsOf.texts.get(type as EngineNode) ?? NO_EDITS) : null
					);
			}
		}
		const ctx: FoldCtx = {
			invalidated: newSet(),
			texts: newMap(),
			named: newSet(),
			table: false,
			parents: newSet()
		};
		for (const [node, ch] of editsOf.seqs) {
			seqEpoch++;
			for (const b of ch.blocks) {
				placementSeeds.add(b);
				if (spanCells.has(b)) ownerSeeds.add(b);
			}
			if (ch.blocks.size || ch.data) derived = true;
			const owner = nodeOwner(node);
			if (isString(owner)) {
				const facets = getOr(touched, owner, newSet);
				facets.add(SEQ_FACET);
				if (ch.data) facets.add(DATA_SEQ_FACET);
			}
		}
		for (const b of editsOf.rehome)
			for (const id of [b, ...(incarnations.get(b) ?? [])]) {
				const rec = recordOf(id);
				if (!rec) continue;
				const home = homeFor(id);
				if (home?.c !== rec.home?.c || home?.k !== rec.home?.k) placementSeeds.add(id);
				rec.home = home;
			}
		for (const [id, facets] of touched)
			if (foldBlock(id, facets, edits.get(id) ?? [], ctx, editsOf)) derived = true;
		foldTexts(ctx);
		if (reclaim.size) applyReclaims(ctx);
		settleAndOwn(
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
		if (reporting) (addAll(candidates, touched.keys()), addAll(candidates, ctx.invalidated));
		for (const f of frames)
			for (const [id, facets] of touched) addAll(getOr(f.touched, id, newSet), facets);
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
		const pairs = newMap<EngineNode, Set<string | null>>();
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
		fold(tr.changed ?? newMap(), makeEditIndex(tr.log ?? [], cursor));
	};

	// ── change report ────────────────────────────────────────────
	const docData = (): Record<string, unknown> => cloneJsonSafe(readData(dataRoot) ?? {});
	let dataChanged = false;
	const itemsOf = (id: BlockId): ContentItem[] => runs(id).map((r) => ({ ...r }));
	const projectBlock = (id: BlockId): ProjectedBlock => ({
		id,
		type: typeOf(id),
		data: dataOf(recordOf(id)!),
		content: itemsOf(id),
		children: (kidsMap.get(id) ?? []).map((k) => projectBlock(k.id))
	});

	let published: Published | null = null;
	const reportSubs = newSet<(r: IndexReport, origin: unknown, local: boolean) => void>();

	const ready = (): void => (syncAll(), ensurePlacements());
	const pubNode = (id: BlockId, parent: BlockId | null, index: number) => ({
		parent,
		index,
		type: typeOf(id),
		data: recordOf(id)!.data,
		runs: runs(id)
	});
	const reachable = (prev?: Published['nodes']): Published => {
		ensurePlacements();
		const nodes: Published['nodes'] = newMap();
		const orderMap: Published['order'] = newMap();
		const stack: (BlockId | null)[] = [null];
		for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
			const ks = kidsMap.get(parent) ?? [];
			if (!ks.length) continue;
			orderMap.set(parent, freeze(toIds(ks)));
			for (let i = ks.length - 1; i >= 0; i--) stack.push(ks[i].id);
			ks.forEach(({ id }, index) => {
				const old = prev?.get(id);
				nodes.set(id, old ? { ...old, parent, index } : pubNode(id, parent, index));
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
		const shown = (x: BlockId | null): boolean => {
			for (; x !== null; x = slots.get(x)?.parent ?? null) if (!slots.has(x)) return false;
			return true;
		};
		const setOrder = (p: BlockId | null, ids: readonly BlockId[] | null) => {
			const f = ids ? freeze(ids) : EMPTY_IDS;
			put(orderMap, p, ids ? f : undefined);
			r.order.set(p, f);
		};
		const drop = (id: BlockId): void => {
			const ks = orderMap.get(id);
			if (ks) {
				setOrder(id, null);
				for (const k of ks) if (!shown(k)) drop(k);
			}
			nodes.delete(id);
		};
		for (const id of left) {
			const o = nodes.get(id);
			if (!o || shown(id)) continue;
			if (shown(o.parent)) r.removed.add(id);
			drop(id);
		}
		const fresh = newMap<BlockId, [BlockId | null, number]>();
		for (const p of lists) {
			if (!shown(p)) continue;
			const ks = kidsMap.get(p) ?? [];
			const prev = orderMap.get(p);
			if (!ks.length) {
				if (prev) setOrder(p, null);
				continue;
			}
			const ids = toIds(ks);
			if (!prev || !sameItems(prev, ids)) setOrder(p, ids);
			ks.forEach(({ id }, index) => {
				const n = nodes.get(id);
				if (!n) fresh.set(id, [p, index]);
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
				nodes.set(b.id, pubNode(b.id, parent, index));
			}
			if (b.children.length && !orderMap.has(b.id)) setOrder(b.id, toIds(b.children));
			b.children.forEach((c, i) => add(c, b.id, i));
		};
		for (const [id, at] of fresh) {
			let c = slots.get(id)?.parent ?? null;
			while (c !== null && !fresh.has(c)) c = slots.get(c)?.parent ?? null;
			if (c !== null || covered.has(id)) continue;
			const b = projectBlock(id);
			r.added.set(id, b);
			add(b, at[0], at[1]);
		}
	};

	let followingBefore: BlockId[] = [];
	let dataKey = '';
	const report = (): IndexReport | null => {
		const pub = published!;
		ready();
		const r: IndexReport = {
			added: newMap(),
			removed: newSet(),
			moved: newSet(),
			meta: newMap(),
			content: newMap(),
			order: newMap()
		};
		if (dataChanged) {
			dataChanged = false;
			const data = docData();
			const key = keyOf(data);
			if (key !== dataKey) [r.data, dataKey] = [data, key];
		}
		if (kidsVersion === pub.kids && !candidates.size) return r.data ? r : null;
		const covered = newSet<BlockId>();
		const reparented = newSet<BlockId>();
		const kidsChanged = kidsVersion !== pub.kids;
		if (kidsChanged)
			advance(
				pub,
				r,
				covered,
				reparented,
				allListsDirty ? newSet([...pub.order.keys(), ...kidsMap.keys()]) : dirtyLists,
				allListsDirty ? [...pub.nodes.keys()] : leftLists
			);
		const meta = (id: BlockId, n: NonNullable<ReturnType<typeof pub.nodes.get>>) => {
			const rec = recordOf(id)!;
			const type = typeOf(id);
			r.meta.set(id, { type, data: dataOf(rec) });
			n.type = type;
			n.data = rec.data;
		};
		const checkMeta = (id: BlockId) => {
			const n = pub.nodes.get(id);
			if (n && !covered.has(id) && !r.meta.has(id) && typeOf(id) !== n.type) meta(id, n);
		};
		for (const id of candidates) {
			const n = pub.nodes.get(id);
			if (!n || covered.has(id)) continue;
			const rec = recordOf(id)!;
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
			for (const id of [...reparented, ...now, ...followingBefore]) checkMeta(id);
			followingBefore = now;
		}
		for (const id of r.meta.keys()) for (const { id: kid } of kidsMap.get(id) ?? []) checkMeta(kid);
		retyped = false;
		clearAll(candidates, dirtyLists, leftLists);
		pub.kids = kidsVersion;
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

	const makeView = (raw: boolean): ModelView & { readonly slots: typeof slots } => ({
		blocks,
		own: raw ? own0 : ownShim,
		get placements() {
			return (ensurePlacements(), placementsMap);
		},
		get kids() {
			return (ensurePlacements(), raw ? kids0 : kidsMap);
		},
		get slots() {
			return (ensurePlacements(), raw ? slots0 : slots);
		},
		get order() {
			return (ensurePlacements(), raw ? documentOrder(kids0) : order());
		},
		intern,
		displays,
		accepted: (id) => (ensurePlacements(), rejected.has(id) ? null : (edgeOf(id) ?? null))
	});
	const ctx = makeView(false),
		rawCtx = makeView(true);

	// ── initial scan ─────────────────────────────────────────────
	const initNamed = newSet<BlockId>();
	registry.forEachAttr((v: unknown, id: string) => {
		if (!isNodeLike(v)) return;
		updateBlockRec(id);
		for (const b of [id, ...syncIncarnations(id)]) setRow(b, scanRow(b), initNamed);
	});
	const initHomes = newSet(rows.keys());
	refreshDelims(initNamed, initHomes);
	for (const home of initHomes) placeHome(home, newSet());
	applyReclaims(null);
	settleAndOwn(shells, null);
	for (const id of kindBits.keys()) syncCellFilled(id);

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
		contentItems: (b) => (syncAll(), recordOf(b)?.deleted === false ? itemsOf(b) : []),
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
			ready();
			const shown = blocks.has(id) ? typeOf(id) : undefined;
			return shown === recordOf(id)?.type ? undefined : shown;
		},
		dissolved: (id) => (ready(), dissolved.has(id)),
		dissolvedIds: () => (ready(), dissolved),
		project: (root?: BlockId): ProjectedBlock[] => {
			ready();
			return root === undefined
				? (kidsMap.get(null) ?? []).map((k) => projectBlock(k.id))
				: [projectBlock(root)];
		},
		roles: (next) => {
			roles = next;
			placementFull = true;
			// A cold load can have claims, shells or span cells before table kinds are known.
			if (blocks.size) ensurePlacements();
			version++;
			if (reportSubs.size && !doc._transaction) publish(null, false);
		},
		track: () => {
			syncAll();
			const newFrame = (): Folded => ({ touched: newMap(), wrote: false }),
				f = newFrame();
			frames.add(f);
			return {
				end: () => (syncAll(), frames.delete(f), f),
				quiet: (write) => {
					syncAll();
					const g = newFrame();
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
