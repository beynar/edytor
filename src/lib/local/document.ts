import { callEach, getOr, id as genId } from '../utils.js';
import {
	cloneJsonSafe,
	isRecord,
	jsonBlockToSpec,
	jsonEquals,
	sanitizeSpec,
	sanitizeWireJson,
	type JSONBlock,
	type JSONDoc
} from '../utils/json.js';
import { applyDataPatches, arrayItemIds } from '../utils/dataPatch.js';
import { facadeConfigOf, mergeSemantics } from '../crdt/semantics.js';
import { propsProxy } from '../crdt/props.js';
import { columnIds, listedColumns, unlistedOrder } from '../crdt/tables.js';
import { applied, EMPTY_IDS, NOOP, ref } from '../crdt/doc/plan.js';
import { docOps } from '../crdt/doc/ops.js';
import type { DocumentOperations } from '../crdt/operations.js';
import type { DataPatch } from '../crdt/data.js';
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
	r: ContentRun[];
	n: number;
	k: string;
};
type Slot = { parent: BlockId | null; rank: string };
/** Field-granular undo delta: op `1`=create(`f`), `-1`=remove, `0`=patch subset of `Blk`. */
type Delta = { op: -1 | 0 | 1; f?: Blk; t?: string; d?: JsonObj; p?: BlockId | null; c?: BlockId[]; k?: string; x?: Piece[]; r?: ContentRun[]; n?: number };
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
type Tx = {
	o: unknown;
	w: boolean;
	bb: Map<BlockId, Blk | null>;
	br?: BlockId[];
	bd?: JsonObj;
	bt: Map<BlockId, Slot | null>;
	bo: Map<BlockId | null, BlockId[]>;
	pv: Map<BlockId, Destination>;
	tp: Set<BlockId | null>;
	tm: Set<BlockId>;
	tc: Set<BlockId>;
	dc: boolean;
};

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const rankBetween = (a: string | null, b: string | null): string => {
	if (a !== null && b !== null && a >= b) return `${a}V`;
	const lo = a ?? '';
	const hi = b ?? '';
	let out = '';
	for (let i = 0; i < 64; i++) {
		const x = i < lo.length ? DIGITS.indexOf(lo[i]!) : 0;
		const y = b === null ? 62 : i < hi.length ? DIGITS.indexOf(hi[i]!) : 0;
		if (y - x > 1) return out + DIGITS[(x + y) >> 1]!;
		out += DIGITS[x]!;
	}
	return `${lo}V`;
};

const cleanMarks = (m?: Record<string, unknown>): Record<string, unknown> | undefined => {
	if (!m) return undefined;
	let o: Record<string, unknown> | undefined;
	for (const [k, v] of Object.entries(m)) if (v != null) (o ??= {})[k] = cloneJsonSafe(v);
	return o;
};

const normPieces = (ps: Piece[]): { x: Piece[]; r: ContentRun[]; n: number } => {
	const x: Piece[] = [];
	const r: ContentRun[] = [];
	let n = 0;
	for (const p of ps) {
		if (p.kind === 'inline') {
			x.push(p);
			r.push(p.data !== undefined ? { kind: 'inline', id: p.id, type: p.type, data: p.data } : { kind: 'inline', id: p.id, type: p.type });
			n++;
			continue;
		}
		if (!p.text) continue;
		n += p.text.length;
		const px = x.at(-1);
		if (px?.kind === 'text' && px.k + px.text.length === p.k && jsonEquals(px.marks, p.marks))
			x[x.length - 1] = { ...px, text: px.text + p.text };
		else x.push(p);
		const pr = r.at(-1);
		if (pr?.kind === 'text' && jsonEquals(pr.marks, p.marks))
			r[r.length - 1] = { ...pr, text: pr.text + p.text };
		else r.push(p.marks !== undefined ? { kind: 'text', text: p.text, marks: p.marks } : { kind: 'text', text: p.text });
	}
	return { x, r, n };
};

const splitPieces = (ps: readonly Piece[], at: number): [Piece[], Piece[]] => {
	const l: Piece[] = [];
	const r: Piece[] = [];
	let pos = 0;
	for (const p of ps) {
		const sz = p.kind === 'text' ? p.text.length : 1;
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
	r: [...b.r],
	n: b.n,
	k: b.k
});

const patchBlk = (b: Blk, d: Delta): Blk => ({
	t: d.t ?? b.t,
	d: d.d !== undefined ? cloneJsonSafe(d.d) : b.d,
	p: d.c !== undefined ? d.p! : b.p,
	c: d.c !== undefined ? [...d.c] : b.c,
	k: d.c !== undefined ? d.k! : b.k,
	x: d.x !== undefined ? [...d.x] : b.x,
	r: d.x !== undefined ? [...d.r!] : b.r,
	n: d.x !== undefined ? d.n! : b.n
});

