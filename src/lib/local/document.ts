import { callEach, getOr, id as genId } from '../utils.js';
import {
	cloneJsonSafe,
	isRecord,
	jsonEquals,
	sameItems,
	sanitizeSpec,
	sanitizeWireJson,
	type JSONBlock,
	type JSONDoc
} from '../utils/json.js';
import { applyDataPatches, arrayItemIds } from '../utils/dataPatch.js';
import { mergeSemantics, ownVal } from '../crdt/semantics.js';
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
type Patch = { t?: string; d?: JsonObj; s?: [BlockId | null, BlockId[], string]; x?: Piece[] };
/** Field-granular undo delta: `null`=remove, `{ f }`=create, plain `Patch`=patch subset of `Blk`. */
type Delta = null | { f: Blk } | Patch;
type Step = {
	b: Map<BlockId, [Delta, Delta]>;
	r?: [BlockId[], BlockId[]];
	d?: [JsonObj, JsonObj];
	t: Map<BlockId, [Slot | null, Slot | null]>;
};
type StackItem = { meta: Map<string, unknown>; o: unknown; steps: Step[] };
type OrderCache = {
	ids: BlockId[];
	at: Map<BlockId, number>;
	parent: Map<BlockId, BlockId | null>;
	idx: Map<BlockId, number>;
};
type Tx = {
	o: unknown;
	bb: Map<BlockId, Blk | null>;
	br?: BlockId[];
	bd?: JsonObj;
	bt: Map<BlockId, Slot | null>;
	bo: Map<BlockId | null, BlockId[]>;
	po?: OrderCache;
	pv: Map<BlockId, Destination>;
	tm: Set<BlockId>;
	tc: Set<BlockId>;
	dc: boolean;
};

