import { callEach, getOr, id as genId } from '../utils.js';
import {
	cloneJsonSafe,
	isRecord,
	jsonEquals,
	sanitizeSpec,
	sanitizeWireJson,
	type JSONBlock,
	type JSONDoc
} from '../utils/json.js';
import { applyDataPatches, arrayItemIds } from '../utils/dataPatch.js';
import { facadeConfigOf, mergeSemantics } from '../crdt/semantics.js';
import { propsProxy } from '../crdt/props.js';
import { applied, EMPTY_IDS, NOOP, ref } from '../crdt/doc/plan.js';
import { docOps } from '../crdt/doc/ops.js';
import type { LocalLayoutExt } from '../crdt/doc/layoutOps.js';
import type { LocalTableExt } from '../crdt/doc/tableOps.js';
import type { DocumentOperations } from '../crdt/operations.js';
import type {
	AnchorAffinity,
	DataTarget,
	DocAnchor,
	DocChange,
	JsonObj,
	OpResult,
	OrderPolicy,
	Plan,
	PlanStep,
	Prepared
} from '../crdt/doc/types.js';
import type {
	BlockId,
	BlockSpec,
	ContentItem,
	Destination,
	ProjectedBlock,
	ProjectedDoc
} from '../crdt/placement/model.js';
import type { ContentRun, DeclaredKinds, DisplayRoles, KindRole } from '../crdt/text/runs.js';
import type {
	DocumentActor,
	DocumentReadiness,
	DocumentSemanticsConfig,
	EdytorDocument
} from '../crdt/document.js';
import type { YDoc, YUndoManager } from '../crdt/engine-api.js';

/** Content piece with monotonic starting clock `k` (text spans `[k, k + text.length)`). */
type Piece = ContentRun & { k: number };
/** Live block / snapshot: type, data, parent, children, pieces, runs, length, rank. */
type Blk = {
	t: string;
	d: JsonObj;
	p: BlockId | null;
	c: BlockId[];
	x: Piece[];
	k: string;
	r?: ContentRun[];
	n?: number;
};
type Slot = { parent: BlockId | null; rank: string };
/** Field-granular undo delta: op `1`=create(`f`), `-1`=remove, `0`=patch subset of `Blk`. */
type Delta = {
	op: -1 | 0 | 1;
	f?: Blk;
	t?: string;
	d?: JsonObj;
	s?: [BlockId | null, BlockId[], string];
	x?: Piece[];
};
type StackItem = {
	meta: Map<string, unknown>;
	o: unknown;
	bb: Map<BlockId, Delta>;
	ab: Map<BlockId, Delta>;
	br?: BlockId[];
	ar?: BlockId[];
	bd?: JsonObj;
	ad?: JsonObj;
	bt: Map<BlockId, Slot | null>;
	at: Map<BlockId, Slot | null>;
};
type OrderCache = {
	ids: BlockId[];
	at: Map<BlockId, number>;
	parent: Map<BlockId, BlockId | null>;
	idx: Map<BlockId, number>;
};
type Tx = {
	o: unknown;
	w: boolean;
	bb: Map<BlockId, Blk | null>;
	br?: BlockId[];
	bd?: JsonObj;
	bt: Map<BlockId, Slot | null>;
	bo: Map<BlockId | null, BlockId[]>;
	po?: OrderCache;
	pv: Map<BlockId, Destination>;
	tp: Set<BlockId | null>;
	tm: Set<BlockId>;
	tc: Set<BlockId>;
	dc: boolean;
};

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DEL = Symbol();
const rankBetween = (a: string | null, b: string | null): string => {
	if (b === null) {
		if (!a) return 'a0';
		const p = DIGITS.indexOf(a[0]!);
		if (p >= 36 && p < 61) {
			const n = p - 35;
			const v = parseInt(a.slice(1, 1 + n).padEnd(n, '0'), 36) + 1;
			return v >= 36 ** n
				? DIGITS[p + 1]! + '0'.repeat(n + 1)
				: a[0]! + v.toString(36).padStart(n, '0');
		}
	}
	if (a !== null && b !== null && a >= b) return `${a}V`;
	let out = '';
	for (let i = 0; i < 64; i++) {
		const x = a && i < a.length ? DIGITS.indexOf(a[i]!) : 0;
		const y = b === null ? 62 : i < b.length ? DIGITS.indexOf(b[i]!) : 0;
		if (y - x > 1) return out + DIGITS[(x + y) >> 1]!;
		out += DIGITS[x]!;
	}
	return `${a ?? ''}V`;
};

const cleanMarks = (m?: Record<string, unknown>): Record<string, unknown> | undefined => {
	if (!m) return undefined;
	let o: Record<string, unknown> | undefined;
	for (const [k, v] of Object.entries(m)) if (v != null) (o ??= {})[k] = cloneJsonSafe(v);
	return o;
};

const pieceLen = (p: Piece) => (p.kind === 'text' ? p.text.length : 1);

const normPieces = (ps: Piece[]): Piece[] => {
	const x: Piece[] = [];
	for (const p of ps) {
		if (p.kind === 'inline') {
			x.push(p);
			continue;
		}
		if (!p.text) continue;
		const px = x.at(-1);
		if (px?.kind === 'text' && px.k + px.text.length === p.k && jsonEquals(px.marks, p.marks))
			x[x.length - 1] = { ...px, text: px.text + p.text };
		else x.push(p);
	}
	return x;
};

const splitPieces = (ps: readonly Piece[], at: number): [Piece[], Piece[]] => {
	const l: Piece[] = [];
	const r: Piece[] = [];
	let pos = 0;
	for (const p of ps) {
		const sz = pieceLen(p);
		if (pos + sz <= at) l.push(p);
		else if (pos >= at) r.push(p);
		else if (p.kind === 'text') {
			const c = at - pos;
			l.push({ ...p, text: p.text.slice(0, c) });
			r.push({ ...p, text: p.text.slice(c), k: p.k + c });
		}
		pos += sz;
	}
	return [l, r];
};

const cloneBlk = (b: Blk): Blk => ({
	t: b.t,
	d: cloneJsonSafe(b.d),
	p: b.p,
	c: [...b.c],
	x: [...b.x],
	k: b.k
});

const byRef =
	<I extends BlockId | null, A extends unknown[], R>(f: (id: I, ...rest: A) => R) =>
	(id: I, ...rest: A): R =>
		f(ref(id), ...rest);

const wrapRefs = <T extends Record<string, (...args: never[]) => unknown>>(o: T): T => {
	const out = {} as T;
	for (const k in o) (out as Record<string, unknown>)[k] = byRef(o[k] as never);
	return out;
};

export type LocalDocumentOptions = {
	actor?: DocumentActor;
	semantics?: DocumentSemanticsConfig;
	history?: { captureTimeout?: number; limit?: number };
};