const byRef =
	<I extends BlockId | null, A extends unknown[], R>(f: (id: I, ...rest: A) => R) =>
	(id: I, ...rest: A): R =>
		f(ref(id), ...rest);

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
				const rows = new Map(all.flatMap((k) => (k.table ? [[k.table, roles.of(k.table).child]] : [])));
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

	let orderCache: { ids: BlockId[]; at: Map<BlockId, number>; parent: Map<BlockId, BlockId | null> } | null = null;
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
	const kindOf = (id: BlockId) => {
		const t = blockTypeOf(id);
		return t === undefined ? undefined : roles.of(t);
	};
	const isVoid = (id: BlockId) => kindOf(id)?.childless === true;
	const isIsland = (id: BlockId) => kindOf(id)?.island === true;
	const isLines = (id: BlockId) => kindOf(id)?.line !== undefined;
	const isLayout = (id: BlockId) => kindOf(id)?.layout !== undefined;
	const itemKindOf = (id: BlockId) => kindOf(id)?.layout;
	const isTable = (id: BlockId) => kindOf(id)?.table !== undefined;
	const isRowKind = (t: string | undefined) => t !== undefined && roles.declared().rows.has(t);
	const isCellKind = (t: string | undefined) => t !== undefined && roles.declared().cells.has(t);
	const isTableRow = (id: BlockId) => {
		const b = blocks.get(id);
		const p = b && b.p !== null ? blocks.get(b.p) : undefined;
		return p !== undefined && b!.t === roles.of(p.t).table;
	};
	const isTableCell = (id: BlockId) => {
		const b = blocks.get(id);
		return !!b && b.p !== null && isTableRow(b.p) && b.t === kindOf(b.p)!.child;
	};

	const shownLayoutItems = (id: BlockId) => {
		const b = blocks.get(id);
		const item = b && roles.of(b.t).layout;
		return item ? b.c.filter((cid) => blocks.get(cid)?.t === item && childrenIds(cid).length > 0) : [];
	};
	const expandLayouts = (ids: readonly BlockId[]): BlockId[] =>
		ids.flatMap((cid) => {
			const cb = blocks.get(cid);
			if (!cb) return [];
			if (roles.of(cb.t).layout === undefined) return [cid];
			const items = shownLayoutItems(cid);
			return items.length >= 2 ? [cid] : items.length === 1 ? childrenIds(items[0]!) : [];
		});

	const rowCellMap = (cells: readonly BlockId[]) => {
		const by = new Map<string, BlockId>();
		for (const cid of cells) {
			const col = blocks.get(cid)?.d.column;
			if (typeof col === 'string' && !by.has(col)) by.set(col, cid);
		}
		return by;
	};
	const childrenIds = (parent: BlockId | null): BlockId[] => {
		if (parent === null) return expandLayouts(rootKids);
		const b = blocks.get(parent);
		if (!b || (b.p !== null && isLines(b.p))) return [];
		const r = roles.of(b.t);
		if (r.childless) return [];
		if (r.layout !== undefined) {
			const items = shownLayoutItems(parent);
			return items.length >= 2 ? items : [];
		}
		if (r.table !== undefined) return b.c.filter((cid) => blocks.get(cid)?.t === r.table);
		if (isTableRow(parent)) {
			const table = blocks.get(b.p!);
			const listed = table ? listedColumns(table.d) : null;
			const cells = b.c.filter((cid) => blocks.get(cid)?.t === r.child);
			if (!listed) return cells;
			const by = rowCellMap(cells);
			const ids = new Set(listed);
			return [...ids, ...unlistedOrder([...by.keys()].filter((c) => !ids.has(c)))].flatMap((c) =>
				by.has(c) ? [by.get(c)!] : []
			);
		}
		return expandLayouts(b.c);
	};

	const getOrder = () => {
		if (orderCache) return orderCache;
		const ids: BlockId[] = [];
		const at = new Map<BlockId, number>();
		const parent = new Map<BlockId, BlockId | null>();
		const walk = (p: BlockId | null) => {
			for (const cid of childrenIds(p)) {
				at.set(cid, ids.length);
				parent.set(cid, p);
				ids.push(cid);
				walk(cid);
			}
		};
		walk(null);
		return (orderCache = { ids, at, parent });
	};

	const live = (id: BlockId) => getOrder().at.has(id);
	const hasBlock = (id: BlockId) => blocks.has(id) || tombs.has(id);
	const parentOf = (id: BlockId) => getOrder().parent.get(id) ?? null;
	const positionOf = (id: BlockId): Destination | null => {
		if (!live(id)) return null;
		const parent = parentOf(id);
		const index = childrenIds(parent).indexOf(id);
		return index < 0 ? null : { parent, index };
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
		const { parent } = getOrder();
		for (let p = parent.get(id) ?? null; p !== null; p = parent.get(p) ?? null) out.push(p);
		return out;
	};
	const islandOf = (id: BlockId) => ancestorsOf(id).find(isIsland) ?? null;
	const insideIsland = (id: BlockId) => islandOf(id) !== null;
	const isLine = (id: BlockId) => {
		const p = parentOf(id);
		return p !== null && isLines(p);
	};
	const isLayoutItem = (id: BlockId) => {
		const p = parentOf(id);
		return p !== null && blockTypeOf(id) === itemKindOf(p);
	};
	const holdsLayout = (id: BlockId): boolean => isLayout(id) || childrenIds(id).some(holdsLayout);
	const insideItem = (id: BlockId) => isLayoutItem(id) || ancestorsOf(id).some(isLayoutItem);
	const tableOf = (id: BlockId) =>
		isTable(id) ? id : isTableRow(id) ? blocks.get(id)!.p : isTableCell(id) ? blocks.get(blocks.get(id)!.p!)!.p : null;
	const tableColumns = (table: BlockId) => {
		const d = blocks.get(table)?.d;
		const ids = columnIds(d);
		return (
			ids &&
			listedColumns(d)!.map((id) => {
				const w = (d!.columns as { width?: unknown }[])[ids.indexOf(id)]!.width;
				return typeof w === 'number' && Number.isFinite(w) ? { id, width: w } : { id };
			})
		);
	};
	const tableGrid = (table: BlockId) => {
		if (!isTable(table) || !live(table)) return null;
		const listed = tableColumns(table);
		const rows = childrenIds(table).filter(isTableRow);
		if (!listed) {
			const cells = rows.map(childrenIds);
			const columns = Array.from({ length: Math.max(0, ...cells.map((c) => c.length)) }, (_, i) => `${i}`);
			return { columns, rows: rows.map((id, i) => ({ id, cells: columns.map((_, j) => cells[i]![j] ?? null) })) };
		}
		const ids = new Set(listed.map((c) => c.id));
		const shown = rows.map((id) => ({ id, by: rowCellMap(childrenIds(id)) }));
		const columns = [...ids, ...unlistedOrder(shown.flatMap(({ by }) => [...by.keys()].filter((c) => !ids.has(c))))];
		return { columns, rows: shown.map(({ id, by }) => ({ id, cells: columns.map((c) => by.get(c) ?? null) })) };
	};

	const step = (id: BlockId, dir: 1 | -1, policy?: OrderPolicy): BlockId | null => {
		const { ids, at } = getOrder();
		const i = at.get(id);
		if (i === undefined) return null;
		const open = policy?.sealed ? new Set(ancestorsOf(id)) : null;
		for (let j = i + dir; j >= 0 && j < ids.length; j += dir) {
			const isl = open && islandOf(ids[j]!);
			if (!isl || open!.has(isl)) return ids[j]!;
		}
		return null;
	};
	const runs = (id: BlockId): readonly ContentRun[] => blocks.get(id)?.r ?? [];
	const displayLength = (id: BlockId) => blocks.get(id)?.n ?? 0;
	const contentItems = (id: BlockId): ContentItem[] =>
		runs(id).map((r) =>
			r.kind === 'text'
				? { kind: 'text', text: r.text, ...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) }) }
				: { kind: 'inline', id: r.id, type: r.type, ...(r.data !== undefined && { data: cloneJsonSafe(r.data) }) }
		);
	const contentJSON = (id: BlockId) =>
		runs(id).map((r) =>
			r.kind === 'text'
				? { text: r.text, ...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) }) }
				: { id: r.id, type: r.type, data: r.data === undefined ? {} : cloneJsonSafe(r.data) }
		);
	const projectBlock = (id: BlockId): ProjectedBlock => ({
		id,
		type: blockTypeOf(id) ?? '',
		data: blockDataOf(id) ?? {},
		content: contentItems(id),
		children: childrenIds(id).map(projectBlock)
	});
	const blockJSON = (id: BlockId): JSONBlock => {
		const content = contentJSON(id) as JSONBlock['content'] & unknown[];
		const children = childrenIds(id);
		return {
			type: blockTypeOf(id) ?? '',
			id,
			data: (blockDataOf(id) ?? {}) as JSONBlock['data'],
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
			const sz = p.kind === 'text' ? p.text.length : 1;
			if (k >= p.k && k < p.k + sz) return pos + (k - p.k);
			pos += sz;
		}
		return -1;
	};
	const anchorAt = (id: BlockId, offset: number, aff: AnchorAffinity = 'left'): DocAnchor | null => {
		const b = blocks.get(id);
		if (!b || !live(id)) return null;
		const o = Math.max(0, Math.min(offset, b.n));
		const left = aff === 'left';
		if (left ? o === 0 : o >= b.n) return { b: id, a: { i: null, a: left ? -1 : 0 } };
		const idx = left ? o - 1 : o;
		let pos = 0;
		for (const p of b.x) {
			const sz = p.kind === 'text' ? p.text.length : 1;
			if (idx < pos + sz) return { b: id, a: { i: { c: 1, k: p.k + idx - pos }, a: left ? -1 : 0 } };
			pos += sz;
		}
		return { b: id, a: { i: null, a: left ? -1 : 0 } };
	};
	const resolveAnchor = (anchor: DocAnchor): { blockId: BlockId; offset: number } | null => {
		if (!anchor || typeof anchor.b !== 'string' || !anchor.a) return null;
		const assoc = anchor.a.a;
		const item = anchor.a.i;
		if (item === null) return live(anchor.b) ? { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) } : null;
		const home = blocks.get(anchor.b);
		if (home && live(anchor.b)) {
			const at = findClock(home, item.k);
			if (at >= 0) return { blockId: anchor.b, offset: assoc < 0 ? at + 1 : at };
		}
		for (const [bid, b] of blocks) {
			if (bid === anchor.b || !live(bid)) continue;
			const at = findClock(b, item.k);
			if (at >= 0) return { blockId: bid, offset: assoc < 0 ? at + 1 : at };
		}
		const del = delClocks.get(item.k);
		if (del && live(del.b)) return { blockId: del.b, offset: Math.min(del.o, displayLength(del.b)) };
		return live(anchor.b) ? { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) } : null;
	};

	let tx: Tx | null = null;
	const emitDoc = (name: string, ...args: unknown[]) => {
		const s = docListeners.get(name);
		if (s?.size) for (const fn of [...s]) fn(...args);
	};
	const touch = (id: BlockId) => {
		if (tx && !tx.bb.has(id)) tx.bb.set(id, blocks.has(id) ? cloneBlk(blocks.get(id)!) : null);
	};
	const touchTomb = (id: BlockId) => {
		if (tx && !tx.bt.has(id)) tx.bt.set(id, tombs.get(id) ?? null);
	};
	const preVis = (ids: Iterable<BlockId>) => {
		if (!tx) return;
		for (const id of ids) {
			if (tx.pv.has(id)) continue;
			const pos = positionOf(id);
			if (pos) tx.pv.set(id, pos);
		}
	};
	const touchOrder = (p: BlockId | null) => {
		if (!tx) return;
		if (p === null) {
			if (tx.br === undefined) tx.br = [...rootKids];
			if (!tx.bo.has(null)) tx.bo.set(null, childrenIds(null));
			tx.tp.add(null);
			return;
		}
		touch(p);
		if (!tx.bo.has(p)) tx.bo.set(p, childrenIds(p));
		tx.tp.add(p);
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
		arr.splice(at, del, ...placed);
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
		for (const cid of ids) blocks.get(cid)!.p = parent;
		setRanks(arr, Math.max(0, Math.min(index, arr.length)), ids, 0);
	};

	const createSpec = (spec: BlockSpec, parent: BlockId | null): BlockId => {
		touch(spec.id);
		if (tombs.has(spec.id)) (touchTomb(spec.id), tombs.delete(spec.id));
		const norm = normPieces(
			(spec.content ?? []).map((i): Piece =>
				i.kind === 'text'
					? { kind: 'text', text: i.text, k: alloc(i.text.length), ...(cleanMarks(i.marks) && { marks: cleanMarks(i.marks) }) }
					: { kind: 'inline', id: i.id, type: i.type, k: alloc(1), ...(i.data !== undefined && { data: cloneJsonSafe(i.data) }) }
			)
		);
		const blk: Blk = { t: spec.type, d: cloneJsonSafe(spec.data ?? {}), p: parent, c: [], ...norm, k: 'V' };
		blocks.set(spec.id, blk);
		if (spec.children?.length) {
			let r: string | null = null;
			for (const ch of spec.children) {
				const cid = createSpec(ch, spec.id);
				r = blocks.get(cid)!.k = rankBetween(r, null);
				blk.c.push(cid);
			}
		}
		return spec.id;
	};

	const setPieces = (id: BlockId, b: Blk, ps: Piece[]) => {
		const norm = normPieces(ps);
		b.x = norm.x;
		b.r = norm.r;
		b.n = norm.n;
		tx?.tc.add(id);
	};

	const writeStep = (w: PlanStep) => {
		if (tx) tx.w = true;
		switch (w.op) {
			case 'insertBlocks':
				return insertKids(w.parent, w.index, w.specs.map((s) => createSpec(s, w.parent)));
			case 'moveBlocks': {
				preVis(w.ids);
				for (const id of w.ids) {
					const b = blocks.get(id);
					if (!b) continue;
					touchOrder(b.p);
					const arr = rawKids(b.p);
					const i = arr.indexOf(id);
					if (i >= 0) arr.splice(i, 1);
				}
				return insertKids(w.parent, w.index, w.ids);
			}
			case 'deleteBlock': {
				const rem = new Set(w.removes);
				const root = blocks.get(w.id);
				if (!root) return;
				const p = root.p;
				touchOrder(p);
				const arr = rawKids(p);
				const at = arr.indexOf(w.id);
				const promoted: BlockId[] = [];
				const walk = (bid: BlockId) => {
					const b = blocks.get(bid);
					if (!b) return;
					preVis([bid, ...b.c]);
					touch(bid);
					if (b.c.length) touchOrder(bid);
					for (const cid of b.c) if (rem.has(cid)) walk(cid); else promoted.push(cid);
					touchTomb(bid);
					tombs.set(bid, { parent: b.p, rank: b.k });
					blocks.delete(bid);
				};
				walk(w.id);
				if (at >= 0) {
					for (const pid of promoted) blocks.get(pid)!.p = p;
					setRanks(arr, at, promoted, 1);
				} else orderCache = null;
				return;
			}
			case 'splitBlock': {
				const b = blocks.get(w.id);
				if (!b) return;
				touch(w.id);
				const [l, r] = splitPieces(b.x, w.offset);
				setPieces(w.id, b, l);
				touch(w.newId);
				if (tombs.has(w.newId)) (touchTomb(w.newId), tombs.delete(w.newId));
				blocks.set(w.newId, { t: w.tail.type, d: cloneJsonSafe(w.tail.data ?? {}), p: w.parent, c: [], ...normPieces(r), k: 'V' });
				return insertKids(w.parent, w.index, [w.newId]);
			}
			case 'mergeBlocks': {
				const from = blocks.get(w.from);
				const into = blocks.get(w.into);
				if (!from || !into) return;
				preVis([w.from, ...from.c]);
				touch(w.into);
				setPieces(w.into, into, [...into.x, ...from.x]);
				if (from.c.length) {
					touchOrder(w.from);
					insertKids(w.into, into.c.length, [...from.c]);
					from.c = [];
				}
				touchOrder(from.p);
				const arr = rawKids(from.p);
				const i = arr.indexOf(w.from);
				if (i >= 0) arr.splice(i, 1);
				touch(w.from);
				touchTomb(w.from);
				tombs.set(w.from, { parent: from.p, rank: from.k });
				blocks.delete(w.from);
				orderCache = null;
				return;
			}
			case 'setBlockType': {
				const b = blocks.get(w.id);
				if (!b || b.t === w.type) return;
				touch(w.id);
				const o = roles.of(b.t);
				const n = roles.of(w.type);
				const st = o.childless !== n.childless || o.line !== n.line || o.layout !== n.layout || o.table !== n.table;
				if (st) touchOrder(w.id);
				b.t = w.type;
				tx?.tm.add(w.id);
				if (st) orderCache = null;
				return;
			}
			case 'patchData': {
				if (w.id === undefined) {
					const next = applyDataPatches(docDataObj, w.ops);
					if (!next || jsonEquals(docDataObj, next)) return;
					if (tx) ((tx.bd ??= cloneJsonSafe(docDataObj)), (tx.dc = true));
					docDataObj = next;
					return;
				}
				const b = blocks.get(w.id);
				if (!b) return;
				if (w.inlineId !== undefined) {
					const idx = b.x.findIndex((r) => r.kind === 'inline' && r.id === w.inlineId);
					if (idx < 0) return;
					const a = b.x[idx] as Extract<Piece, { kind: 'inline' }>;
					const next = applyDataPatches(a.data ?? {}, w.ops);
					if (!next || jsonEquals(a.data ?? {}, next)) return;
					touch(w.id);
					return setPieces(w.id, b, b.x.map((r, i) => (i === idx ? { ...a, data: next } : r)));
				}
				const next = applyDataPatches(b.d, w.ops);
				if (!next || jsonEquals(b.d, next)) return;
				touch(w.id);
				const tc = isTable(w.id) && !jsonEquals(listedColumns(b.d), listedColumns(next));
				const cm = isTableCell(w.id);
				if (tc) for (const row of b.c) touchOrder(row);
				else if (cm) touchOrder(b.p);
				b.d = next;
				tx?.tm.add(w.id);
				if (tx && !trackedOrigins.has(tx.o) && !um.undoing && !um.redoing) {
					for (const st of [um.undoStack, um.redoStack])
						for (const it of st)
							for (const m of [it.ab, it.bb]) {
								const f = m.get(w.id)?.f;
								if (f) f.d = cloneJsonSafe(next);
							}
				}
				if (tc || cm) orderCache = null;
				return;
			}
			case 'insertText': {
				const b = blocks.get(w.id);
				if (!b || !w.text) return;
				touch(w.id);
				const [l, r] = splitPieces(b.x, w.offset);
				const m = cleanMarks(w.marks);
				return setPieces(w.id, b, [...l, { kind: 'text', text: w.text, k: alloc(w.text.length), ...(m && { marks: m }) }, ...r]);
			}
			case 'insertInline': {
				const b = blocks.get(w.id);
				if (!b) return;
				touch(w.id);
				const [l, r] = splitPieces(b.x, w.offset);
				return setPieces(w.id, b, [
					...l,
					{ kind: 'inline', id: w.atom.id, type: w.atom.type, k: alloc(1), ...(w.atom.data !== undefined && { data: cloneJsonSafe(w.atom.data) }) },
					...r
				]);
			}
			case 'deleteText':
			case 'removeInline': {
				const b = blocks.get(w.id);
				const len = 'length' in w ? w.length : 1;
				if (!b || len <= 0) return;
				touch(w.id);
				const [l, rest] = splitPieces(b.x, w.offset);
				const [rem, r] = splitPieces(rest, len);
				for (const p of rem) {
					const sz = p.kind === 'text' ? p.text.length : 1;
					for (let i = 0; i < sz; i++) delClocks.set(p.k + i, { b: w.id, o: w.offset });
				}
				if (delClocks.size > 4096) {
					let n = delClocks.size - 2048;
					for (const k of delClocks.keys()) if ((delClocks.delete(k), --n <= 0)) break;
				}
				return setPieces(w.id, b, [...l, ...r]);
			}
			case 'formatRange': {
				const b = blocks.get(w.id);
				if (!b || w.length <= 0) return;
				touch(w.id);
				const [l, rest] = splitPieces(b.x, w.offset);
				const [mid, r] = splitPieces(rest, w.length);
				return setPieces(w.id, b, [
					...l,
					...mid.map((i): Piece => {
						if (i.kind !== 'text') return i;
						const m = cleanMarks({ ...(i.marks ?? {}), ...w.marks });
						return m ? { kind: 'text', text: i.text, marks: m, k: i.k } : { kind: 'text', text: i.text, k: i.k };
					}),
					...r
				]);
			}
		}
	};

	// ── Field-granular local UndoManager ────────────────────────
	const undoListeners = new Set<(e: { stackItem: StackItem }) => void>();
	let lastCapture = 0;

	const diffBlk = (a: Blk | null, b: Blk | null): [Delta, Delta] | null => {
		if (!a && !b) return null;
		if (!a) return [{ op: -1 }, { op: 1, f: b! }];
		if (!b) return [{ op: 1, f: a }, { op: -1 }];
		const da: Delta = { op: 0 };
		const db: Delta = { op: 0 };
		let any = false;
		if (a.t !== b.t) ((da.t = a.t), (db.t = b.t), (any = true));
		if (!jsonEquals(a.d, b.d)) ((da.d = a.d), (db.d = b.d), (any = true));
		if (a.p !== b.p || a.k !== b.k || a.c.length !== b.c.length || a.c.some((id, i) => id !== b.c[i]))
			((da.p = a.p), (da.c = a.c), (da.k = a.k), (db.p = b.p), (db.c = b.c), (db.k = b.k), (any = true));
		if (!jsonEquals(a.x, b.x))
			((da.x = a.x), (da.r = a.r), (da.n = a.n), (db.x = b.x), (db.r = b.r), (db.n = b.n), (any = true));
		return any ? [da, db] : null;
	};

	const mergeDelta = (dst: Delta, src: Delta, keep: boolean) => {
		if (keep ? dst.op : src.op) {
			if (!keep) ((dst.op = src.op), (dst.f = src.f));
			return;
		}
		if ((keep ? src.op : dst.op) === 1) {
			dst.op = 1;
			dst.f = patchBlk((keep ? src.f : dst.f)!, keep ? dst : src);
			return;
		}
		if (src.t !== undefined && (!keep || dst.t === undefined)) dst.t = src.t;
		if (src.d !== undefined && (!keep || dst.d === undefined)) dst.d = src.d;
		if (src.c !== undefined && (!keep || dst.c === undefined)) ((dst.p = src.p), (dst.c = src.c), (dst.k = src.k));
		if (src.x !== undefined && (!keep || dst.x === undefined)) ((dst.x = src.x), (dst.r = src.r), (dst.n = src.n));
	};

	const restore = (ds: Map<BlockId, Delta>, sr?: BlockId[], sd?: JsonObj, st?: Map<BlockId, Slot | null>) => {
		if (tx) tx.w = true;
		const ps = new Set<BlockId | null>(sr !== undefined ? [null] : []);
		for (const [id, d] of ds) {
			const cur = blocks.get(id);
			if (cur) {
				preVis([id]);
				ps.add(cur.p);
				ps.add(id);
				if (isTable(id)) for (const row of cur.c) ps.add(row);
			}
			if (d.f) ps.add(d.f.p);
			else if (d.c !== undefined) ps.add(d.p!);
		}
		for (const p of ps) touchOrder(p);
		if (sr !== undefined) rootKids = [...sr];
		for (const [id, d] of ds) {
			touch(id);
			if (d.op === -1) blocks.delete(id);
			else if (d.op === 1) blocks.set(id, cloneBlk(d.f!));
			else {
				const cur = blocks.get(id);
				if (!cur) continue;
				if (d.t !== undefined) ((cur.t = d.t), tx?.tm.add(id));
				if (d.d !== undefined) ((cur.d = cloneJsonSafe(d.d)), tx?.tm.add(id));
				if (d.c !== undefined) ((cur.p = d.p!), (cur.c = [...d.c]), (cur.k = d.k!));
				if (d.x !== undefined) ((cur.x = [...d.x]), (cur.r = [...d.r!]), (cur.n = d.n!), tx?.tc.add(id));
			}
		}
		if (st) for (const [id, s] of st) (touchTomb(id), s ? tombs.set(id, s) : tombs.delete(id));
		if (sd !== undefined) {
			if (tx) ((tx.bd ??= cloneJsonSafe(docDataObj)), (tx.dc = true));
			docDataObj = cloneJsonSafe(sd);
		}
		orderCache = null;
	};

	const replay = (isUndo: boolean): StackItem | null => {
		const from = isUndo ? um.undoStack : um.redoStack;
		const to = isUndo ? um.redoStack : um.undoStack;
		const item = from.pop();
		if (!item) return null;
		um[isUndo ? 'undoing' : 'redoing'] = true;
		um.currStackItem = item;
		lastCapture = 0;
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
			for (const fn of [...undoListeners]) fn({ stackItem: next });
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
		get lastChange() {
			return lastCapture;
		},
		set lastChange(v: number) {
			lastCapture = v;
		},
		observe(fn: (e: { stackItem: StackItem }) => void) {
			undoListeners.add(fn);
			return () => void undoListeners.delete(fn);
		},
		stopCapturing: () => void (lastCapture = 0),
		canUndo: () => um.undoStack.length > 0,
		canRedo: () => um.redoStack.length > 0,
		undo: () => replay(true),
		redo: () => replay(false),
		clear(u = true, r = true) {
			if (u) um.undoStack.length = 0;
			if (r) um.redoStack.length = 0;
			lastCapture = 0;
		},
		end: () => um.clear(),
		destroy() {
			um.clear();
			undoListeners.clear();
		}
	};

	const captureHistory = (t: Tx, trObj: { origin: unknown; local: boolean }) => {
		if (!t.w || !trackedOrigins.has(t.o) || um.undoing || um.redoing || !um.captureTransaction(trObj))
			return;
		const bb = new Map<BlockId, Delta>();
		const ab = new Map<BlockId, Delta>();
		for (const [id, before] of t.bb) {
			const pair = diffBlk(before, blocks.has(id) ? cloneBlk(blocks.get(id)!) : null);
			if (pair) (bb.set(id, pair[0]), ab.set(id, pair[1]));
		}
		const rc = t.br !== undefined && (t.br.length !== rootKids.length || t.br.some((id, i) => id !== rootKids[i]));
		const dc = t.bd !== undefined && !jsonEquals(t.bd, docDataObj);
		if (!bb.size && !rc && !dc) return;
		const at = new Map<BlockId, Slot | null>();
		for (const id of t.bt.keys()) at.set(id, tombs.get(id) ?? null);
		const now = Date.now();
		const top = um.undoStack.at(-1);
		if (top && lastCapture > 0 && now - lastCapture < um.captureTimeout && top.o === t.o) {
			for (const [id, d] of bb) {
				const p = top.bb.get(id);
				if (p) mergeDelta(p, d, true);
				else top.bb.set(id, d);
			}
			for (const [id, d] of ab) {
				const p = top.ab.get(id);
				if (p) mergeDelta(p, d, false);
				else top.ab.set(id, d);
			}
			if (rc) ((top.br ??= t.br), (top.ar = [...rootKids]));
			if (dc) ((top.bd ??= t.bd), (top.ad = cloneJsonSafe(docDataObj)));
			for (const [id, s] of t.bt) if (!top.bt.has(id)) top.bt.set(id, s);
			for (const [id, s] of at) top.at.set(id, s);
			lastCapture = now;
			um.redoStack.length = 0;
			for (const fn of [...undoListeners]) fn({ stackItem: top });
			return;
		}
		const item: StackItem = {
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
		um.redoStack.length = 0;
		lastCapture = now;
		for (const fn of [...undoListeners]) fn({ stackItem: item });
	};

	const buildChange = (t: Tx): DocChange | null => {
		const added = new Map<BlockId, ProjectedBlock>();
		const removed = new Set<BlockId>();
		const moved = new Set<BlockId>();
		const meta = new Map<BlockId, { type: string; data?: Record<string, unknown> }>();
		const content = new Map<BlockId, readonly ContentRun[]>();
		const orderMap = new Map<BlockId | null, readonly BlockId[]>();
		const checkMoved = (id: BlockId) => {
			const p = t.pv.get(id);
			const n = p && positionOf(id);
			if (p && n && (p.parent !== n.parent || p.index !== n.index)) moved.add(id);
		};
		for (const [id, before] of t.bb) {
			const nowLive = live(id);
			if (!before && nowLive) added.set(id, projectBlock(id));
			else if (before && !nowLive) {
				removed.add(id);
				if (before.c.length) orderMap.set(id, EMPTY_IDS);
			} else if (before && nowLive) checkMoved(id);
		}
		for (const p of t.tp) {
			const prev = t.bo.get(p) ?? [];
			if (p !== null && !live(p)) {
				if (prev.length) orderMap.set(p, EMPTY_IDS);
				for (const id of prev) if (!live(id)) removed.add(id); else checkMoved(id);
				continue;
			}
			const curr = childrenIds(p);
			if (prev.length !== curr.length || prev.some((id, i) => id !== curr[i])) {
				orderMap.set(p, Object.freeze(curr));
				for (const id of prev) if (!live(id)) removed.add(id);
				for (const id of curr) checkMoved(id);
			}
		}
		for (const id of t.tm) {
			if (!live(id) || added.has(id)) continue;
			const b = blocks.get(id)!;
			meta.set(id, { type: blockTypeOf(id) ?? b.t, data: cloneJsonSafe(b.d) });
		}
		for (const id of t.tc) if (live(id) && !added.has(id)) content.set(id, runs(id));
		if (!added.size && !removed.size && !moved.size && !meta.size && !content.size && !orderMap.size && !t.dc)
			return null;
		version++;
		return {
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
		};
	};

	const doc = {
		clientID: 1,
		_transaction: null as { origin: unknown; local: boolean } | null,
		on: (name: string, fn: (...args: unknown[]) => void) => void getOr(docListeners, name, () => new Set()).add(fn),
		off: (name: string, fn: (...args: unknown[]) => void) => void docListeners.get(name)?.delete(fn),
		transact<R>(fn: () => R, origin: unknown = null): R {
			if (tx) return fn();
			emitDoc('beforeAllTransactions', doc);
			const trObj = { origin, local: true };
			tx = { o: origin, w: false, bb: new Map(), bt: new Map(), bo: new Map(), pv: new Map(), tp: new Set(), tm: new Set(), tc: new Set(), dc: false };
			doc._transaction = trObj;
			emitDoc('beforeTransaction', trObj, doc);
			try {
				return fn();
			} finally {
				const f = tx;
				tx = null;
				if (f) {
					const ch = buildChange(f);
					if (readiness !== 'pending' && ch) captureHistory(f, trObj);
					if (ch) {
						callEach('[edytor] onChange', [...changeListeners], ch);
						emitDoc('update', new Uint8Array(0), f.o, doc, trObj);
					}
					emitDoc('afterTransaction', trObj, doc);
				}
				doc._transaction = null;
			}
		},
		destroy: () => (emitDoc('destroy', doc), docListeners.clear())
	};

	const collides = (specs: readonly BlockSpec[]): boolean => {
		const seen = new Set<BlockId>();
		const walk = (list: readonly BlockSpec[]): boolean =>
			list.some((s) => seen.has(s.id) || hasBlock(s.id) || s.id.includes('\u0000') || (seen.add(s.id), !!s.children && walk(s.children)));
		return walk(specs);
	};

	const ops = docOps({
		roles,
		version: () => version,
		orderInfo: getOrder,
		displayType,
		storedType: (id) => blocks.get(id)?.t,
		hasBlock,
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
		blockTypeOf,
		blockDataOf,
		childrenIds,
		positionOf,
		ancestorsOf,
		isVoid,
		isIsland,
		isLines,
		isLine,
		islandOf,
		insideIsland,
		itemKindOf,
		isLayout,
		isLayoutItem,
		holdsLayout,
		insideItem,
		isTable,
		isTableRow,
		isRowKind,
		isCellKind,
		isTableCell,
		tableOf,
		next: (id) => step(id, 1),
		previous: (id) => step(id, -1),
		displayLength,
		contentItems,
		live,
		contentTarget: live
	});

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
			for (const w of p.writes) writeStep(w);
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

	const api: DocumentOperations = {
		project: (): ProjectedDoc => ({ children: childrenIds(null).map(projectBlock) }),
		toJSON: (): JSONDoc => {
			const data = docData();
			const children = childrenIds(null).map(blockJSON);
			return Object.keys(data).length ? { data: data as JSONDoc['data'], children } : { children };
		},
		blockJSON: byRef(blockJSON),
		childrenIds: byRef(childrenIds),
		positionOf: byRef(positionOf),
		pathOf: byRef(pathOf),
		parentOf: byRef(parentOf),
		ancestorsOf: byRef(ancestorsOf),
		listBlockIds: () => [...blocks.keys()],
		blockText: byRef((id: BlockId) => (live(id) ? runs(id).reduce((s, r) => (r.kind === 'text' ? s + r.text : s), '') : null)),
		blockTypeOf: byRef(blockTypeOf),
		blockDataOf: byRef(blockDataOf),
		docData,
		dataItemIds: (t, p) => (Array.isArray(p) ? arrayItemIds(targetObj(t), p) : []),
		dataPreview: (t, pending) => {
			const cur = targetObj(t);
			const next = cur && applyDataPatches(cur, pending);
			return next ? { data: next, ids: (p) => arrayItemIds(next, p) } : null;
		},
		blockAttribution: () => undefined,
		displayLength: byRef(displayLength),
		contentItems: byRef(contentItems),
		hasBlock: byRef(hasBlock),
		isVisibleBlock: byRef(live),
		order: () => getOrder().ids,
		compare: (a, b) => {
			const { at } = getOrder();
			return (at.get(ref(a)) ?? Infinity) - (at.get(ref(b)) ?? Infinity) || 0;
		},
		next: byRef((id: BlockId, p?: OrderPolicy) => step(id, 1, p)),
		previous: byRef((id: BlockId, p?: OrderPolicy) => step(id, -1, p)),
		anchorAt: byRef(anchorAt),
		resolveAnchor,
		isVoid: byRef(isVoid),
		isIsland: byRef(isIsland),
		isLines: byRef(isLines),
		isLayout: byRef(isLayout),
		isLayoutItem: byRef(isLayoutItem),
		besideAt: (id, kind) => ops.besideAt(id, kind),
		islandOf: byRef(islandOf),
		isTable: byRef(isTable),
		isTableRow: byRef(isTableRow),
		isTableCell: byRef(isTableCell),
		tableOf: byRef(tableOf),
		tableColumns: byRef(tableColumns),
		tableGrid: byRef(tableGrid),
		insideIsland: byRef(insideIsland),
		canPlace: (ids, p) => ops.canPlace(ids.map(ref), p == null ? p : ref(p)),
		canMerge: (a, b) => ops.canMerge(ref(a), ref(b)),
		fits: (p, k) => ops.fits(p == null ? null : ref(p), ref(k)),
		nestParent: (ids, p) => ops.nestParent(ids.map(ref), ref(p)),
		landingOf: (id, k, a) => ops.landingOf(ref(id), ref(k), a),
		runs: byRef(runs),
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

	const facade = Object.defineProperties(
		{
			seed: (value: JSONBlock[], data?: JsonObj) => {
				const list = value.length
					? value.map((b) => sanitizeSpec(jsonBlockToSpec(b)))
					: [sanitizeSpec({ id: genId('b'), type: defaultType, data: {} })];
				doc.transact(() => {
					if (isRecord(data) && Object.keys(data).length) {
						docDataObj = sanitizeWireJson(data);
						if (tx) tx.dc = true;
					}
					insertKids(null, 0, list.map((s) => createSpec(s, null)));
				}, 'seed');
			},
			dispose: () => changeListeners.clear(),
			createUndoManager: () => um as unknown as YUndoManager,
			childSlots: byRef((p: BlockId | null) => childrenIds(p).map((id) => ({ id, rank: blocks.get(id)!.k }))),
			slotOf: byRef((id: BlockId) => (blocks.has(id) ? { parent: parentOf(id), rank: blocks.get(id)!.k } : (tombs.get(id) ?? null))),
			crdtId: byRef((id: BlockId) => (blocks.has(id) ? id : null)),
			followUndo: (a: DocAnchor) => a,
			rolesChanged: () => ((kindsCache = new Map()), (declaredCache = undefined), (orderCache = null)),
			defaultChild: byRef(ops.defaultChild),
			contentJSON: byRef(contentJSON),
			api
		},
		Object.getOwnPropertyDescriptors(api)
	);

	let dataProxy: Record<string, any> | undefined;
	const localDoc = {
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
			return (dataProxy ??= propsProxy(docData, (p) => void apply(prepare.patchData(null, p)), () => []));
		},
		adoptSemantics(incoming: DocumentSemanticsConfig) {
			cap.config = mergeSemantics(cap.config, incoming);
			cap.of = facadeConfigOf(cap.config);
			facade.rolesChanged();
		},
		defaultChild: (p: string | null) => (p === null ? undefined : cap.of.defaultChildOf(p)) ?? defaultType,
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
		onReady: (l: () => void) => (destroyed ? () => {} : (readyListeners.add(l), () => void readyListeners.delete(l))),
		onWritableChange: () => () => {},
		onSyncRefused: () => () => {},
		attachSync() {
			throw new Error('Edytor: `sync` requires a CRDT document — pass `document={createDocument()}` or use `<CollaborativeEdytor />`.');
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			um.destroy();
			facade.dispose();
			readyListeners.clear();
			doc.destroy();
		}
	};

	if (options.semantics) localDoc.adoptSemantics({ ...options.semantics, defaultType: undefined });
	for (const name in api)
		if (name !== 'transact')
			Object.defineProperty(localDoc, name, {
				get: () => (facade as unknown as DocumentOperations)[name as keyof DocumentOperations],
				configurable: true
			});

	return localDoc as unknown as EdytorDocument;
};