const DEL = Symbol();
const chr = String.fromCharCode;
const rankBetween = (a: string | null, b: string | null): string => {
	if (b === null) {
		if (!a) return 'a0';
		const c = a.charCodeAt(0);
		if (c >= 97 && c < 122) {
			const n = c - 96;
			const v = parseInt(a.slice(1, 1 + n).padEnd(n, '0'), 36) + 1;
			const r =
				v >= 36 ** n ? chr(c + 1) + '0'.repeat(n + 1) : a[0]! + v.toString(36).padStart(n, '0');
			if (v && r > a) return r;
		}
	}
	if (a !== null && b !== null && a >= b) return `${a}V`;
	let out = '';
	for (let i = 0; i < 64; i++) {
		const x = a?.charCodeAt(i) || 48;
		const y = b === null ? 123 : b.charCodeAt(i) || 48;
		if (y - x > 1) return out + chr((x + y) >> 1);
		if (x < y) b = null;
		out += chr(x);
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

const mergePieces = (ps: readonly Piece[], checkClock: boolean): Piece[] => {
	const out: Piece[] = [];
	for (const p of ps) {
		if (p.kind === 'text' && !p.text) continue;
		const prev = out.at(-1);
		if (
			p.kind === 'text' &&
			prev?.kind === 'text' &&
			(!checkClock || prev.k + prev.text.length === p.k) &&
			jsonEquals(prev.marks, p.marks)
		) {
			out[out.length - 1] = { ...prev, text: prev.text + p.text };
		} else if (checkClock) {
			out.push(p);
		} else {
			const { k: _, ...run } = p;
			out.push(run as Piece);
		}
	}
	return out;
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

const wrapRefs = <T extends Record<string, (...args: never[]) => unknown>>(o: T): T => {
	const out = {} as T;
	for (const k in o) {
		const f = o[k] as unknown as (id: BlockId | null, ...rest: unknown[]) => unknown;
		(out as Record<string, unknown>)[k] = (id: BlockId | null, ...rest: unknown[]) =>
			f(ref(id), ...rest);
	}
	return out;
};

const posOf = (o: OrderCache, id: BlockId): Destination | null => {
	const index = o.idx.get(id);
	return index === undefined ? null : { parent: o.parent.get(id) ?? null, index };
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
	let destroyed = false;
	const defaultType = options.semantics?.defaultType ?? 'paragraph';
	let sem = mergeSemantics();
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
				const role = type === null ? undefined : ownVal(sem.roles, type);
				const own = type === null ? undefined : ownVal(sem.defaultChild, type);
				const renders = type === null || (ownVal(sem.rendersContent, type) ?? true);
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
				const lines = new Set<string>();
				const layouts: string[] = [];
				const items = new Set<string>();
				const rows = new Map<string, string>();
				const cells = new Set<string>();
				for (const t of Object.keys(sem.roles)) {
					const k = roles.of(t);
					if (k.line) lines.add(k.line);
					if (k.layout) (layouts.push(t), items.add(k.layout));
					if (k.table) {
						const cell = roles.of(k.table).child;
						rows.set(k.table, cell);
						cells.add(cell);
					}
				}
				return { lines, layouts, items, rows, cells };
			})())
	};

	const alloc = (n: number) => {
		const s = Math.max(1, n);
		clock += s;
		return clock - s;
	};

	let orderCache: OrderCache | null = null;
	const rawKids = (p: BlockId | null) => (p === null ? rootKids : (blocks.get(p)?.c ?? []));
	const displayType = (id: BlockId) => {
		const b = blocks.get(id);
		const p = b && b.p !== null ? blocks.get(b.p) : undefined;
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
		layoutExt ? layoutExt.expand(ids, getBlk, layoutOfType, childrenIds) : [...ids];

	const childrenIds = (parent: BlockId | null): BlockId[] => {
		if (parent === null) return expandLayouts(rootKids);
		const b = blocks.get(parent);
		if (!b || displayType(parent) !== undefined) return [];
		const r = roles.of(b.t);
		if (r.childless) return [];
		if (layoutExt && r.layout !== undefined) {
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

	const live = (id: BlockId) => getOrder().at.has(id);
	const hasBlock = (id: BlockId) => blocks.has(id) || tombs.has(id);
	const parentOf = (id: BlockId) => getOrder().parent.get(id) ?? null;
	const positionOf = (id: BlockId): Destination | null => posOf(getOrder(), id);
	const pathOf = (id: BlockId): number[] | null => {
		const o = getOrder();
		const path: number[] = [];
		for (let cur: BlockId | null = id; cur !== null; ) {
			const pos = posOf(o, cur);
			if (!pos) return null;
			path.unshift(pos.index);
			cur = pos.parent;
		}
		return path;
	};
	const ancestorsOf = (id: BlockId): BlockId[] => {
		const { parent } = getOrder();
		const out: BlockId[] = [];
		for (let p = parent.get(id) ?? null; p !== null; p = parent.get(p) ?? null) out.push(p);
		return out;
	};
	const tableColumns = (table: BlockId) =>
		tableExt ? tableExt.tableColumns(blocks.get(table)?.d) : null;
	const tableGrid = (table: BlockId) =>
		tableExt && rp.isTable(table) && live(table)
			? tableExt.tableGrid(table, getBlk, childrenIds, rp.isTableRow)
			: null;

	const step = (id: BlockId, dir: 1 | -1, policy?: OrderPolicy): BlockId | null => {
		const { ids, at } = getOrder();
		const i = at.get(id);
		if (i === undefined) return null;
		const open = policy?.sealed ? new Set(ancestorsOf(id)) : null;
		for (let j = i + dir; j >= 0 && j < ids.length; j += dir) {
			const isl = open && rp.islandOf(ids[j]!);
			if (!isl || open!.has(isl)) return ids[j]!;
		}
		return null;
	};
	const runs = (id: BlockId): readonly ContentRun[] => {
		const b = blocks.get(id);
		return b ? (b.r ??= mergePieces(b.x, false)) : [];
	};
	const displayLength = (id: BlockId) => {
		const b = blocks.get(id);
		return b ? (b.n ??= b.x.reduce((s, p) => s + pieceLen(p), 0)) : 0;
	};
	const mapRuns = (id: BlockId, json: boolean) =>
		runs(id).map((r) => {
			if (r.kind === 'text')
				return {
					...(json ? undefined : { kind: 'text' }),
					text: r.text,
					...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) })
				};
			const data = r.data !== undefined ? cloneJsonSafe(r.data) : json ? {} : undefined;
			return {
				...(json ? undefined : { kind: 'inline' }),
				id: r.id,
				type: r.type,
				...(data !== undefined && { data })
			};
		});
	const contentItems = (id: BlockId) => mapRuns(id, false) as ContentItem[];
	const contentJSON = (id: BlockId) => mapRuns(id, true);
	const serialize = (id: BlockId, json: boolean): ProjectedBlock | JSONBlock => {
		const content = mapRuns(id, json);
		const children = childrenIds(id).map((cid) => serialize(cid, json));
		return {
			type: blockTypeOf(id) ?? '',
			id,
			data: blockDataOf(id) ?? {},
			...(json
				? { ...(content.length && { content }), ...(children.length && { children }) }
				: { content, children })
		} as ProjectedBlock;
	};
	const projectBlock = (id: BlockId) => serialize(id, false) as ProjectedBlock;
	const blockJSON = (id: BlockId) => serialize(id, true) as JSONBlock;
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
		if (!(left ? o === 0 : o >= len)) {
			const idx = left ? o - 1 : o;
			let pos = 0;
			for (const p of b.x) {
				const sz = pieceLen(p);
				if (idx < pos + sz) return { b: id, a: { i: { c: 1, k: p.k + idx - pos }, a } };
				pos += sz;
			}
		}
		return { b: id, a: { i: null, a } };
	};
	const resolveAnchor = (anchor: DocAnchor): { blockId: BlockId; offset: number } | null => {
		if (typeof anchor?.b !== 'string' || !anchor.a) return null;
		const { a: assoc, i: item } = anchor.a;
		if (item !== null) {
			const hit = (bid: BlockId, b: Blk | undefined) => {
				if (!b || !live(bid)) return null;
				let pos = 0;
				for (const p of b.x) {
					const sz = pieceLen(p);
					if (item.k >= p.k && item.k < p.k + sz)
						return { blockId: bid, offset: pos + item.k - p.k + (assoc < 0 ? 1 : 0) };
					pos += sz;
				}
				return null;
			};
			const own = hit(anchor.b, blocks.get(anchor.b));
			if (own) return own;
			for (const [bid, b] of blocks) {
				const found = bid !== anchor.b && hit(bid, b);
				if (found) return found;
			}
			const del = delClocks.get(item.k);
			if (del && live(del.b))
				return { blockId: del.b, offset: Math.min(del.o, displayLength(del.b)) };
		}
		return live(anchor.b)
			? { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) }
			: null;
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
		const o = (tx.po ??= getOrder());
		for (const id of ids)
			if (!tx.pv.has(id)) {
				const p = posOf(o, id);
				if (p) tx.pv.set(id, p);
			}
	};
	const touchOrder = (p: BlockId | null) => {
		if (!tx || tx.bo.has(p)) return;
		if (p === null) {
			tx.br ??= [...rootKids];
			tx.bo.set(null, childrenIds(null));
			return;
		}
		touch(p);
		tx.bo.set(p, childrenIds(p));
		const pb = layoutExt ? blocks.get(p) : undefined;
		if (!pb) return;
		if (roles.of(pb.t).layout !== undefined) {
			preVis([p, ...childrenIds(p)]);
			for (const item of pb.c) preVis(childrenIds(item));
			touchOrder(pb.p);
		} else if (pb.p !== null && roles.of(blocks.get(pb.p)?.t ?? '').layout !== undefined)
			touchOrder(pb.p);
	};

	const setRanks = (arr: BlockId[], at: number, placed: BlockId[], del: number) => {
		const prev = blocks.get(arr[at - 1]!)?.k ?? null;
		const next = blocks.get(arr[at + del]!)?.k ?? null;
		const rebal = prev !== null && next !== null && prev >= next;
		let cur = prev;
		for (const cid of placed) {
			touch(cid);
			if (!rebal) cur = blocks.get(cid)!.k = rankBetween(cur, next);
		}
		if (placed.length > 1e4) {
			const tail = arr.splice(at + del);
			arr.length = at;
			for (const id of placed) arr.push(id);
			for (const id of tail) arr.push(id);
		} else arr.splice(at, del, ...placed);
		if (rebal)
			for (let r: string | null = null, i = 0; i < arr.length; i++) {
				const b = blocks.get(arr[i]!);
				if (b) (touch(arr[i]!), (r = b.k = rankBetween(r, null)));
			}
		orderCache = null;
	};

	const placeKids = (parent: BlockId | null, at: number, ids: BlockId[], del = 0) => {
		if (!ids.length && !del) return;
		touchOrder(parent);
		const arr = rawKids(parent);
		for (const cid of ids) (touch(cid), (blocks.get(cid)!.p = parent));
		setRanks(arr, Math.max(0, Math.min(at, arr.length)), ids, del);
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
		if (tombs.has(id)) (touchTomb(id), tombs.delete(id));
		const blk: Blk = {
			t,
			d: d ? cloneJsonSafe(d) : {},
			p,
			c: [],
			x: mergePieces(x, true),
			k: 'V'
		};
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
		const blk = makeBlk(spec.id, spec.type, spec.data, parent, spec.content?.map(makePiece) ?? []);
		out.push(spec.id);
		if (!spec.children?.length) return;
		if (roles.of(spec.type).childless) {
			for (const ch of spec.children) createSpec(ch, parent, out);
			return;
		}
		for (const ch of spec.children) createSpec(ch, spec.id, blk.c);
		let r: string | null = null;
		for (const cid of blk.c) r = blocks.get(cid)!.k = rankBetween(r, null);
	};
	const createSpecs = (specs: readonly BlockSpec[], parent: BlockId | null): BlockId[] => {
		const out: BlockId[] = [];
		for (const s of specs) createSpec(s, parent, out);
		return out;
	};

	const setPieces = (id: BlockId, b: Blk, ps: Piece[]) => {
		b.x = mergePieces(ps, true);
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

	const writeStep = (w: PlanStep) => {
		const wid = 'id' in w ? w.id : undefined;
		const b = wid !== undefined ? blocks.get(wid) : undefined;
		if (wid !== undefined && !b) return;
		switch (w.op) {
			case 'insertBlocks':
				return placeKids(w.parent, w.index, createSpecs(w.specs, w.parent));
			case 'moveBlocks': {
				preVis(w.ids);
				const moved = new Set(w.ids);
				for (const p of new Set(w.ids.flatMap((id) => (blocks.has(id) ? [blocks.get(id)!.p] : []))))
					(touchOrder(p), unlinkMany(p, moved));
				return placeKids(w.parent, w.index, w.ids);
			}
			case 'deleteBlock': {
				const rem = new Set(w.removes);
				const p = b!.p;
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
				const at = rawKids(p).indexOf(w.id);
				if (at >= 0) placeKids(p, at, promoted, 1);
				else orderCache = null;
				return;
			}
			case 'splitBlock': {
				touch(w.id);
				const [l, r] = splitPieces(b!.x, w.offset);
				setPieces(w.id, b!, l);
				makeBlk(w.newId, w.tail.type, w.tail.data, w.parent, r);
				return placeKids(w.parent, w.index, [w.newId]);
			}
			case 'mergeBlocks': {
				const from = blocks.get(w.from);
				const into = blocks.get(w.into);
				if (!from || !into) return;
				if (from.c.length) {
					preVis(from.c);
					touchOrder(w.from);
					placeKids(w.into, into.c.length, from.c);
					from.c = [];
				}
				touch(w.into);
				setPieces(w.into, into, [...into.x, ...from.x]);
				touchOrder(from.p);
				unlinkMany(from.p, new Set([w.from]));
				killBlk(w.from, from);
				orderCache = null;
				return;
			}
			case 'setBlockType': {
				if (b!.t === w.type) return;
				touch(w.id);
				const o = roles.of(b!.t);
				const n = roles.of(w.type);
				const st =
					o.childless !== n.childless ||
					o.line !== n.line ||
					o.layout !== n.layout ||
					o.table !== n.table;
				if (st) touchOrder(w.id);
				if (o.line !== n.line && b!.c.length)
					for (const cid of b!.c) (touchOrder(cid), tx?.tm.add(cid));
				if (!o.childless && n.childless && b!.c.length) {
					const moved = b!.c;
					b!.c = [];
					preVis(moved);
					const at = rawKids(b!.p).indexOf(w.id);
					placeKids(b!.p, at < 0 ? Infinity : at + 1, moved);
				}
				b!.t = w.type;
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
				touch(w.id);
				if (w.inlineId !== undefined)
					return setPieces(
						w.id,
						b!,
						b!.x.map((r) => (r.kind === 'inline' && r.id === w.inlineId ? { ...r, data: next } : r))
					);
				const tc = !!tableExt && rp.isTable(w.id) && tableExt.columnsChanged(b!.d, next);
				const cm = rp.isTableCell(w.id);
				if (tc) for (const row of b!.c) touchOrder(row);
				else if (cm) touchOrder(b!.p);
				b!.d = next;
				tx?.tm.add(w.id);
				if (tx && !trackedOrigins.has(tx.o) && !um.undoing && !um.redoing)
					for (const st of [um.undoStack, um.redoStack])
						for (const it of st)
							for (const s of it.steps)
								for (const d of s.b.get(w.id) ?? []) {
									const patched = d && 'f' in d && applyDataPatches(d.f.d, w.ops);
									if (patched) d.f.d = patched;
								}
				if (tc || cm) orderCache = null;
				return;
			}
			case 'insertText':
			case 'insertInline': {
				if (w.op === 'insertText' && !w.text) return;
				return editPieces(w.id, b!, w.offset, 0, () => [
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
				if (len <= 0) return;
				return editPieces(w.id, b!, w.offset, len, (rem) => {
					for (const p of rem)
						for (let i = 0; i < pieceLen(p); i++) delClocks.set(p.k + i, { b: w.id, o: w.offset });
					if (delClocks.size > 4096) {
						let n = delClocks.size - 2048;
						for (const k of delClocks.keys()) if ((delClocks.delete(k), --n <= 0)) break;
					}
					return [];
				});
			}
			case 'formatRange':
				if (w.length > 0)
					editPieces(w.id, b!, w.offset, w.length, (mid) =>
						mid.map((i): Piece => {
							if (i.kind !== 'text') return i;
							const m = cleanMarks({ ...i.marks, ...w.marks });
							return { kind: 'text', text: i.text, k: i.k, ...(m && { marks: m }) };
						})
					);
				return;
		}
	};

	// ── Field-granular local UndoManager ────────────────────────
	const undoListeners = new Set<(e: { stackItem: StackItem }) => void>();

	const diffBlk = (a: Blk | null, b: Blk | null): [Delta, Delta] | null => {
		if (!a && !b) return null;
		if (!a || !b) return a ? [{ f: a }, null] : [null, { f: b! }];
		const p: [Patch, Patch] = [{}, {}];
		let any = false;
		if (a.t !== b.t) ((p[0].t = a.t), (p[1].t = b.t), (any = true));
		if (!jsonEquals(a.d, b.d)) {
			const d: [JsonObj, JsonObj] = [Object.create(null), Object.create(null)];
			for (const k of new Set([...Object.keys(a.d), ...Object.keys(b.d)]))
				if (!jsonEquals(a.d[k], b.d[k])) {
					d[0][k] = Object.hasOwn(a.d, k) ? a.d[k] : DEL;
					d[1][k] = Object.hasOwn(b.d, k) ? b.d[k] : DEL;
				}
			((p[0].d = d[0]), (p[1].d = d[1]), (any = true));
		}
		if (a.p !== b.p || a.k !== b.k || !sameItems(a.c, b.c))
			((p[0].s = [a.p, a.c, a.k]), (p[1].s = [b.p, b.c, b.k]), (any = true));
		if (!jsonEquals(a.x, b.x)) ((p[0].x = a.x), (p[1].x = b.x), (any = true));
		return any ? p : null;
	};

	const applyPatch = (cur: Blk, d: Patch, id: BlockId) => {
		if (d.t !== undefined) ((cur.t = d.t), tx?.tm.add(id));
		if (d.d !== undefined) {
			const next = { ...cur.d };
			for (const [k, v] of Object.entries(d.d))
				if (v === DEL) delete next[k];
				else next[k] = cloneJsonSafe(v);
			cur.d = next;
			tx?.tm.add(id);
		}
		if (d.s) [cur.p, cur.c, cur.k] = [d.s[0], [...d.s[1]], d.s[2]];
		if (d.x) ((cur.x = [...d.x]), (cur.r = cur.n = undefined), tx?.tc.add(id));
	};
	const notifyUndo = (stackItem: StackItem) => {
		for (const fn of [...undoListeners]) fn({ stackItem });
	};

	const restore = (s: Step, dir: 0 | 1) => {
		const ps = new Set<BlockId | null>(s.r ? [null] : []);
		const pvIds: BlockId[] = [];
		for (const [id, pair] of s.b) {
			const d = pair[dir];
			const cur = blocks.get(id);
			const struct = !d || 'f' in d || !!(d.s || d.t !== undefined || d.d);
			if (cur && d && (struct || s.r)) pvIds.push(id);
			if (cur && struct) {
				ps.add(cur.p).add(id);
				if (roles.of(cur.t).table) for (const row of cur.c) ps.add(row);
			}
			if (d && ('f' in d || d.s)) ps.add('f' in d ? d.f.p : d.s![0]);
		}
		if (pvIds.length) preVis(pvIds);
		for (const p of ps) touchOrder(p);
		if (s.r) rootKids = [...s.r[dir]];
		for (const [id, pair] of s.b) {
			const d = pair[dir];
			touch(id);
			if (!d) blocks.delete(id);
			else if ('f' in d) blocks.set(id, cloneBlk(d.f));
			else if (blocks.has(id)) applyPatch(blocks.get(id)!, d, id);
		}
		for (const [id, pair] of s.t) {
			const slot = pair[dir];
			touchTomb(id);
			if (slot) tombs.set(id, slot);
			else tombs.delete(id);
		}
		if (s.d) {
			if (tx) ((tx.bd ??= cloneJsonSafe(docDataObj)), (tx.dc = true));
			docDataObj = cloneJsonSafe(s.d[dir]);
		}
		if (s.r || ps.size) orderCache = null;
	};

	const replay = (dir: 0 | 1): StackItem | null => {
		const item = (dir ? um.redoStack : um.undoStack).pop();
		if (!item) return null;
		const flag = dir ? 'redoing' : 'undoing';
		um[flag] = true;
		um.currStackItem = item;
		um.lastChange = 0;
		try {
			doc.transact(() => {
				if (tx) tx.po ??= getOrder();
				const list = dir ? item.steps : [...item.steps].reverse();
				for (const s of list) restore(s, dir);
			}, um);
			const next: StackItem = { ...item, meta: new Map() };
			(dir ? um.undoStack : um.redoStack).push(next);
			notifyUndo(next);
		} finally {
			um[flag] = false;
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
		undo: () => replay(0),
		redo: () => replay(1),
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
		if (!trackedOrigins.has(t.o) || um.undoing || um.redoing || !um.captureTransaction(trObj))
			return;
		const b = new Map<BlockId, [Delta, Delta]>();
		for (const [id, before] of t.bb) {
			const pair = diffBlk(before, blocks.has(id) ? cloneBlk(blocks.get(id)!) : null);
			if (pair) b.set(id, pair);
		}
		const rc = t.br !== undefined && !sameItems(t.br, rootKids);
		const dc = t.bd !== undefined && !jsonEquals(t.bd, docDataObj);
		if (!b.size && !rc && !dc) return;
		const tm = new Map<BlockId, [Slot | null, Slot | null]>();
		for (const [id, s] of t.bt) tm.set(id, [s, tombs.get(id) ?? null]);
		const stepRec: Step = {
			b,
			...(rc && { r: [t.br!, [...rootKids]] }),
			...(dc && { d: [t.bd!, cloneJsonSafe(docDataObj)] }),
			t: tm
		};
		const now = Date.now();
		let item = um.undoStack.at(-1);
		if (item && um.lastChange > 0 && now - um.lastChange < um.captureTimeout && item.o === t.o)
			item.steps.push(stepRec);
		else {
			item = { meta: new Map(), o: t.o, steps: [stepRec] };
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
		for (const [p, prev] of t.bo) {
			const alive = p === null || live(p);
			const curr = alive ? childrenIds(p) : EMPTY_IDS;
			if (!sameItems(prev, curr)) {
				dirty = true;
				if (emit) {
					orderMap.set(p, alive ? Object.freeze(curr) : EMPTY_IDS);
					for (const id of prev) if (!live(id)) removed.add(id);
				}
			}
		}
		if (t.pv.size && (emit || !dirty)) {
			const o = getOrder();
			for (const [id, p] of t.pv) {
				const n = posOf(o, id);
				if (n && (p.parent !== n.parent || p.index !== n.index)) ((dirty = true), moved.add(id));
			}
		}
		for (const id of t.tm)
			if (live(id) && !added.has(id))
				((dirty = true), emit && meta.set(id, { type: blockTypeOf(id)!, data: blockDataOf(id) }));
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
				bb: new Map(),
				bt: new Map(),
				bo: new Map(),
				pv: new Map(),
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
		orderInfo: getOrder,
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

	const apply = (p: Prepared): OpResult => {
		if (destroyed) throw new Error('document: destroyed');
		if (!('writes' in p)) return p;
		if (p.version !== version) throw new Error('[edytor-doc] stale plan');
		if (!p.writes.length) return NOOP;
		return doc.transact(() => {
			for (const w of p.writes) writeStep(w);
			version++;
			return { status: 'applied', ids: p.ids };
		});
	};

	const api: DocumentOperations = {
		...wrapRefs({
			...core,
			...ops.publicPreds,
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
		order: () => getOrder().ids,
		compare: (a, b) => {
			const { at } = getOrder();
			return (at.get(ref(a)) ?? Infinity) - (at.get(ref(b)) ?? Infinity) || 0;
		},
		resolveAnchor,
		onChange: (l) => (changeListeners.add(l), () => void changeListeners.delete(l)),
		...applied(ops.prepare, apply),
		...ops.api,
		apply,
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
					placeKids(null, 0, createSpecs(seeded, null));
				}, 'seed');
			},
			dispose: () => changeListeners.clear(),
			createUndoManager: () => um as unknown as YUndoManager,
			followUndo: (a: DocAnchor) => a,
			rolesChanged: () => {
				kindsCache = new Map();
				declaredCache = undefined;
				orderCache = null;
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
			access: 'write' as 'write' | 'suggest' | 'comment' | 'read',
			get ready() {
				return readiness !== 'pending';
			},
			get readiness() {
				return readiness;
			},
			get destroyed() {
				return destroyed;
			},
			get writable() {
				return !destroyed && (localDoc.access === 'write' || localDoc.access === 'suggest');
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
					(p) => void apply(ops.prepare.patchData(null, p)),
					() => []
				));
			},
			adoptSemantics(incoming: DocumentSemanticsConfig) {
				sem = mergeSemantics(sem, incoming);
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
			defaultChild: (p: string | null) => roles.of(p).child,
			rendersContent: (t: string) => roles.of(t).rendersContent,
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