export const createLocalDocument = (options: LocalDocumentOptions = {}): EdytorDocument => {
	const blocks = new Map<BlockId, Blk>();
	const tombs = new Map<BlockId, Slot>();
	const delClocks = new Map<number, { b: BlockId; o: number }>();
	let rootKids: BlockId[] = [];
	let docDataObj: JsonObj = {};

	let clock = 1;
	let version = 0;
	let readiness: DocumentReadiness = 'pending';
	let access: 'write' | 'suggest' | 'comment' | 'read' = 'write';
	let destroyed = false;
	const defaultType = options.semantics?.defaultType ?? 'paragraph';
	const cap = { config: mergeSemantics(), of: facadeConfigOf({}) };
	const actor: DocumentActor = options.actor ?? { id: `anon-${genId('v')}` };
	const transaction = {};
	const trackedOrigins = new Set<unknown>([transaction, null]);
	const readyListeners = new Set<() => void>();
	const changeListeners = new Set<(change: DocChange) => void>();
	const docListeners = new Map<string, Set<(...args: unknown[]) => void>>();

	let kindsCache = new Map<string | null, KindRole>();
	let declaredCache: DeclaredKinds | undefined;
	const roles: DisplayRoles = {
		of: (type) =>
			getOr(kindsCache, type, () => {
				const role = type === null ? undefined : cap.of.roleOf(type);
				const own = type === null ? undefined : cap.of.defaultChildOf(type);
				const renders = type === null || cap.of.rendersContent(type);
				return {
					childless: role?.void === true,
					island: role?.island === true,
					container: !renders && !role?.void && !role?.island,
					rendersContent: renders,
					child: own ?? defaultType,
					line: role?.island && role.lines ? own : undefined,
					layout: role?.layout ? own : undefined,
					table: role?.table ? own : undefined
				};
			}),
		declared: () =>
			(declaredCache ??= (() => {
				const names = [...cap.of.kinds()];
				const all = names.map(roles.of);
				const rows = new Map(
					all.flatMap((k) => (k.table ? [[k.table, roles.of(k.table).child]] : []))
				);
				return {
					lines: new Set(all.flatMap((k) => k.line ?? [])),
					layouts: names.filter((t) => roles.of(t).layout !== undefined),
					items: new Set(all.flatMap((k) => k.layout ?? [])),
					rows,
					cells: new Set(rows.values())
				};
			})())
	};

	const alloc = (n: number) => ((clock += Math.max(1, n)), clock - Math.max(1, n));

	let orderCache: OrderCache | null = null;
	let hasSpecial = false;
	const checkSpec = (t: string) => {
		const r = roles.of(t);
		if (r.layout !== undefined || r.table !== undefined) hasSpecial = true;
	};
	const rawKids = (p: BlockId | null) => (p === null ? rootKids : (blocks.get(p)?.c ?? []));
	const parentBlk = (id: BlockId) => {
		const b = blocks.get(id);
		return b && b.p !== null ? blocks.get(b.p) : undefined;
	};
	const displayType = (id: BlockId) => {
		const p = parentBlk(id);
		return p ? roles.of(p.t).line : undefined;
	};
	const blockTypeOf = (id: BlockId) => displayType(id) ?? blocks.get(id)?.t;
	const blockDataOf = (id: BlockId) => {
		const b = blocks.get(id);
		return b ? cloneJsonSafe(b.d) : undefined;
	};
	let layoutExt: LocalLayoutExt | null = null;
	let tableExt: LocalTableExt | null = null;
	const getBlk = (id: BlockId) => blocks.get(id);
	const layoutOfType = (t: string) => roles.of(t).layout;
	const expandLayouts = (ids: readonly BlockId[]): BlockId[] =>
		layoutExt && hasSpecial ? layoutExt.expand(ids, getBlk, layoutOfType, childrenIds) : [...ids];

	const childrenIds = (parent: BlockId | null): BlockId[] => {
		if (parent === null) return expandLayouts(rootKids);
		const b = blocks.get(parent);
		if (!b || displayType(parent) !== undefined) return [];
		const r = roles.of(b.t);
		if (r.childless) return [];
		if (hasSpecial) {
			if (r.layout !== undefined && layoutExt) {
				const items = layoutExt.shownItems(parent, getBlk, layoutOfType, childrenIds);
				return items.length >= 2 ? items : [];
			}
			if (r.table !== undefined) return b.c.filter((cid) => blocks.get(cid)?.t === r.table);
			if (tableExt && b.p !== null) {
				const pb = blocks.get(b.p);
				if (pb && b.t === roles.of(pb.t).table) {
					const cells = b.c.filter((cid) => blocks.get(cid)?.t === r.child);
					return tableExt.rowChildren(pb.d, cells, getBlk);
				}
			}
			return expandLayouts(b.c);
		}
		return [...b.c];
	};

	const getOrder = (): OrderCache => {
		if (orderCache) return orderCache;
		const ids: BlockId[] = [];
		const at = new Map<BlockId, number>();
		const parent = new Map<BlockId, BlockId | null>();
		const idx = new Map<BlockId, number>();
		const walk = (p: BlockId | null) => {
			const kids = childrenIds(p);
			for (let i = 0; i < kids.length; i++) {
				const cid = kids[i]!;
				at.set(cid, ids.length);
				parent.set(cid, p);
				idx.set(cid, i);
				ids.push(cid);
				if (blocks.get(cid)?.c.length) walk(cid);
			}
		};
		walk(null);
		return (orderCache = { ids, at, parent, idx });
	};

	const fastLive = (id: BlockId): boolean => {
		let cur = blocks.get(id);
		if (!cur) return false;
		for (let p = cur.p, up = false; p !== null; p = cur.p, up = true) {
			if (!(cur = blocks.get(p))) return false;
			const r = roles.of(cur.t);
			if (r.childless || (up && r.line !== undefined)) return false;
		}
		return true;
	};
	const useOrd = () => !!(orderCache || hasSpecial);
	const isFlat = () => !useOrd() && blocks.size === rootKids.length;
	const flatAt = (id: BlockId) => {
		const i = rootKids.indexOf(id);
		return i < 0 ? undefined : i;
	};
	const live = (id: BlockId) => (useOrd() ? getOrder().at.has(id) : fastLive(id));
	const hasBlock = (id: BlockId) => blocks.has(id) || tombs.has(id);
	const parentOf = (id: BlockId) =>
		useOrd() ? (getOrder().parent.get(id) ?? null) : fastLive(id) ? blocks.get(id)!.p : null;
	const positionOf = (id: BlockId): Destination | null => {
		if (useOrd()) {
			const o = getOrder();
			const index = o.idx.get(id);
			return index === undefined ? null : { parent: o.parent.get(id) ?? null, index };
		}
		if (!fastLive(id)) return null;
		const p = blocks.get(id)!.p;
		const index = rawKids(p).indexOf(id);
		return index < 0 ? null : { parent: p, index };
	};
	const findPos = (
		ids: Iterable<BlockId>,
		cb: (id: BlockId, pos: Destination) => void,
		ord?: OrderCache
	) => {
		if (ord || useOrd()) {
			const o = ord ?? getOrder();
			for (const id of ids) {
				const index = o.idx.get(id);
				if (index !== undefined) cb(id, { parent: o.parent.get(id) ?? null, index });
			}
			return;
		}
		const byP = new Map<BlockId | null, Set<BlockId>>();
		for (const id of ids) if (fastLive(id)) getOr(byP, blocks.get(id)!.p, () => new Set()).add(id);
		for (const [p, need] of byP) {
			const kids = rawKids(p);
			for (let i = 0; i < kids.length; i++)
				if (need.has(kids[i]!)) cb(kids[i]!, { parent: p, index: i });
		}
	};
	const pathOf = (id: BlockId): number[] | null => {
		const path: number[] = [];
		for (let cur: BlockId | null = id; cur !== null; ) {
			const pos = positionOf(cur);
			if (!pos) return null;
			path.unshift(pos.index);
			cur = pos.parent;
		}
		return path;
	};
	const ancestorsOf = (id: BlockId): BlockId[] => {
		const out: BlockId[] = [];
		for (let p = parentOf(id); p !== null; p = parentOf(p)) out.push(p);
		return out;
	};
	const tableColumns = (table: BlockId) =>
		tableExt ? tableExt.tableColumns(blocks.get(table)?.d) : null;
	const tableGrid = (table: BlockId) =>
		tableExt && ops.preds.isTable(table) && live(table)
			? tableExt.tableGrid(table, getBlk, childrenIds, ops.preds.isTableRow)
			: null;

	const step = (id: BlockId, dir: 1 | -1, policy?: OrderPolicy): BlockId | null => {
		if (!useOrd() && !policy?.sealed) {
			if (!fastLive(id)) return null;
			const desc = (bid: BlockId) => {
				const b = blocks.get(bid)!;
				return b.c.length && !roles.of(b.t).childless && displayType(bid) === undefined
					? b.c
					: null;
			};
			let c = dir > 0 ? desc(id) : null;
			if (c) return c[0]!;
			for (let cur: BlockId | null = id; cur !== null; ) {
				const p: BlockId | null = blocks.get(cur)!.p;
				const kids = rawKids(p);
				const next = kids[kids.indexOf(cur) + dir];
				if (next !== undefined) {
					if (dir > 0) return next;
					for (cur = next; (c = desc(cur)); ) cur = c.at(-1)!;
					return cur;
				}
				if (dir < 0) return p;
				cur = p;
			}
			return null;
		}
		const { ids, at } = getOrder();
		const i = at.get(id);
		if (i === undefined) return null;
		const open = policy?.sealed ? new Set(ancestorsOf(id)) : null;
		for (let j = i + dir; j >= 0 && j < ids.length; j += dir) {
			const isl = open && ops.preds.islandOf(ids[j]!);
			if (!isl || open!.has(isl)) return ids[j]!;
		}
		return null;
	};
	const runs = (id: BlockId): readonly ContentRun[] => {
		const b = blocks.get(id);
		if (!b) return [];
		if (b.r) return b.r;
		const out: ContentRun[] = [];
		for (const p of b.x) {
			if (p.kind === 'inline') {
				out.push({
					kind: 'inline',
					id: p.id,
					type: p.type,
					...(p.data !== undefined && { data: p.data })
				});
			} else {
				const pr = out.at(-1);
				if (pr?.kind === 'text' && jsonEquals(pr.marks, p.marks))
					out[out.length - 1] = { ...pr, text: pr.text + p.text };
				else
					out.push({
						kind: 'text',
						text: p.text,
						...(p.marks !== undefined && { marks: p.marks })
					});
			}
		}
		return (b.r = out);
	};
	const displayLength = (id: BlockId) => {
		const b = blocks.get(id);
		return b ? (b.n ??= b.x.reduce((s, p) => s + pieceLen(p), 0)) : 0;
	};
	const mapRuns = (id: BlockId, json: boolean) =>
		runs(id).map((r) =>
			r.kind === 'text'
				? {
						...(json ? {} : { kind: 'text' }),
						text: r.text,
						...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) })
					}
				: {
						...(json
							? { data: r.data === undefined ? {} : cloneJsonSafe(r.data) }
							: { kind: 'inline', ...(r.data !== undefined && { data: cloneJsonSafe(r.data) }) }),
						id: r.id,
						type: r.type
					}
		);
	const contentItems = (id: BlockId) => mapRuns(id, false) as ContentItem[];
	const contentJSON = (id: BlockId) => mapRuns(id, true);
	const projectBlock = (id: BlockId): ProjectedBlock => ({
		id,
		type: blockTypeOf(id) ?? '',
		data: blockDataOf(id) ?? {},
		content: contentItems(id),
		children: childrenIds(id).map(projectBlock)
	});
	const blockJSON = (id: BlockId): JSONBlock => {
		const b = blocks.get(id);
		const content = (b?.x.length ? contentJSON(id) : []) as JSONBlock['content'] & unknown[];
		const children = !b || (!hasSpecial && !b.c.length) ? EMPTY_IDS : childrenIds(id);
		return {
			type: blockTypeOf(id) ?? '',
			id,
			data: (b ? cloneJsonSafe(b.d) : {}) as JSONBlock['data'],
			...(content.length && { content }),
			...(children.length && { children: children.map(blockJSON) })
		};
	};
	const docData = (): JsonObj => cloneJsonSafe(docDataObj);
	const dataObjOf = (id?: BlockId, inlineId?: string): JsonObj | undefined => {
		if (id === undefined) return docDataObj;
		const b = blocks.get(id);
		if (!b) return undefined;
		if (inlineId === undefined) return b.d;
		const a = b.x.find((r) => r.kind === 'inline' && r.id === inlineId);
		return a?.kind === 'inline' ? (a.data ?? {}) : undefined;
	};
	const targetObj = (t: DataTarget) => {
		const [id, atom] = typeof t === 'object' && t ? [t.block, t.atom] : [t ?? undefined];
		return dataObjOf(id && ref(id), atom && ref(atom));
	};

	const findClock = (b: Blk, k: number) => {
		let pos = 0;
		for (const p of b.x) {
			const sz = pieceLen(p);
			if (k >= p.k && k < p.k + sz) return pos + (k - p.k);
			pos += sz;
		}
		return -1;
	};
	const anchorAt = (
		id: BlockId,
		offset: number,
		aff: AnchorAffinity = 'left'
	): DocAnchor | null => {
		const b = blocks.get(id);
		if (!b || !live(id)) return null;
		const len = displayLength(id);
		const o = Math.max(0, Math.min(offset, len));
		const left = aff === 'left';
		const a = left ? -1 : 0;
		const edge: DocAnchor = { b: id, a: { i: null, a } };
		if (left ? o === 0 : o >= len) return edge;
		const idx = left ? o - 1 : o;
		let pos = 0;
		for (const p of b.x) {
			const sz = pieceLen(p);
			if (idx < pos + sz) return { b: id, a: { i: { c: 1, k: p.k + idx - pos }, a } };
			pos += sz;
		}
		return edge;
	};
	const resolveAnchor = (anchor: DocAnchor): { blockId: BlockId; offset: number } | null => {
		if (!anchor || typeof anchor.b !== 'string' || !anchor.a) return null;
		const { a: assoc, i: item } = anchor.a;
		const edge = () =>
			live(anchor.b)
				? { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) }
				: null;
		if (item === null) return edge();
		const hit = (bid: BlockId, b: Blk | undefined) => {
			const at = b && live(bid) ? findClock(b, item.k) : -1;
			return at >= 0 ? { blockId: bid, offset: assoc < 0 ? at + 1 : at } : null;
		};
		const own = hit(anchor.b, blocks.get(anchor.b));
		if (own) return own;
		for (const [bid, b] of blocks) {
			if (bid === anchor.b) continue;
			const found = hit(bid, b);
			if (found) return found;
		}
		const del = delClocks.get(item.k);
		return del && live(del.b)
			? { blockId: del.b, offset: Math.min(del.o, displayLength(del.b)) }
			: edge();
	};

	let tx: Tx | null = null;
	const emitDoc = (name: string, ...args: unknown[]) => {
		const s = docListeners.get(name);
		if (s?.size) for (const fn of [...s]) fn(...args);
	};
	const touch = (id: BlockId) => {
		if (tx && (readiness !== 'pending' || changeListeners.size) && !tx.bb.has(id))
			tx.bb.set(id, blocks.has(id) ? cloneBlk(blocks.get(id)!) : null);
	};
	const touchTomb = (id: BlockId) => {
		if (tx && !tx.bt.has(id)) tx.bt.set(id, tombs.get(id) ?? null);
	};
	const preVis = (ids: Iterable<BlockId>) => {
		if (!tx) return;
		const need: BlockId[] = [];
		for (const id of ids) if (!tx.pv.has(id)) need.push(id);
		if (need.length)
			findPos(
				need,
				(id, pos) => tx!.pv.set(id, pos),
				useOrd() ? (tx.po ??= getOrder()) : undefined
			);
	};
	const touchOrder = (p: BlockId | null) => {
		if (!tx) return;
		if (p === null) {
			if (tx.tp.has(null)) return;
			const snap = (tx.br ??= [...rootKids]);
			if (!tx.bo.has(null)) tx.bo.set(null, hasSpecial ? expandLayouts(rootKids) : snap);
			tx.tp.add(null);
			return;
		}
		touch(p);
		const first = !tx.tp.has(p);
		if (!tx.bo.has(p)) tx.bo.set(p, childrenIds(p));
		tx.tp.add(p);
		if (!hasSpecial || !first) return;
		const pb = blocks.get(p);
		if (!pb) return;
		if (roles.of(pb.t).layout !== undefined) {
			preVis([p, ...childrenIds(p)]);
			for (const item of pb.c) preVis(childrenIds(item));
			touchOrder(pb.p);
		} else if (pb.p !== null && roles.of(blocks.get(pb.p)?.t ?? '').layout !== undefined) {
			touchOrder(pb.p);
		}
	};

	const setRanks = (arr: BlockId[], at: number, placed: BlockId[], del: number) => {
		const prev = at > 0 ? (blocks.get(arr[at - 1]!)?.k ?? null) : null;
		const next = at + del < arr.length ? (blocks.get(arr[at + del]!)?.k ?? null) : null;
		const rebal = prev !== null && next !== null && prev >= next;
		let cur = prev;
		for (const cid of placed) {
			const b = blocks.get(cid)!;
			touch(cid);
			if (!rebal) cur = b.k = rankBetween(cur, next);
		}
		if (placed.length > 1e4) {
			const tail = arr.splice(at + del);
			arr.length = at;
			for (const id of placed) arr.push(id);
			for (const id of tail) arr.push(id);
		} else arr.splice(at, del, ...placed);
		if (rebal) {
			cur = null;
			for (const cid of arr) {
				const b = blocks.get(cid);
				if (b) (touch(cid), (cur = b.k = rankBetween(cur, null)));
			}
		}
		orderCache = null;
	};

	const insertKids = (parent: BlockId | null, index: number, ids: BlockId[]) => {
		if (!ids.length) return;
		touchOrder(parent);
		const arr = rawKids(parent);
		for (const cid of ids) (touch(cid), (blocks.get(cid)!.p = parent));
		setRanks(arr, Math.max(0, Math.min(index, arr.length)), ids, 0);
	};

	const clearTomb = (id: BlockId) => {
		if (tombs.has(id)) (touchTomb(id), tombs.delete(id));
	};
	const unlink = (parent: BlockId | null, id: BlockId) => {
		const arr = rawKids(parent);
		const i = arr.indexOf(id);
		if (i >= 0) arr.splice(i, 1);
	};
	const unlinkMany = (parent: BlockId | null, ids: ReadonlySet<BlockId>) => {
		const arr = rawKids(parent);
		let w = 0;
		for (let i = 0; i < arr.length; i++) if (!ids.has(arr[i]!)) arr[w++] = arr[i]!;
		arr.length = w;
	};
	const makePiece = (i: ContentItem): Piece => {
		if (i.kind !== 'text')
			return {
				kind: 'inline',
				id: i.id,
				type: i.type,
				k: alloc(1),
				...(i.data !== undefined && { data: cloneJsonSafe(i.data) })
			};
		const m = cleanMarks(i.marks);
		return { kind: 'text', text: i.text, k: alloc(i.text.length), ...(m && { marks: m }) };
	};
	const makeBlk = (
		id: BlockId,
		t: string,
		d: JsonObj | undefined,
		p: BlockId | null,
		x: Piece[]
	): Blk => {
		touch(id);
		clearTomb(id);
		checkSpec(t);
		const ps =
			x.length > 1
				? normPieces(x)
				: x.length === 1 && x[0]!.kind === 'text' && !x[0]!.text
					? []
					: x;
		const blk: Blk = { t, d: d ? cloneJsonSafe(d) : {}, p, c: [], x: ps, k: 'V' };
		blocks.set(id, blk);
		return blk;
	};
	const killBlk = (id: BlockId, cur: Blk) => {
		touch(id);
		touchTomb(id);
		tombs.set(id, { parent: cur.p, rank: cur.k });
		blocks.delete(id);
	};
	const createSpec = (spec: BlockSpec, parent: BlockId | null, out: BlockId[]): void => {
		const items = spec.content;
		const blk = makeBlk(
			spec.id,
			spec.type,
			spec.data,
			parent,
			items?.length ? items.map(makePiece) : []
		);
		out.push(spec.id);
		if (spec.children?.length) {
			if (roles.of(spec.type).childless) {
				for (const ch of spec.children) createSpec(ch, parent, out);
			} else {
				const kids: BlockId[] = [];
				for (const ch of spec.children) createSpec(ch, spec.id, kids);
				let r: string | null = null;
				for (const cid of kids) {
					r = blocks.get(cid)!.k = rankBetween(r, null);
					blk.c.push(cid);
				}
			}
		}
	};
	const createSpecs = (specs: readonly BlockSpec[], parent: BlockId | null): BlockId[] => {
		const out: BlockId[] = [];
		for (const s of specs) createSpec(s, parent, out);
		return out;
	};

	const setPieces = (id: BlockId, b: Blk, ps: Piece[]) => {
		b.x = normPieces(ps);
		b.r = b.n = undefined;
		tx?.tc.add(id);
	};
	const editPieces = (
		id: BlockId,
		b: Blk,
		at: number,
		len: number,
		fn: (mid: Piece[]) => Piece[]
	) => {
		touch(id);
		const [l, rest] = splitPieces(b.x, at);
		const [mid, r] = len ? splitPieces(rest, len) : [[], rest];
		setPieces(id, b, [...l, ...fn(mid), ...r]);
	};

	const flushDrop = (drop?: Map<BlockId | null, Set<BlockId>>) => {
		if (!drop?.size) return;
		for (const [p, ids] of drop) if (p === null || blocks.has(p)) unlinkMany(p, ids);
		drop.clear();
		orderCache = null;
	};
	const writeStep = (w: PlanStep, drop?: Map<BlockId | null, Set<BlockId>>) => {
		if (tx) tx.w = true;
		if (w.op !== 'deleteBlock') flushDrop(drop);
		const wid = 'id' in w ? w.id : undefined;
		const b = wid !== undefined ? blocks.get(wid) : undefined;
		switch (w.op) {
			case 'insertBlocks':
				return insertKids(w.parent, w.index, createSpecs(w.specs, w.parent));
			case 'moveBlocks': {
				preVis(w.ids);
				const byP = new Map<BlockId | null, Set<BlockId>>();
				for (const id of w.ids) {
					const mb = blocks.get(id);
					if (mb) getOr(byP, mb.p, () => new Set()).add(id);
				}
				for (const [p, ids] of byP) (touchOrder(p), unlinkMany(p, ids));
				return insertKids(w.parent, w.index, w.ids);
			}
			case 'deleteBlock': {
				if (!b) return;
				const rem = new Set(w.removes);
				const p = b.p;
				touchOrder(p);
				const promoted: BlockId[] = [];
				const walk = (bid: BlockId) => {
					const cur = blocks.get(bid);
					if (!cur) return;
					if (cur.c.length) (preVis(cur.c), touchOrder(bid));
					for (const cid of cur.c)
						if (rem.has(cid)) walk(cid);
						else if (blocks.has(cid)) promoted.push(cid);
					killBlk(bid, cur);
				};
				walk(w.id);
				if (drop && !promoted.length) {
					getOr(drop, p, () => new Set()).add(w.id);
					return;
				}
				flushDrop(drop);
				const arr = rawKids(p);
				const at = arr.indexOf(w.id);
				if (at >= 0) {
					for (const pid of promoted) (touch(pid), (blocks.get(pid)!.p = p));
					setRanks(arr, at, promoted, 1);
				} else orderCache = null;
				return;
			}
			case 'splitBlock': {
				if (!b) return;
				touch(w.id);
				const [l, r] = splitPieces(b.x, w.offset);
				setPieces(w.id, b, l);
				makeBlk(w.newId, w.tail.type, w.tail.data, w.parent, r);
				return insertKids(w.parent, w.index, [w.newId]);
			}
			case 'mergeBlocks': {
				const from = blocks.get(w.from);
				const into = blocks.get(w.into);
				if (!from || !into) return;
				if (from.c.length) preVis(from.c);
				touch(w.into);
				setPieces(w.into, into, [...into.x, ...from.x]);
				if (from.c.length) {
					touchOrder(w.from);
					insertKids(w.into, into.c.length, [...from.c]);
					from.c = [];
				}
				touchOrder(from.p);
				unlink(from.p, w.from);
				killBlk(w.from, from);
				orderCache = null;
				return;
			}
			case 'setBlockType': {
				if (!b || b.t === w.type) return;
				touch(w.id);
				const o = roles.of(b.t);
				const n = roles.of(w.type);
				const st =
					o.childless !== n.childless ||
					o.line !== n.line ||
					o.layout !== n.layout ||
					o.table !== n.table;
				if (st) touchOrder(w.id);
				if (o.line !== n.line && b.c.length)
					for (const cid of b.c) (touchOrder(cid), tx?.tm.add(cid));
				if (!o.childless && n.childless && b.c.length) {
					const moved = [...b.c];
					const p = b.p;
					preVis(moved);
					touchOrder(p);
					b.c = [];
					const at = rawKids(p).indexOf(w.id);
					insertKids(p, at >= 0 ? at + 1 : rawKids(p).length, moved);
				}
				b.t = w.type;
				checkSpec(w.type);
				tx?.tm.add(w.id);
				if (st) orderCache = null;
				return;
			}
			case 'patchData': {
				const cur = dataObjOf(w.id, w.inlineId);
				const next = cur && applyDataPatches(cur, w.ops);
				if (!next || jsonEquals(cur, next)) return;
				if (w.id === undefined) {
					if (tx) ((tx.bd ??= cloneJsonSafe(docDataObj)), (tx.dc = true));
					docDataObj = next;
					return;
				}
				if (!b) return;
				touch(w.id);
				if (w.inlineId !== undefined)
					return setPieces(
						w.id,
						b,
						b.x.map((r) => (r.kind === 'inline' && r.id === w.inlineId ? { ...r, data: next } : r))
					);
				const tc = !!tableExt && rp.isTable(w.id) && tableExt.columnsChanged(b.d, next);
				const cm = rp.isTableCell(w.id);
				if (tc) for (const row of b.c) touchOrder(row);
				else if (cm) touchOrder(b.p);
				b.d = next;
				tx?.tm.add(w.id);
				if (tx && !trackedOrigins.has(tx.o) && !um.undoing && !um.redoing)
					for (const st of [um.undoStack, um.redoStack])
						for (const it of st)
							for (const m of [it.ab, it.bb]) {
								const f = m.get(w.id)?.f;
								const patched = f && applyDataPatches(f.d, w.ops);
								if (f && patched) f.d = patched;
							}
				if (tc || cm) orderCache = null;
				return;
			}
			case 'insertText':
			case 'insertInline': {
				if (!b || (w.op === 'insertText' && !w.text)) return;
				return editPieces(w.id, b, w.offset, 0, () => [
					makePiece(
						w.op === 'insertText'
							? { kind: 'text', text: w.text, marks: w.marks }
							: { kind: 'inline', ...w.atom }
					)
				]);
			}
			case 'deleteText':
			case 'removeInline': {
				const len = 'length' in w ? w.length : 1;
				if (!b || len <= 0) return;
				return editPieces(w.id, b, w.offset, len, (rem) => {
					for (const p of rem)
						for (let i = 0; i < pieceLen(p); i++) delClocks.set(p.k + i, { b: w.id, o: w.offset });
					if (delClocks.size > 4096) {
						let n = delClocks.size - 2048;
						for (const k of delClocks.keys()) if ((delClocks.delete(k), --n <= 0)) break;
					}
					return [];
				});
			}
			case 'formatRange': {
				if (!b || w.length <= 0) return;
				return editPieces(w.id, b, w.offset, w.length, (mid) =>
					mid.map((i): Piece => {
						if (i.kind !== 'text') return i;
						const m = cleanMarks({ ...i.marks, ...w.marks });
						return m
							? { kind: 'text', text: i.text, marks: m, k: i.k }
							: { kind: 'text', text: i.text, k: i.k };
					})
				);
			}
		}
	};

	// ── Field-granular local UndoManager ────────────────────────
	const undoListeners = new Set<(e: { stackItem: StackItem }) => void>();

	const sameIds = (a: readonly BlockId[], b: readonly BlockId[]) => {
		if (a === b) return true;
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
		return true;
	};

	const diffBlk = (a: Blk | null, b: Blk | null): [Delta, Delta] | null => {
		if (!a && !b) return null;
		if (!a || !b) return a ? [{ op: 1, f: a }, { op: -1 }] : [{ op: -1 }, { op: 1, f: b! }];
		const da: Delta = { op: 0 };
		const db: Delta = { op: 0 };
		let any = false;
		if (a.t !== b.t) ((da.t = a.t), (db.t = b.t), (any = true));
		if (!jsonEquals(a.d, b.d)) {
			const dA: JsonObj = {};
			const dB: JsonObj = {};
			const diffKey = (k: string) => {
				if (!Object.hasOwn(dA, k) && !jsonEquals(a.d[k], b.d[k])) {
					dA[k] = Object.hasOwn(a.d, k) ? a.d[k] : DEL;
					dB[k] = Object.hasOwn(b.d, k) ? b.d[k] : DEL;
				}
			};
			for (const k in a.d) if (Object.hasOwn(a.d, k)) diffKey(k);
			for (const k in b.d) if (Object.hasOwn(b.d, k)) diffKey(k);
			((da.d = dA), (db.d = dB), (any = true));
		}
		if (a.p !== b.p || a.k !== b.k || !sameIds(a.c, b.c))
			((da.s = [a.p, a.c, a.k]), (db.s = [b.p, b.c, b.k]), (any = true));
		if (!jsonEquals(a.x, b.x)) ((da.x = a.x), (db.x = b.x), (any = true));
		return any ? [da, db] : null;
	};

	const applyDelta = (cur: Blk, d: Delta, id?: BlockId) => {
		if (d.t !== undefined) ((cur.t = d.t), id !== undefined && tx?.tm.add(id));
		if (d.d !== undefined) {
			const next = { ...cur.d };
			for (const [k, v] of Object.entries(d.d))
				if (v === DEL) delete next[k];
				else next[k] = cloneJsonSafe(v);
			cur.d = next;
			if (id !== undefined) tx?.tm.add(id);
		}
		if (d.s) [cur.p, cur.c, cur.k] = [d.s[0], [...d.s[1]], d.s[2]];
		if (d.x) ((cur.x = [...d.x]), (cur.r = cur.n = undefined), id !== undefined && tx?.tc.add(id));
		return cur;
	};
	const notifyUndo = (stackItem: StackItem) => {
		for (const fn of [...undoListeners]) fn({ stackItem });
	};

	const mergeDelta = (dst: Delta, src: Delta, keep: boolean) => {
		if (keep ? dst.op : src.op) {
			if (!keep) ((dst.op = src.op), (dst.f = src.f));
			return;
		}
		if ((keep ? src.op : dst.op) === 1) {
			dst.op = 1;
			dst.f = applyDelta({ ...(keep ? src.f : dst.f)! }, keep ? dst : src);
			return;
		}
		for (const k of ['t', 's', 'x'] as const)
			if (src[k] !== undefined && (!keep || dst[k] === undefined))
				(dst as Record<string, unknown>)[k] = src[k];
		if (src.d !== undefined) {
			dst.d ??= {};
			for (const [k, v] of Object.entries(src.d))
				if (!keep || !Object.hasOwn(dst.d, k)) dst.d[k] = v;
		}
	};

	const restore = (
		ds: Map<BlockId, Delta>,
		sr?: BlockId[],
		sd?: JsonObj,
		st?: Map<BlockId, Slot | null>
	) => {
		if (tx) tx.w = true;
		const ps = new Set<BlockId | null>(sr !== undefined ? [null] : []);
		const pvIds: BlockId[] = [];
		for (const [id, d] of ds) {
			const cur = blocks.get(id);
			const struct = d.op !== 0 || d.s !== undefined || d.t !== undefined || d.d !== undefined;
			if (cur && d.op !== -1 && (struct || sr !== undefined)) pvIds.push(id);
			if (cur && struct) {
				ps.add(cur.p);
				ps.add(id);
				if (hasSpecial && roles.of(cur.t).table !== undefined) for (const row of cur.c) ps.add(row);
			}
			if (d.f) ps.add(d.f.p);
			else if (d.s) ps.add(d.s[0]);
		}
		if (pvIds.length) preVis(pvIds);
		for (const p of ps) touchOrder(p);
		if (sr !== undefined) rootKids = [...sr];
		for (const [id, d] of ds) {
			touch(id);
			if (d.op === -1) blocks.delete(id);
			else if (d.op === 1) (checkSpec(d.f!.t), blocks.set(id, cloneBlk(d.f!)));
			else {
				const cur = blocks.get(id);
				if (cur) (d.t !== undefined && checkSpec(d.t), applyDelta(cur, d, id));
			}
		}
		if (st) for (const [id, s] of st) (touchTomb(id), s ? tombs.set(id, s) : tombs.delete(id));
		if (sd !== undefined) {
			if (tx) ((tx.bd ??= cloneJsonSafe(docDataObj)), (tx.dc = true));
			docDataObj = cloneJsonSafe(sd);
		}
		if (sr !== undefined || ps.size) orderCache = null;
	};

	const replay = (isUndo: boolean): StackItem | null => {
		const from = isUndo ? um.undoStack : um.redoStack;
		const to = isUndo ? um.redoStack : um.undoStack;
		const item = from.pop();
		if (!item) return null;
		um[isUndo ? 'undoing' : 'redoing'] = true;
		um.currStackItem = item;
		um.lastChange = 0;
		try {
			doc.transact(
				() =>
					isUndo
						? restore(item.bb, item.br, item.bd, item.bt)
						: restore(item.ab, item.ar, item.ad, item.at),
				um
			);
			const next: StackItem = { ...item, meta: new Map() };
			to.push(next);
			notifyUndo(next);
		} finally {
			um[isUndo ? 'undoing' : 'redoing'] = false;
			um.currStackItem = null;
		}
		return item;
	};

	const um = {
		undoStack: [] as StackItem[],
		redoStack: [] as StackItem[],
		undoing: false,
		redoing: false,
		currStackItem: null as StackItem | null,
		trackedOrigins,
		captureTimeout: options.history?.captureTimeout ?? 500,
		limit: options.history?.limit ?? 100,
		captureTransaction: (tr: { local?: boolean }) => tr.local !== false,
		lastChange: 0,
		observe(fn: (e: { stackItem: StackItem }) => void) {
			undoListeners.add(fn);
			return () => void undoListeners.delete(fn);
		},
		stopCapturing: () => void (um.lastChange = 0),
		canUndo: () => !!um.undoStack.length,
		canRedo: () => !!um.redoStack.length,
		undo: () => replay(true),
		redo: () => replay(false),
		clear(u = true, r = true) {
			if (u) um.undoStack.length = 0;
			if (r) um.redoStack.length = 0;
			um.lastChange = 0;
		},
		end: () => um.clear(),
		destroy() {
			um.clear();
			undoListeners.clear();
		}
	};

	const captureHistory = (t: Tx, trObj: { origin: unknown; local: boolean }) => {
		if (
			!t.w ||
			!trackedOrigins.has(t.o) ||
			um.undoing ||
			um.redoing ||
			!um.captureTransaction(trObj)
		)
			return;
		const bb = new Map<BlockId, Delta>();
		const ab = new Map<BlockId, Delta>();
		for (const [id, before] of t.bb) {
			const pair = diffBlk(before, blocks.has(id) ? cloneBlk(blocks.get(id)!) : null);
			if (pair) (bb.set(id, pair[0]), ab.set(id, pair[1]));
		}
		const rc = t.br !== undefined && !sameIds(t.br, rootKids);
		const dc = t.bd !== undefined && !jsonEquals(t.bd, docDataObj);
		if (!bb.size && !rc && !dc) return;
		const at = new Map<BlockId, Slot | null>();
		for (const id of t.bt.keys()) at.set(id, tombs.get(id) ?? null);
		const now = Date.now();
		let item = um.undoStack.at(-1);
		if (item && um.lastChange > 0 && now - um.lastChange < um.captureTimeout && item.o === t.o) {
			for (const [m, dst, keep] of [
				[bb, item.bb, true],
				[ab, item.ab, false]
			] as const)
				for (const [id, d] of m) {
					const p = dst.get(id);
					if (p) mergeDelta(p, d, keep);
					else dst.set(id, d);
				}
			if (rc) ((item.br ??= t.br), (item.ar = [...rootKids]));
			if (dc) ((item.bd ??= t.bd), (item.ad = cloneJsonSafe(docDataObj)));
			for (const [id, s] of t.bt) if (!item.bt.has(id)) item.bt.set(id, s);
			for (const [id, s] of at) item.at.set(id, s);
		} else {
			item = {
				meta: new Map(),
				o: t.o,
				bb,
				ab,
				...(rc && { br: t.br, ar: [...rootKids] }),
				...(dc && { bd: t.bd, ad: cloneJsonSafe(docDataObj) }),
				bt: t.bt,
				at
			};
			um.undoStack.push(item);
			if (um.undoStack.length > um.limit) um.undoStack.shift();
		}
		um.redoStack.length = 0;
		um.lastChange = now;
		notifyUndo(item);
	};

	const buildChange = (t: Tx): DocChange | true | null => {
		const emit = changeListeners.size > 0;
		const added = new Map<BlockId, ProjectedBlock>();
		const removed = new Set<BlockId>();
		const moved = new Set<BlockId>();
		const meta = new Map<BlockId, { type: string; data?: Record<string, unknown> }>();
		const content = new Map<BlockId, readonly ContentRun[]>();
		const orderMap = new Map<BlockId | null, readonly BlockId[]>();
		let dirty = t.dc;
		for (const [id, before] of t.bb) {
			const nowLive = live(id);
			if (!before !== !nowLive) dirty = true;
			if (!emit) continue;
			if (!before && nowLive) {
				const p = parentOf(id);
				if (p === null || t.bb.get(p) !== null) added.set(id, projectBlock(id));
			} else if (before && !nowLive) {
				removed.add(id);
				if (before.c.length) orderMap.set(id, EMPTY_IDS);
			}
		}
		for (const p of t.tp) {
			const prev = t.bo.get(p) ?? [];
			if (p !== null && !live(p)) {
				if (prev.length) ((dirty = true), emit && orderMap.set(p, EMPTY_IDS));
				if (emit && hasSpecial) for (const id of prev) if (!live(id)) removed.add(id);
				continue;
			}
			const curr = emit || hasSpecial ? childrenIds(p) : rawKids(p);
			if (!sameIds(prev, curr)) {
				dirty = true;
				if (emit) {
					orderMap.set(p, Object.freeze(curr));
					if (hasSpecial) for (const id of prev) if (!live(id)) removed.add(id);
				}
			}
		}
		if (t.pv.size && (emit || !dirty))
			findPos(t.pv.keys(), (id, n) => {
				const p = t.pv.get(id)!;
				if (p.parent !== n.parent || p.index !== n.index) ((dirty = true), moved.add(id));
			});
		for (const id of t.tm) {
			if (!live(id) || added.has(id)) continue;
			dirty = true;
			if (emit) {
				const b = blocks.get(id)!;
				meta.set(id, { type: blockTypeOf(id) ?? b.t, data: cloneJsonSafe(b.d) });
			}
		}
		for (const id of t.tc)
			if (live(id) && !added.has(id)) ((dirty = true), emit && content.set(id, runs(id)));
		if (!dirty) return null;
		version++;
		return emit
			? {
					origin: t.o,
					local: true,
					version,
					added,
					removed,
					moved,
					meta,
					content,
					order: orderMap,
					...(t.dc && { data: docData() })
				}
			: true;
	};

	const doc = {
		clientID: 1,
		_transaction: null as { origin: unknown; local: boolean } | null,
		on: (name: string, fn: (...args: unknown[]) => void) =>
			void getOr(docListeners, name, () => new Set()).add(fn),
		off: (name: string, fn: (...args: unknown[]) => void) =>
			void docListeners.get(name)?.delete(fn),
		transact<R>(fn: () => R, origin: unknown = null): R {
			if (tx) return fn();
			emitDoc('beforeAllTransactions', doc);
			const trObj = { origin, local: true };
			tx = {
				o: origin,
				w: false,
				bb: new Map(),
				bt: new Map(),
				bo: new Map(),
				pv: new Map(),
				tp: new Set(),
				tm: new Set(),
				tc: new Set(),
				dc: false
			};
			doc._transaction = trObj;
			emitDoc('beforeTransaction', trObj, doc);
			try {
				return fn();
			} finally {
				const f = tx;
				tx = null;
				doc._transaction = null;
				if (f) {
					const ch = buildChange(f);
					if (readiness !== 'pending' && ch) captureHistory(f, trObj);
					if (ch) {
						if (ch !== true) callEach('[edytor] onChange', [...changeListeners], ch);
						emitDoc('update', new Uint8Array(0), f.o, doc, trObj);
					}
					emitDoc('afterTransaction', trObj, doc);
				}
			}
		},
		destroy: () => (emitDoc('destroy', doc), docListeners.clear())
	};

	const collides = (specs: readonly BlockSpec[]): boolean => {
		const seen = new Set<BlockId>();
		const walk = (list: readonly BlockSpec[]): boolean =>
			list.some(
				(s) =>
					seen.has(s.id) ||
					hasBlock(s.id) ||
					s.id.includes('\u0000') ||
					(seen.add(s.id), !!s.children && walk(s.children))
			);
		return walk(specs);
	};

	const core = {
		blockTypeOf,
		blockDataOf,
		childrenIds,
		positionOf,
		parentOf,
		ancestorsOf,
		hasBlock,
		displayLength,
		contentItems
	};
	const ops = docOps({
		...core,
		layoutOps: () => layoutExt?.ops ?? null,
		tableOps: () => tableExt?.ops ?? null,
		roles,
		version: () => version,
		orderInfo: () =>
			isFlat()
				? {
						ids: rootKids,
						at: { has: (id: BlockId) => blocks.has(id), get: flatAt } as unknown as ReadonlyMap<
							BlockId,
							number
						>
					}
				: getOrder(),
		displayType,
		storedType: (id) => blocks.get(id)?.t,
		collides,
		isSelfOrDescendant: (d, a) => d === a || ancestorsOf(d).includes(a),
		displaysOf: (id) => [id],
		rawDataOf: blockDataOf,
		planData: (id, inlineId, patches) => {
			const cur = dataObjOf(id, inlineId);
			if (!cur) return [];
			const next = applyDataPatches(cur, patches);
			return next === null ? null : jsonEquals(cur, next) ? [] : [['d/', next]];
		},
		next: (id) => step(id, 1),
		previous: (id) => step(id, -1),
		live,
		contentTarget: live
	});
	const rp = ops.preds;

	const prepare = {
		...ops.prepare,
		nestBlock: (id: BlockId, parent: BlockId) => {
			const at = ops.nestParent([ref(id)], ref(parent));
			return ops.prepare.moveBlocks([id], { parent: at, index: childrenIds(at).length });
		},
		deleteBlocks: (ids: readonly BlockId[]): Prepared => ops.prepare.deleteBlocks(ids)
	};

	const apply = (p: Prepared): OpResult => {
		if (destroyed) throw new Error('document: destroyed');
		if (!('writes' in p)) return p;
		if (p.version !== version) throw new Error('[edytor-doc] stale plan');
		if (!p.writes.length) return NOOP;
		return doc.transact(() => {
			const drop = new Map<BlockId | null, Set<BlockId>>();
			for (const w of p.writes) writeStep(w, drop);
			flushDrop(drop);
			version++;
			return { status: 'applied', ids: p.ids };
		});
	};

	const compose = (...parts: Prepared[]): Prepared =>
		parts.find((p) => !('writes' in p)) ?? {
			...ops.plan(
				(parts as Plan[]).flatMap((p) => p.ids),
				(parts as Plan[]).flatMap((p) => p.writes)
			),
			version: Math.min(...(parts as Plan[]).map((p) => p.version))
		};

	const preds = Object.fromEntries(
		'isVoid isIsland isLines isLayout isLayoutItem islandOf isTable isTableRow isTableCell tableOf insideIsland'
			.split(' ')
			.map((k) => [k, (rp as Record<string, (...a: never[]) => unknown>)[k]])
	) as Pick<
		typeof rp,
		| 'isVoid'
		| 'isIsland'
		| 'isLines'
		| 'isLayout'
		| 'isLayoutItem'
		| 'islandOf'
		| 'isTable'
		| 'isTableRow'
		| 'isTableCell'
		| 'tableOf'
		| 'insideIsland'
	>;
	const api: DocumentOperations = {
		...wrapRefs({
			...core,
			...preds,
			blockJSON,
			pathOf,
			blockText: (id: BlockId) =>
				live(id) ? runs(id).reduce((s, r) => (r.kind === 'text' ? s + r.text : s), '') : null,
			isVisibleBlock: live,
			next: (id: BlockId, p?: OrderPolicy) => step(id, 1, p),
			previous: (id: BlockId, p?: OrderPolicy) => step(id, -1, p),
			anchorAt,
			tableColumns,
			tableGrid,
			runs
		}),
		project: (): ProjectedDoc => ({ children: childrenIds(null).map(projectBlock) }),
		toJSON: (): JSONDoc => {
			const data = docData();
			const children = childrenIds(null).map(blockJSON);
			return Object.keys(data).length ? { data: data as JSONDoc['data'], children } : { children };
		},
		listBlockIds: () => [...blocks.keys()],
		docData,
		dataItemIds: (t, p) => (Array.isArray(p) ? arrayItemIds(targetObj(t), p) : []),
		dataPreview: (t, pending) => {
			const cur = targetObj(t);
			const next = cur && applyDataPatches(cur, pending);
			return next ? { data: next, ids: (p) => arrayItemIds(next, p) } : null;
		},
		blockAttribution: () => undefined,
		order: () => (isFlat() ? [...rootKids] : getOrder().ids),
		compare: (a, b) => {
			const get = isFlat() ? flatAt : (id: BlockId) => getOrder().at.get(id);
			return (get(ref(a)) ?? Infinity) - (get(ref(b)) ?? Infinity) || 0;
		},
		resolveAnchor,
		besideAt: ops.besideAt,
		canPlace: ops.canPlace,
		canMerge: ops.canMerge,
		fits: ops.fits,
		nestParent: ops.nestParent,
		landingOf: ops.landingOf,
		onChange: (l) => (changeListeners.add(l), () => void changeListeners.delete(l)),
		...applied(prepare, apply),
		prepare,
		apply,
		compose,
		transact: <R>(fn: () => R, origin?: unknown): R => doc.transact(fn, origin),
		get version() {
			return version;
		}
	};

	const facade = Object.setPrototypeOf(
		{
			...wrapRefs({
				childSlots: (p: BlockId | null) =>
					childrenIds(p).map((id) => ({ id, rank: blocks.get(id)!.k })),
				slotOf: (id: BlockId) =>
					blocks.has(id)
						? { parent: parentOf(id), rank: blocks.get(id)!.k }
						: (tombs.get(id) ?? null),
				crdtId: (id: BlockId) => (blocks.has(id) ? id : null),
				defaultChild: ops.defaultChild,
				contentJSON
			}),
			seed: (value: JSONBlock[], data?: JsonObj) => {
				const seen = new Set<BlockId>();
				const dedup = (list: readonly (JSONBlock | BlockSpec)[]): BlockSpec[] => {
					const out: BlockSpec[] = [];
					for (const raw of list) {
						const s = sanitizeSpec(raw);
						if (seen.has(s.id) || hasBlock(s.id) || s.id.includes('\u0000')) continue;
						seen.add(s.id);
						if (s.children) s.children = dedup(s.children);
						out.push(s);
					}
					return out;
				};
				const clean = dedup(value);
				const seeded = clean.length
					? clean
					: [sanitizeSpec({ id: genId('b'), type: defaultType, data: {} })];
				doc.transact(() => {
					if (isRecord(data) && Object.keys(data).length) {
						docDataObj = sanitizeWireJson(data);
						if (tx) tx.dc = true;
					}
					insertKids(null, 0, createSpecs(seeded, null));
				}, 'seed');
			},
			dispose: () => changeListeners.clear(),
			createUndoManager: () => um as unknown as YUndoManager,
			followUndo: (a: DocAnchor) => a,
			rolesChanged: () => {
				kindsCache = new Map();
				declaredCache = undefined;
				orderCache = null;
				hasSpecial = false;
				for (const b of blocks.values()) checkSpec(b.t);
			},
			api
		},
		api
	);

	let dataProxy: Record<string, any> | undefined;
	const noopOff = () => () => {};
	const localDoc = Object.setPrototypeOf(
		{
			doc: doc as unknown as YDoc,
			facade,
			awareness: undefined as never,
			actor,
			transaction,
			requireHydration: false,
			clientID: 1,
			get ready() {
				return readiness !== 'pending';
			},
			get readiness() {
				return readiness;
			},
			get destroyed() {
				return destroyed;
			},
			get access() {
				return access;
			},
			set access(v: 'write' | 'suggest' | 'comment' | 'read') {
				access = v;
			},
			get writable() {
				return !destroyed && (access === 'write' || access === 'suggest');
			},
			syncPending: false,
			syncRefusal: null,
			get history() {
				if (destroyed || readiness === 'pending') throw new Error('history unavailable');
				return um as unknown as YUndoManager;
			},
			get data() {
				return (dataProxy ??= propsProxy(
					docData,
					(p) => void apply(prepare.patchData(null, p)),
					() => []
				));
			},
			adoptSemantics(incoming: DocumentSemanticsConfig) {
				cap.config = mergeSemantics(cap.config, incoming);
				cap.of = facadeConfigOf(cap.config);
				facade.rolesChanged();
			},
			_installLayout(ext: LocalLayoutExt) {
				layoutExt = ext;
				facade.rolesChanged();
			},
			_installTable(ext: LocalTableExt) {
				tableExt = ext;
				facade.rolesChanged();
			},
			defaultChild: (p: string | null) =>
				(p === null ? undefined : cap.of.defaultChildOf(p)) ?? defaultType,
			rendersContent: (t: string) => cap.of.rendersContent(t),
			sync(value: JSONDoc = { children: [] }) {
				if (destroyed) throw new Error('sync: destroyed');
				if (readiness !== 'pending') return;
				facade.seed(value.children ?? [], value.data as JsonObj | undefined);
				readiness = 'local';
				const ls = [...readyListeners];
				readyListeners.clear();
				callEach('[edytor-document] ready', ls);
			},
			trackOrigin: (o: unknown) => void (!destroyed && trackedOrigins.add(o)),
			untrackOrigin: (o: unknown) => void (!destroyed && trackedOrigins.delete(o)),
			clearHistory: () => um.clear(),
			endHistory: () => void (!destroyed && um.end()),
			transact: <T>(cb: () => T, origin: unknown = transaction): T => doc.transact(cb, origin),
			onReady: (l: () => void) =>
				destroyed ? () => {} : (readyListeners.add(l), () => void readyListeners.delete(l)),
			onWritableChange: noopOff,
			onSyncRefused: noopOff,
			attachSync() {
				throw new Error(
					'Edytor: `sync` requires a CRDT document — pass `document={createDocument()}` or use `<CollaborativeEdytor />`.'
				);
			},
			destroy() {
				if (destroyed) return;
				destroyed = true;
				um.destroy();
				facade.dispose();
				readyListeners.clear();
				doc.destroy();
			}
		},
		api
	);

	if (options.semantics) localDoc.adoptSemantics({ ...options.semantics, defaultType: undefined });
	return localDoc as unknown as EdytorDocument;
};
