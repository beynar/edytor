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

/**
 * Internal content piece carrying its stable monotonic starting clock `k`.
 * Contiguous characters from one insert share `[k, k + text.length)` so
 * `anchorAt` / `resolveAnchor` and IME preview ownership (`composition.svelte.ts`)
 * behave identically to CRDT relative positions.
 */
type Piece =
	| { kind: 'text'; text: string; marks?: Record<string, unknown>; k: number }
	| { kind: 'inline'; id: string; type: string; data?: Record<string, unknown>; k: number };

type LocalBlock = {
	id: BlockId;
	type: string;
	data: JsonObj;
	parent: BlockId | null;
	children: BlockId[];
	pieces: Piece[];
	runs: ContentRun[];
	len: number;
	rank: string;
};

type BlockSnap = {
	type: string;
	data: JsonObj;
	parent: BlockId | null;
	children: BlockId[];
	pieces: Piece[];
	runs: ContentRun[];
	len: number;
	rank: string;
};

/** Field-granular undo delta for one block (`null`: did not exist / removed). */
type BlockDelta = {
	created?: true;
	removed?: true;
	full?: BlockSnap;
	type?: string;
	data?: JsonObj;
	parent?: BlockId | null;
	children?: BlockId[];
	rank?: string;
	pieces?: Piece[];
	runs?: ContentRun[];
	len?: number;
};

type LocalStackItem = {
	meta: Map<string, unknown>;
	origin: unknown;
	time: number;
	beforeBlocks: Map<BlockId, BlockDelta>;
	afterBlocks: Map<BlockId, BlockDelta>;
	beforeRoot?: BlockId[];
	afterRoot?: BlockId[];
	beforeData?: JsonObj;
	afterData?: JsonObj;
	beforeTombstones: Map<BlockId, { parent: BlockId | null; rank: string } | null>;
	afterTombstones: Map<BlockId, { parent: BlockId | null; rank: string } | null>;
};

// Base-62 lexicographic fractional rank generator so `slotOf` / `childSlots`
// preserve exact sibling ordering for `seam()` in `crdt/anchors.ts`.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = DIGITS.length;
const digitAt = (s: string, i: number) => (i < s.length ? DIGITS.indexOf(s[i]!) : 0);
const rankBetween = (a: string | null, b: string | null): string => {
	if (a !== null && b !== null && a >= b) return `${a}V`;
	const lo = a ?? '';
	const hi = b ?? '';
	let out = '';
	for (let i = 0; i < 64; i++) {
		const x = digitAt(lo, i);
		const y = b === null ? BASE : i < hi.length ? DIGITS.indexOf(hi[i]!) : 0;
		if (y - x > 1) return out + DIGITS[(x + y) >> 1]!;
		out += DIGITS[x]!;
	}
	return `${lo}V`;
};

const cleanMarks = (marks?: Record<string, unknown>): Record<string, unknown> | undefined => {
	if (!marks) return undefined;
	let out: Record<string, unknown> | undefined;
	for (const [k, v] of Object.entries(marks)) {
		if (v !== null && v !== undefined) (out ??= {})[k] = cloneJsonSafe(v);
	}
	return out;
};

const normalizePieces = (
	pieces: Piece[]
): { pieces: Piece[]; runs: ContentRun[]; len: number } => {
	const outPieces: Piece[] = [];
	const runs: ContentRun[] = [];
	let len = 0;
	for (const p of pieces) {
		if (p.kind === 'inline') {
			outPieces.push(p);
			runs.push(
				p.data !== undefined
					? { kind: 'inline', id: p.id, type: p.type, data: p.data }
					: { kind: 'inline', id: p.id, type: p.type }
			);
			len += 1;
			continue;
		}
		if (!p.text) continue;
		len += p.text.length;
		const prevP = outPieces.at(-1);
		if (
			prevP?.kind === 'text' &&
			prevP.k + prevP.text.length === p.k &&
			jsonEquals(prevP.marks, p.marks)
		) {
			outPieces[outPieces.length - 1] = {
				kind: 'text',
				text: prevP.text + p.text,
				k: prevP.k,
				...(prevP.marks !== undefined && { marks: prevP.marks })
			};
		} else {
			outPieces.push(p);
		}
		const prevR = runs.at(-1);
		if (prevR?.kind === 'text' && jsonEquals(prevR.marks, p.marks)) {
			runs[runs.length - 1] = {
				kind: 'text',
				text: prevR.text + p.text,
				...(prevR.marks !== undefined && { marks: prevR.marks })
			};
		} else {
			runs.push(
				p.marks !== undefined
					? { kind: 'text', text: p.text, marks: p.marks }
					: { kind: 'text', text: p.text }
			);
		}
	}
	return { pieces: outPieces, runs, len };
};

const splitPieces = (pieces: readonly Piece[], offset: number): [Piece[], Piece[]] => {
	const left: Piece[] = [];
	const right: Piece[] = [];
	let pos = 0;
	for (const p of pieces) {
		const size = p.kind === 'text' ? p.text.length : 1;
		const end = pos + size;
		if (end <= offset) left.push(p);
		else if (pos >= offset) right.push(p);
		else if (p.kind === 'text') {
			const cut = offset - pos;
			left.push({
				kind: 'text',
				text: p.text.slice(0, cut),
				k: p.k,
				...(p.marks !== undefined && { marks: p.marks })
			});
			right.push({
				kind: 'text',
				text: p.text.slice(cut),
				k: p.k + cut,
				...(p.marks !== undefined && { marks: p.marks })
			});
		}
		pos = end;
	}
	return [left, right];
};

const snapOf = (b: LocalBlock): BlockSnap => ({
	type: b.type,
	data: cloneJsonSafe(b.data),
	parent: b.parent,
	children: [...b.children],
	pieces: [...b.pieces],
	runs: [...b.runs],
	len: b.len,
	rank: b.rank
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

/**
 * Lightweight, zero-Yjs in-memory document implementing the full `EdytorDocument`
 * and `DocFacade` contract on top of the shared `docOps` planner.
 * Used as `<Edytor />`'s default backend when no CRDT `document` is passed.
 */
export const createLocalDocument = (options: LocalDocumentOptions = {}): EdytorDocument => {
	const blocks = new Map<BlockId, LocalBlock>();
	const tombstones = new Map<BlockId, { parent: BlockId | null; rank: string }>();
	// Tracks where deleted clocks last sat so an anchor to a deleted char still resolves nearby.
	const deletedClocks = new Map<number, { b: BlockId; o: number }>();
	let rootChildren: BlockId[] = [];
	let docDataObj: JsonObj = {};

	let clock = 1;
	let version = 0;
	let readiness: DocumentReadiness = 'pending';
	let access: 'write' | 'suggest' | 'comment' | 'read' = 'write';
	let destroyed = false;
	const defaultType = options.semantics?.defaultType ?? 'paragraph';
	const capability = { config: mergeSemantics(), of: facadeConfigOf({}) };
	const actor: DocumentActor = options.actor ?? { id: `anon-${genId('v')}` };
	const transaction = {};
	const trackedOrigins = new Set<unknown>([transaction, null]);
	const readyListeners = new Set<() => void>();
	const changeListeners = new Set<(change: DocChange) => void>();
	const docListeners = new Map<string, Set<(...args: unknown[]) => void>>();

	let kindsCache = new Map<string | null, KindRole>();
	let declaredCache: DeclaredKinds | undefined;
	const roleOf = (type: string) => capability.of.roleOf(type);
	const defaultChildOf = (type: string) => capability.of.defaultChildOf(type);
	const rendersContentOf = (type: string) => capability.of.rendersContent(type);

	const roles: DisplayRoles = {
		of: (type) =>
			getOr(kindsCache, type, () => {
				const role = type === null ? undefined : roleOf(type);
				const own = type === null ? undefined : defaultChildOf(type);
				const renders = type === null || rendersContentOf(type);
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
				const names = [...capability.of.kinds()];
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

	const allocClock = (len: number): number => {
		const k = clock;
		clock += Math.max(1, len);
		return k;
	};

	// ── Pre-order & display-parent cache (invalidated only on structural writes) ──
	let orderCache: {
		ids: BlockId[];
		at: Map<BlockId, number>;
		parent: Map<BlockId, BlockId | null>;
	} | null = null;
	const invalidateOrder = () => {
		orderCache = null;
	};

	const rawChildren = (parent: BlockId | null): BlockId[] =>
		parent === null ? rootChildren : (blocks.get(parent)?.children ?? []);

	const kindOf = (id: BlockId): KindRole | undefined => {
		const t = blockTypeOf(id);
		return t === undefined ? undefined : roles.of(t);
	};
	const isVoid = (id: BlockId): boolean => kindOf(id)?.childless === true;
	const isIsland = (id: BlockId): boolean => kindOf(id)?.island === true;
	const isLines = (id: BlockId): boolean => kindOf(id)?.line !== undefined;
	const isLayout = (id: BlockId): boolean => kindOf(id)?.layout !== undefined;
	const itemKindOf = (id: BlockId): string | undefined => kindOf(id)?.layout;
	const isTable = (id: BlockId): boolean => kindOf(id)?.table !== undefined;
	const isRowKind = (type: string | undefined): boolean =>
		type !== undefined && roles.declared().rows.has(type);
	const isCellKind = (type: string | undefined): boolean =>
		type !== undefined && roles.declared().cells.has(type);

	const displayTypeOf = (id: BlockId): string | undefined => {
		const blk = blocks.get(id);
		if (!blk) return undefined;
		if (blk.parent !== null) {
			const p = blocks.get(blk.parent);
			if (p) {
				const line = roles.of(p.type).line;
				if (line !== undefined) return line;
			}
		}
		return undefined;
	};

	const blockTypeOf = (id: BlockId): string | undefined =>
		displayTypeOf(id) ?? blocks.get(id)?.type;

	const blockDataOf = (id: BlockId): JsonObj | undefined => {
		const b = blocks.get(id);
		return b ? cloneJsonSafe(b.data) : undefined;
	};

	const isTableRow = (id: BlockId): boolean => {
		const b = blocks.get(id);
		if (!b || b.parent === null) return false;
		const p = blocks.get(b.parent);
		return p !== undefined && b.type === roles.of(p.type).table;
	};

	const isTableCell = (id: BlockId): boolean => {
		const b = blocks.get(id);
		if (!b || b.parent === null || !isTableRow(b.parent)) return false;
		return b.type === kindOf(b.parent)!.child;
	};

	/** Non-empty layout items of a layout block (`layout.empty-item`). */
	const shownLayoutItems = (layoutId: BlockId): BlockId[] => {
		const b = blocks.get(layoutId);
		if (!b) return [];
		const itemKind = roles.of(b.type).layout;
		if (itemKind === undefined) return [];
		return b.children.filter(
			(cid) => blocks.get(cid)?.type === itemKind && childrenIds(cid).length > 0
		);
	};

	/** Expand single-column layouts inline (`layout.single`) and skip 0-column layouts. */
	const expandLayouts = (ids: readonly BlockId[]): BlockId[] => {
		const out: BlockId[] = [];
		for (const cid of ids) {
			const cb = blocks.get(cid);
			if (!cb) continue;
			if (roles.of(cb.type).layout !== undefined) {
				const items = shownLayoutItems(cid);
				if (items.length >= 2) out.push(cid);
				else if (items.length === 1) out.push(...childrenIds(items[0]!));
			} else {
				out.push(cid);
			}
		}
		return out;
	};

	const childrenIds = (parent: BlockId | null): BlockId[] => {
		if (parent === null) return expandLayouts(rootChildren);
		const b = blocks.get(parent);
		if (!b) return [];
		if (b.parent !== null && isLines(b.parent)) return [];
		const r = roles.of(b.type);
		if (r.childless) return [];
		if (r.layout !== undefined) {
			const items = shownLayoutItems(parent);
			return items.length >= 2 ? items : [];
		}
		if (r.table !== undefined)
			return b.children.filter((cid) => blocks.get(cid)?.type === r.table);
		if (isTableRow(parent)) {
			const table = blocks.get(b.parent!);
			const listed = table ? listedColumns(table.data) : null;
			const cellKind = r.child;
			const cells = b.children.filter((cid) => blocks.get(cid)?.type === cellKind);
			if (!listed) return cells;
			const byCol = new Map<string, BlockId>();
			for (const cid of cells) {
				const col = blocks.get(cid)?.data.column;
				if (typeof col === 'string' && !byCol.has(col)) byCol.set(col, cid);
			}
			const ids = new Set(listed);
			const cols = [...ids, ...unlistedOrder([...byCol.keys()].filter((c) => !ids.has(c)))];
			return cols.flatMap((c) => {
				const hit = byCol.get(c);
				return hit ? [hit] : [];
			});
		}
		return expandLayouts(b.children);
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

	const live = (id: BlockId): boolean => getOrder().at.has(id);
	const hasBlock = (id: BlockId): boolean => blocks.has(id) || tombstones.has(id);

	const displayParentOf = (id: BlockId): BlockId | null =>
		getOrder().parent.get(id) ?? blocks.get(id)?.parent ?? null;

	const positionOf = (id: BlockId): Destination | null => {
		if (!live(id)) return null;
		const p = getOrder().parent.get(id) ?? null;
		const kids = childrenIds(p);
		const index = kids.indexOf(id);
		return index < 0 ? null : { parent: p, index };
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
		if (!parent.has(id)) return out;
		for (let p = parent.get(id) ?? null; p !== null; p = parent.get(p) ?? null) out.push(p);
		return out;
	};

	const islandOf = (id: BlockId): BlockId | null => ancestorsOf(id).find(isIsland) ?? null;
	const insideIsland = (id: BlockId): boolean => islandOf(id) !== null;
	const isLine = (id: BlockId): boolean => {
		const p = displayParentOf(id);
		return p !== null && isLines(p);
	};
	const isLayoutItem = (id: BlockId): boolean => {
		const p = displayParentOf(id);
		return p !== null && blockTypeOf(id) === itemKindOf(p);
	};
	const holdsLayout = (id: BlockId): boolean => isLayout(id) || childrenIds(id).some(holdsLayout);
	const insideItem = (id: BlockId): boolean =>
		isLayoutItem(id) || ancestorsOf(id).some(isLayoutItem);

	const tableOf = (id: BlockId): BlockId | null =>
		isTable(id)
			? id
			: isTableRow(id)
				? blocks.get(id)!.parent
				: isTableCell(id)
					? blocks.get(blocks.get(id)!.parent!)!.parent
					: null;

	const tableColumns = (table: BlockId): { id: string; width?: number }[] | null => {
		const data = blockDataOf(table);
		const ids = columnIds(data);
		return (
			ids &&
			listedColumns(data)!.map((id) => {
				const w = (data!.columns as { width?: unknown }[])[ids.indexOf(id)]!.width;
				return typeof w === 'number' && Number.isFinite(w) ? { id, width: w } : { id };
			})
		);
	};

	const tableGrid = (
		table: BlockId
	): { columns: string[]; rows: { id: BlockId; cells: (BlockId | null)[] }[] } | null => {
		if (!isTable(table) || !live(table)) return null;
		const listed = tableColumns(table);
		const rows = childrenIds(table).filter(isTableRow);
		if (!listed) {
			const cells = rows.map(childrenIds);
			const columns = Array.from({ length: Math.max(0, ...cells.map((c) => c.length)) }, (_, i) =>
				String(i)
			);
			return {
				columns,
				rows: rows.map((id, i) => ({ id, cells: columns.map((_, j) => cells[i]![j] ?? null) }))
			};
		}
		const ids = new Set(listed.map((c) => c.id));
		const shown = rows.map((id) => {
			const by = new Map<string, BlockId>();
			for (const cell of childrenIds(id)) {
				const col = blocks.get(cell)?.data.column;
				if (typeof col === 'string' && !by.has(col)) by.set(col, cell);
			}
			return { id, by };
		});
		const columns = [
			...ids,
			...unlistedOrder(shown.flatMap(({ by }) => [...by.keys()].filter((c) => !ids.has(c))))
		];
		return {
			columns,
			rows: shown.map(({ id, by }) => ({ id, cells: columns.map((c) => by.get(c) ?? null) }))
		};
	};

	const order = (): readonly BlockId[] => getOrder().ids;
	const compare = (a: BlockId, b: BlockId): number => {
		const { at } = getOrder();
		return (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity) || 0;
	};
	const step = (id: BlockId, dir: 1 | -1, policy?: OrderPolicy): BlockId | null => {
		const { ids, at } = getOrder();
		const i = at.get(id);
		if (i === undefined) return null;
		const open = policy?.sealed ? new Set(ancestorsOf(id)) : null;
		for (let j = i + dir; j >= 0 && j < ids.length; j += dir) {
			const island = open && islandOf(ids[j]!);
			if (!island || open!.has(island)) return ids[j]!;
		}
		return null;
	};
	const next = (id: BlockId, policy?: OrderPolicy) => step(id, 1, policy);
	const previous = (id: BlockId, policy?: OrderPolicy) => step(id, -1, policy);

	const runs = (id: BlockId): readonly ContentRun[] => blocks.get(id)?.runs ?? [];
	const displayLength = (id: BlockId): number => blocks.get(id)?.len ?? 0;
	const contentItems = (id: BlockId): ContentItem[] =>
		runs(id).map((r) =>
			r.kind === 'text'
				? {
						kind: 'text',
						text: r.text,
						...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) })
					}
				: {
						kind: 'inline',
						id: r.id,
						type: r.type,
						...(r.data !== undefined && { data: cloneJsonSafe(r.data) })
					}
		);
	const contentJSON = (id: BlockId) =>
		runs(id).map((r) =>
			r.kind === 'text'
				? { text: r.text, ...(r.marks !== undefined && { marks: cloneJsonSafe(r.marks) }) }
				: { id: r.id, type: r.type, data: r.data === undefined ? {} : cloneJsonSafe(r.data) }
		);
	const blockText = (id: BlockId): string | null => {
		if (!live(id)) return null;
		let s = '';
		for (const r of runs(id)) if (r.kind === 'text') s += r.text;
		return s;
	};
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
		if (inlineId === undefined) return b.data;
		const atom = b.pieces.find((r) => r.kind === 'inline' && r.id === inlineId);
		return atom?.kind === 'inline' ? (atom.data ?? {}) : undefined;
	};
	const targetObj = (target: DataTarget): JsonObj | undefined => {
		const [id, atom] =
			typeof target === 'object' && target ? [target.block, target.atom] : [target ?? undefined];
		return dataObjOf(id && ref(id), atom && ref(atom));
	};
	const dataItemIds = (target: DataTarget, path: readonly string[]): string[] =>
		Array.isArray(path) ? arrayItemIds(targetObj(target), path) : [];
	const dataPreview = (target: DataTarget, pending: readonly DataPatch[]) => {
		const cur = targetObj(target);
		if (!cur) return null;
		const next = applyDataPatches(cur, pending);
		return next ? { data: next, ids: (path: readonly string[]) => arrayItemIds(next, path) } : null;
	};

	const slotOf = (id: BlockId): { parent: BlockId | null; rank: string } | null => {
		const b = blocks.get(id);
		if (b) return { parent: displayParentOf(id), rank: b.rank };
		return tombstones.get(id) ?? null;
	};
	const childSlots = (parent: BlockId | null) =>
		childrenIds(parent).map((id) => ({ id, rank: blocks.get(id)!.rank }));

	// ── Clock-based anchors (100% compatible with CRDT relative positions & IME `isOwn`) ──
	const clockAt = (b: LocalBlock, index: number): number | null => {
		let pos = 0;
		for (const p of b.pieces) {
			const size = p.kind === 'text' ? p.text.length : 1;
			if (index < pos + size) return p.k + (index - pos);
			pos += size;
		}
		return null;
	};

	const findClockIn = (b: LocalBlock, k: number): number => {
		let pos = 0;
		for (const p of b.pieces) {
			const size = p.kind === 'text' ? p.text.length : 1;
			if (k >= p.k && k < p.k + size) return pos + (k - p.k);
			pos += size;
		}
		return -1;
	};

	const recordDeletedPieces = (blockId: BlockId, offset: number, removed: readonly Piece[]) => {
		for (const p of removed) {
			const size = p.kind === 'text' ? p.text.length : 1;
			for (let i = 0; i < size; i++) deletedClocks.set(p.k + i, { b: blockId, o: offset });
		}
		if (deletedClocks.size > 4096) {
			const excess = deletedClocks.size - 2048;
			let n = 0;
			for (const key of deletedClocks.keys()) {
				deletedClocks.delete(key);
				if (++n >= excess) break;
			}
		}
	};

	const anchorAt = (
		id: BlockId,
		offset: number,
		affinity: AnchorAffinity = 'left'
	): DocAnchor | null => {
		const b = blocks.get(id);
		if (!b || !live(id)) return null;
		const o = Math.max(0, Math.min(offset, b.len));
		if (affinity === 'left') {
			if (o === 0) return { b: id, a: { i: null, a: -1 } };
			const k = clockAt(b, o - 1);
			return { b: id, a: { i: k === null ? null : { c: 1, k }, a: -1 } };
		}
		if (o >= b.len) return { b: id, a: { i: null, a: 0 } };
		const k = clockAt(b, o);
		return { b: id, a: { i: k === null ? null : { c: 1, k }, a: 0 } };
	};

	const resolveAnchor = (anchor: DocAnchor): { blockId: BlockId; offset: number } | null => {
		if (!anchor || typeof anchor.b !== 'string' || !anchor.a) return null;
		const assoc = anchor.a.a;
		const item = anchor.a.i;
		if (item === null) {
			if (!live(anchor.b)) return null;
			return { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) };
		}
		const k = item.k;
		const home = blocks.get(anchor.b);
		if (home && live(anchor.b)) {
			const at = findClockIn(home, k);
			if (at >= 0) return { blockId: anchor.b, offset: assoc < 0 ? at + 1 : at };
		}
		for (const [bid, b] of blocks) {
			if (bid === anchor.b || !live(bid)) continue;
			const at = findClockIn(b, k);
			if (at >= 0) return { blockId: bid, offset: assoc < 0 ? at + 1 : at };
		}
		const del = deletedClocks.get(k);
		if (del && live(del.b)) {
			return { blockId: del.b, offset: Math.min(del.o, displayLength(del.b)) };
		}
		if (live(anchor.b)) {
			return { blockId: anchor.b, offset: assoc < 0 ? 0 : displayLength(anchor.b) };
		}
		return null;
	};

	// ── Transaction & delta capture ─────────────────────────────
	type TxState = {
		origin: unknown;
		local: boolean;
		wrote: boolean;
		beforeBlocks: Map<BlockId, BlockSnap | null>;
		beforeRoot?: BlockId[];
		beforeData?: JsonObj;
		beforeTombstones: Map<BlockId, { parent: BlockId | null; rank: string } | null>;
		beforeOrder: Map<BlockId | null, BlockId[]>;
		preVisible: Map<BlockId, { parent: BlockId | null; index: number }>;
		touchedParents: Set<BlockId | null>;
		touchedMeta: Set<BlockId>;
		touchedContent: Set<BlockId>;
		touchedStruct: Set<BlockId>;
		dataChanged: boolean;
	};

	let tx: TxState | null = null;
	const emitDoc = (name: string, ...args: unknown[]) => {
		const set = docListeners.get(name);
		if (set?.size) for (const fn of [...set]) fn(...args);
	};

	const touchBlock = (id: BlockId) => {
		if (!tx || tx.beforeBlocks.has(id)) return;
		const b = blocks.get(id);
		tx.beforeBlocks.set(id, b ? snapOf(b) : null);
	};
	const touchTombstone = (id: BlockId) => {
		if (!tx || tx.beforeTombstones.has(id)) return;
		tx.beforeTombstones.set(id, tombstones.get(id) ?? null);
	};
	const touchRoot = () => {
		if (!tx) return;
		if (tx.beforeRoot === undefined) tx.beforeRoot = [...rootChildren];
		if (!tx.beforeOrder.has(null)) tx.beforeOrder.set(null, childrenIds(null));
		tx.touchedParents.add(null);
	};
	const touchParentOrder = (parent: BlockId | null) => {
		if (!tx) return;
		if (parent === null) return touchRoot();
		touchBlock(parent);
		tx.touchedStruct.add(parent);
		if (!tx.beforeOrder.has(parent)) tx.beforeOrder.set(parent, childrenIds(parent));
		tx.touchedParents.add(parent);
		// If `parent` is a layout or a layout item, changing its children can trigger
		// `layout.empty-item` or `layout.single`, which alters the layout and its parent's children.
		const pb = blocks.get(parent);
		if (pb) {
			const pType = roles.of(pb.type);
			if (pType.layout !== undefined) {
				recordPreVisible([parent, ...childrenIds(parent)]);
				for (const item of pb.children) recordPreVisible(childrenIds(item));
				touchParentOrder(pb.parent);
			} else if (pb.parent !== null) {
				const gp = blocks.get(pb.parent);
				if (gp && roles.of(gp.type).layout !== undefined) touchParentOrder(pb.parent);
			}
		}
	};
	const recordPreVisible = (ids: Iterable<BlockId>) => {
		if (!tx) return;
		for (const id of ids) {
			if (tx.preVisible.has(id)) continue;
			const pos = positionOf(id);
			if (pos) tx.preVisible.set(id, pos);
		}
	};

	const rebalanceRanks = (arr: BlockId[]) => {
		let prev: string | null = null;
		for (const cid of arr) {
			const b = blocks.get(cid);
			if (!b) continue;
			touchBlock(cid);
			tx?.touchedStruct.add(cid);
			prev = b.rank = rankBetween(prev, null);
		}
	};

	// ── Low-level mutators ──────────────────────────────────────
	const insertChildIds = (parent: BlockId | null, index: number, ids: BlockId[]) => {
		if (!ids.length) return;
		touchParentOrder(parent);
		const arr = rawChildren(parent);
		const clamped = Math.max(0, Math.min(index, arr.length));
		let prevRank = clamped > 0 ? (blocks.get(arr[clamped - 1]!)?.rank ?? null) : null;
		const nextRank = clamped < arr.length ? (blocks.get(arr[clamped]!)?.rank ?? null) : null;
		const needsRebalance = prevRank !== null && nextRank !== null && prevRank >= nextRank;
		for (const cid of ids) {
			const b = blocks.get(cid)!;
			touchBlock(cid);
			tx?.touchedStruct.add(cid);
			b.parent = parent;
			if (!needsRebalance) prevRank = b.rank = rankBetween(prevRank, nextRank);
		}
		arr.splice(clamped, 0, ...ids);
		if (needsRebalance) rebalanceRanks(arr);
		invalidateOrder();
	};

	const removeFromParent = (id: BlockId) => {
		const b = blocks.get(id);
		if (!b) return;
		touchParentOrder(b.parent);
		const arr = rawChildren(b.parent);
		const i = arr.indexOf(id);
		if (i >= 0) arr.splice(i, 1);
		invalidateOrder();
	};

	const createSpec = (spec: BlockSpec, parent: BlockId | null): BlockId => {
		touchBlock(spec.id);
		tx?.touchedStruct.add(spec.id);
		if (tombstones.has(spec.id)) {
			touchTombstone(spec.id);
			tombstones.delete(spec.id);
		}
		const norm = normalizePieces(
			(spec.content ?? []).map((item): Piece =>
				item.kind === 'text'
					? {
							kind: 'text',
							text: item.text,
							k: allocClock(item.text.length),
							...(cleanMarks(item.marks) !== undefined && { marks: cleanMarks(item.marks) })
						}
					: {
							kind: 'inline',
							id: item.id,
							type: item.type,
							k: allocClock(1),
							...(item.data !== undefined && { data: cloneJsonSafe(item.data) })
						}
			)
		);
		const blk: LocalBlock = {
			id: spec.id,
			type: spec.type,
			data: cloneJsonSafe(spec.data ?? {}),
			parent,
			children: [],
			pieces: norm.pieces,
			runs: norm.runs,
			len: norm.len,
			rank: 'V'
		};
		blocks.set(spec.id, blk);
		if (spec.children?.length) {
			let prevRank: string | null = null;
			for (const child of spec.children) {
				const cid = createSpec(child, spec.id);
				prevRank = blocks.get(cid)!.rank = rankBetween(prevRank, null);
				blk.children.push(cid);
			}
		}
		return spec.id;
	};

	const writeStep = (w: PlanStep) => {
		if (tx) tx.wrote = true;
		switch (w.op) {
			case 'insertBlocks': {
				const ids = w.specs.map((s) => createSpec(s, w.parent));
				insertChildIds(w.parent, w.index, ids);
				return;
			}
			case 'moveBlocks': {
				recordPreVisible(w.ids);
				for (const id of w.ids) removeFromParent(id);
				insertChildIds(w.parent, w.index, w.ids);
				return;
			}
			case 'deleteBlock': {
				const removeSet = new Set(w.removes);
				const root = blocks.get(w.id);
				if (!root) return;
				const parent = root.parent;
				touchParentOrder(parent);
				const arr = rawChildren(parent);
				const at = arr.indexOf(w.id);
				const promoted: BlockId[] = [];
				const walk = (bid: BlockId) => {
					const b = blocks.get(bid);
					if (!b) return;
					recordPreVisible([bid, ...b.children]);
					touchBlock(bid);
					tx?.touchedStruct.add(bid);
					if (b.children.length) touchParentOrder(bid);
					for (const cid of b.children) {
						if (removeSet.has(cid)) walk(cid);
						else promoted.push(cid);
					}
					touchTombstone(bid);
					tombstones.set(bid, { parent: b.parent, rank: b.rank });
					blocks.delete(bid);
				};
				walk(w.id);
				if (at >= 0) {
					const prevRank = at > 0 ? (blocks.get(arr[at - 1]!)?.rank ?? null) : null;
					const nextRank = at + 1 < arr.length ? (blocks.get(arr[at + 1]!)?.rank ?? null) : null;
					const needsRebalance = prevRank !== null && nextRank !== null && prevRank >= nextRank;
					let curRank = prevRank;
					for (const pid of promoted) {
						const pb = blocks.get(pid)!;
						touchBlock(pid);
						tx?.touchedStruct.add(pid);
						pb.parent = parent;
						if (!needsRebalance) curRank = pb.rank = rankBetween(curRank, nextRank);
					}
					arr.splice(at, 1, ...promoted);
					if (needsRebalance) rebalanceRanks(arr);
				}
				invalidateOrder();
				return;
			}
			case 'splitBlock': {
				const b = blocks.get(w.id);
				if (!b) return;
				touchBlock(w.id);
				tx?.touchedContent.add(w.id);
				const [left, right] = splitPieces(b.pieces, w.offset);
				const leftNorm = normalizePieces(left);
				const rightNorm = normalizePieces(right);
				b.pieces = leftNorm.pieces;
				b.runs = leftNorm.runs;
				b.len = leftNorm.len;
				touchBlock(w.newId);
				tx?.touchedStruct.add(w.newId);
				if (tombstones.has(w.newId)) {
					touchTombstone(w.newId);
					tombstones.delete(w.newId);
				}
				const born: LocalBlock = {
					id: w.newId,
					type: w.tail.type,
					data: cloneJsonSafe(w.tail.data ?? {}),
					parent: w.parent,
					children: [],
					pieces: rightNorm.pieces,
					runs: rightNorm.runs,
					len: rightNorm.len,
					rank: 'V'
				};
				blocks.set(w.newId, born);
				insertChildIds(w.parent, w.index, [w.newId]);
				return;
			}
			case 'mergeBlocks': {
				const from = blocks.get(w.from);
				const into = blocks.get(w.into);
				if (!from || !into) return;
				recordPreVisible([w.from, ...from.children]);
				touchBlock(w.into);
				tx?.touchedContent.add(w.into);
				const merged = normalizePieces([...into.pieces, ...from.pieces]);
				into.pieces = merged.pieces;
				into.runs = merged.runs;
				into.len = merged.len;
				if (from.children.length) {
					touchParentOrder(w.from);
					insertChildIds(w.into, into.children.length, [...from.children]);
					from.children = [];
				}
				removeFromParent(w.from);
				touchBlock(w.from);
				tx?.touchedStruct.add(w.from);
				touchTombstone(w.from);
				tombstones.set(w.from, { parent: from.parent, rank: from.rank });
				blocks.delete(w.from);
				invalidateOrder();
				return;
			}
			case 'setBlockType': {
				const b = blocks.get(w.id);
				if (!b || b.type === w.type) return;
				touchBlock(w.id);
				const oldRole = roles.of(b.type);
				const newRole = roles.of(w.type);
				const structural =
					oldRole.childless !== newRole.childless ||
					oldRole.line !== newRole.line ||
					oldRole.layout !== newRole.layout ||
					oldRole.table !== newRole.table;
				if (structural) touchParentOrder(w.id);
				b.type = w.type;
				tx?.touchedMeta.add(w.id);
				if (structural) invalidateOrder();
				return;
			}
			case 'patchData': {
				if (w.id === undefined) {
					const next = applyDataPatches(docDataObj, w.ops);
					if (!next || jsonEquals(docDataObj, next)) return;
					if (tx) {
						if (tx.beforeData === undefined) tx.beforeData = cloneJsonSafe(docDataObj);
						tx.dataChanged = true;
					}
					docDataObj = next;
					return;
				}
				const b = blocks.get(w.id);
				if (!b) return;
				if (w.inlineId !== undefined) {
					const idx = b.pieces.findIndex((r) => r.kind === 'inline' && r.id === w.inlineId);
					if (idx < 0) return;
					const atom = b.pieces[idx] as Extract<Piece, { kind: 'inline' }>;
					const next = applyDataPatches(atom.data ?? {}, w.ops);
					if (!next || jsonEquals(atom.data ?? {}, next)) return;
					touchBlock(w.id);
					const nextPieces = b.pieces.map((r, i) =>
						i === idx
							? ({ kind: 'inline', id: atom.id, type: atom.type, k: atom.k, data: next } as Piece)
							: r
					);
					const norm = normalizePieces(nextPieces);
					b.pieces = norm.pieces;
					b.runs = norm.runs;
					tx?.touchedContent.add(w.id);
					return;
				}
				const next = applyDataPatches(b.data, w.ops);
				if (!next || jsonEquals(b.data, next)) return;
				touchBlock(w.id);
				const tableColsChanged = isTable(w.id) && !jsonEquals(listedColumns(b.data), listedColumns(next));
				const cellMoved = isTableCell(w.id);
				if (tableColsChanged) for (const row of b.children) touchParentOrder(row);
				else if (cellMoved) touchParentOrder(b.parent);
				b.data = next;
				tx?.touchedMeta.add(w.id);
				if (tx && !trackedOrigins.has(tx.origin) && !undoManager.undoing && !undoManager.redoing) {
					for (const stack of [undoManager.undoStack, undoManager.redoStack])
						for (const item of stack) {
							const a = item.afterBlocks.get(w.id);
							if (a?.full) a.full.data = cloneJsonSafe(next);
							const bDelta = item.beforeBlocks.get(w.id);
							if (bDelta?.full) bDelta.full.data = cloneJsonSafe(next);
						}
				}
				if (tableColsChanged || cellMoved) invalidateOrder();
				return;
			}
			case 'insertText': {
				const b = blocks.get(w.id);
				if (!b || !w.text) return;
				touchBlock(w.id);
				tx?.touchedContent.add(w.id);
				const [left, right] = splitPieces(b.pieces, w.offset);
				const m = cleanMarks(w.marks);
				const k = allocClock(w.text.length);
				const inserted: Piece = m
					? { kind: 'text', text: w.text, marks: m, k }
					: { kind: 'text', text: w.text, k };
				const norm = normalizePieces([...left, inserted, ...right]);
				b.pieces = norm.pieces;
				b.runs = norm.runs;
				b.len = norm.len;
				return;
			}
			case 'insertInline': {
				const b = blocks.get(w.id);
				if (!b) return;
				touchBlock(w.id);
				tx?.touchedContent.add(w.id);
				const [left, right] = splitPieces(b.pieces, w.offset);
				const atom: Piece = {
					kind: 'inline',
					id: w.atom.id,
					type: w.atom.type,
					k: allocClock(1),
					...(w.atom.data !== undefined && { data: cloneJsonSafe(w.atom.data) })
				};
				const norm = normalizePieces([...left, atom, ...right]);
				b.pieces = norm.pieces;
				b.runs = norm.runs;
				b.len = norm.len;
				return;
			}
			case 'deleteText':
			case 'removeInline': {
				const b = blocks.get(w.id);
				const len = 'length' in w ? w.length : 1;
				if (!b || len <= 0) return;
				touchBlock(w.id);
				tx?.touchedContent.add(w.id);
				const [left, rest] = splitPieces(b.pieces, w.offset);
				const [removed, right] = splitPieces(rest, len);
				recordDeletedPieces(w.id, w.offset, removed);
				const norm = normalizePieces([...left, ...right]);
				b.pieces = norm.pieces;
				b.runs = norm.runs;
				b.len = norm.len;
				return;
			}
			case 'formatRange': {
				const b = blocks.get(w.id);
				if (!b || w.length <= 0) return;
				touchBlock(w.id);
				tx?.touchedContent.add(w.id);
				const [left, rest] = splitPieces(b.pieces, w.offset);
				const [mid, right] = splitPieces(rest, w.length);
				const formatted = mid.map((item): Piece => {
					if (item.kind !== 'text') return item;
					const cleaned = cleanMarks({ ...(item.marks ?? {}), ...w.marks });
					return cleaned
						? { kind: 'text', text: item.text, marks: cleaned, k: item.k }
						: { kind: 'text', text: item.text, k: item.k };
				});
				const norm = normalizePieces([...left, ...formatted, ...right]);
				b.pieces = norm.pieces;
				b.runs = norm.runs;
				b.len = norm.len;
				return;
			}
		}
	};

	// ── Local UndoManager (field-granular!) ─────────────────────
	const captureTimeout = options.history?.captureTimeout ?? 500;
	const historyLimit = options.history?.limit ?? 100;
	const undoListeners = new Set<(e: { stackItem: LocalStackItem }) => void>();
	let lastCapture = 0;

	const diffBlockDelta = (before: BlockSnap | null, after: BlockSnap | null): [BlockDelta, BlockDelta] | null => {
		if (before === null && after === null) return null;
		if (before === null && after !== null)
			return [{ removed: true }, { created: true, full: after }];
		if (before !== null && after === null)
			return [{ created: true, full: before }, { removed: true }];
		const b: BlockDelta = {};
		const a: BlockDelta = {};
		let any = false;
		if (before!.type !== after!.type) {
			b.type = before!.type;
			a.type = after!.type;
			any = true;
		}
		if (!jsonEquals(before!.data, after!.data)) {
			b.data = before!.data;
			a.data = after!.data;
			any = true;
		}
		if (
			before!.parent !== after!.parent ||
			before!.rank !== after!.rank ||
			before!.children.length !== after!.children.length ||
			before!.children.some((id, i) => id !== after!.children[i])
		) {
			b.parent = before!.parent;
			b.children = before!.children;
			b.rank = before!.rank;
			a.parent = after!.parent;
			a.children = after!.children;
			a.rank = after!.rank;
			any = true;
		}
		if (!jsonEquals(before!.pieces, after!.pieces)) {
			b.pieces = before!.pieces;
			b.runs = before!.runs;
			b.len = before!.len;
			a.pieces = after!.pieces;
			a.runs = after!.runs;
			a.len = after!.len;
			any = true;
		}
		return any ? [b, a] : null;
	};

	const applyDeltaToSnap = (snap: BlockSnap, d: BlockDelta): BlockSnap => ({
		type: d.type !== undefined ? d.type : snap.type,
		data: d.data !== undefined ? d.data : snap.data,
		parent: d.children !== undefined ? d.parent! : snap.parent,
		children: d.children !== undefined ? d.children : snap.children,
		rank: d.children !== undefined ? d.rank! : snap.rank,
		pieces: d.pieces !== undefined ? d.pieces : snap.pieces,
		runs: d.pieces !== undefined ? d.runs! : snap.runs,
		len: d.pieces !== undefined ? d.len! : snap.len
	});

	const mergeDelta = (dst: BlockDelta, src: BlockDelta, keepDst: boolean) => {
		if (keepDst) {
			if (dst.removed || dst.created) return;
			if (src.created && src.full) {
				const full = applyDeltaToSnap(src.full, dst);
				for (const k of Object.keys(dst)) delete (dst as Record<string, unknown>)[k];
				dst.created = true;
				dst.full = full;
				return;
			}
			if (src.type !== undefined && dst.type === undefined) dst.type = src.type;
			if (src.data !== undefined && dst.data === undefined) dst.data = src.data;
			if (src.children !== undefined && dst.children === undefined) {
				dst.parent = src.parent;
				dst.children = src.children;
				dst.rank = src.rank;
			}
			if (src.pieces !== undefined && dst.pieces === undefined) {
				dst.pieces = src.pieces;
				dst.runs = src.runs;
				dst.len = src.len;
			}
			return;
		}
		if (src.removed) {
			for (const k of Object.keys(dst)) delete (dst as Record<string, unknown>)[k];
			dst.removed = true;
			return;
		}
		if (src.created && src.full) {
			for (const k of Object.keys(dst)) delete (dst as Record<string, unknown>)[k];
			dst.created = true;
			dst.full = src.full;
			return;
		}
		if (dst.created && dst.full) {
			dst.full = applyDeltaToSnap(dst.full, src);
			return;
		}
		if (src.type !== undefined) dst.type = src.type;
		if (src.data !== undefined) dst.data = src.data;
		if (src.children !== undefined) {
			dst.parent = src.parent;
			dst.children = src.children;
			dst.rank = src.rank;
		}
		if (src.pieces !== undefined) {
			dst.pieces = src.pieces;
			dst.runs = src.runs;
			dst.len = src.len;
		}
	};

	const restoreDeltas = (
		deltas: Map<BlockId, BlockDelta>,
		snapRoot: BlockId[] | undefined,
		snapData: JsonObj | undefined,
		snapTombstones: Map<BlockId, { parent: BlockId | null; rank: string } | null>
	) => {
		if (tx) tx.wrote = true;
		const affectedParents = new Set<BlockId | null>();
		if (snapRoot !== undefined) affectedParents.add(null);
		for (const [id, d] of deltas) {
			const cur = blocks.get(id);
			if (cur) {
				recordPreVisible([id]);
				affectedParents.add(cur.parent);
				affectedParents.add(id);
				if (isTable(id)) for (const row of cur.children) affectedParents.add(row);
			}
			if (d.full) affectedParents.add(d.full.parent);
			else if (d.parent !== undefined) affectedParents.add(d.parent);
		}
		for (const p of affectedParents) touchParentOrder(p);
		if (snapRoot !== undefined) {
			touchRoot();
			rootChildren = [...snapRoot];
		}
		for (const [id, d] of deltas) {
			touchBlock(id);
			if (d.removed) {
				blocks.delete(id);
				continue;
			}
			if (d.created && d.full) {
				const s = d.full;
				blocks.set(id, {
					id,
					type: s.type,
					data: cloneJsonSafe(s.data),
					parent: s.parent,
					children: [...s.children],
					pieces: [...s.pieces],
					runs: [...s.runs],
					len: s.len,
					rank: s.rank
				});
				continue;
			}
			const cur = blocks.get(id);
			if (!cur) continue;
			if (d.type !== undefined) {
				cur.type = d.type;
				tx?.touchedMeta.add(id);
			}
			if (d.data !== undefined) {
				cur.data = cloneJsonSafe(d.data);
				tx?.touchedMeta.add(id);
			}
			if (d.children !== undefined) {
				cur.parent = d.parent!;
				cur.children = [...d.children];
				cur.rank = d.rank!;
			}
			if (d.pieces !== undefined) {
				cur.pieces = [...d.pieces];
				cur.runs = [...d.runs!];
				cur.len = d.len!;
				tx?.touchedContent.add(id);
			}
		}
		for (const [id, ts] of snapTombstones) {
			touchTombstone(id);
			if (ts === null) tombstones.delete(id);
			else tombstones.set(id, ts);
		}
		if (snapData !== undefined) {
			if (tx && tx.beforeData === undefined) tx.beforeData = cloneJsonSafe(docDataObj);
			if (tx) tx.dataChanged = true;
			docDataObj = cloneJsonSafe(snapData);
		}
		invalidateOrder();
	};

	const undoManager = {
		undoStack: [] as LocalStackItem[],
		redoStack: [] as LocalStackItem[],
		undoing: false,
		redoing: false,
		currStackItem: null as LocalStackItem | null,
		trackedOrigins,
		captureTimeout,
		limit: historyLimit,
		captureTransaction: (tr: { local?: boolean }) => tr.local !== false,
		get lastChange() {
			return lastCapture;
		},
		set lastChange(v: number) {
			lastCapture = v;
		},
		observe(fn: (e: { stackItem: LocalStackItem }) => void) {
			undoListeners.add(fn);
			return () => void undoListeners.delete(fn);
		},
		stopCapturing() {
			lastCapture = 0;
		},
		canUndo() {
			return this.undoStack.length > 0;
		},
		canRedo() {
			return this.redoStack.length > 0;
		},
		undo(): LocalStackItem | null {
			const item = this.undoStack.pop();
			if (!item) return null;
			this.undoing = true;
			this.currStackItem = item;
			lastCapture = 0;
			try {
				doc.transact(() => {
					restoreDeltas(item.beforeBlocks, item.beforeRoot, item.beforeData, item.beforeTombstones);
				}, undoManager);
				const redoItem: LocalStackItem = { ...item, meta: new Map() };
				this.redoStack.push(redoItem);
				for (const fn of [...undoListeners]) fn({ stackItem: redoItem });
			} finally {
				this.undoing = false;
				this.currStackItem = null;
			}
			return item;
		},
		redo(): LocalStackItem | null {
			const item = this.redoStack.pop();
			if (!item) return null;
			this.redoing = true;
			this.currStackItem = item;
			lastCapture = 0;
			try {
				doc.transact(() => {
					restoreDeltas(item.afterBlocks, item.afterRoot, item.afterData, item.afterTombstones);
				}, undoManager);
				const undoItem: LocalStackItem = { ...item, meta: new Map() };
				this.undoStack.push(undoItem);
				for (const fn of [...undoListeners]) fn({ stackItem: undoItem });
			} finally {
				this.redoing = false;
				this.currStackItem = null;
			}
			return item;
		},
		clear(clearUndo = true, clearRedo = true) {
			if (clearUndo) this.undoStack.length = 0;
			if (clearRedo) this.redoStack.length = 0;
			lastCapture = 0;
		},
		end() {
			this.clear();
		},
		destroy() {
			this.clear();
			undoListeners.clear();
		}
	};

	const captureHistory = (t: TxState, trObj: { origin: unknown; local: boolean }) => {
		if (
			!t.wrote ||
			!trackedOrigins.has(t.origin) ||
			undoManager.undoing ||
			undoManager.redoing ||
			!undoManager.captureTransaction(trObj)
		)
			return;
		const beforeBlocks = new Map<BlockId, BlockDelta>();
		const afterBlocks = new Map<BlockId, BlockDelta>();
		for (const [id, before] of t.beforeBlocks) {
			const cur = blocks.get(id);
			const pair = diffBlockDelta(before, cur ? snapOf(cur) : null);
			if (pair) {
				beforeBlocks.set(id, pair[0]);
				afterBlocks.set(id, pair[1]);
			}
		}
		const rootChanged =
			t.beforeRoot !== undefined &&
			(t.beforeRoot.length !== rootChildren.length ||
				t.beforeRoot.some((id, i) => id !== rootChildren[i]));
		const dataChanged = t.beforeData !== undefined && !jsonEquals(t.beforeData, docDataObj);
		if (!beforeBlocks.size && !rootChanged && !dataChanged) return;
		const afterTombstones = new Map<BlockId, { parent: BlockId | null; rank: string } | null>();
		for (const id of t.beforeTombstones.keys()) afterTombstones.set(id, tombstones.get(id) ?? null);
		const now = Date.now();
		const top = undoManager.undoStack.at(-1);
		if (
			top &&
			lastCapture > 0 &&
			now - lastCapture < undoManager.captureTimeout &&
			top.origin === t.origin
		) {
			for (const [id, d] of beforeBlocks) {
				const prev = top.beforeBlocks.get(id);
				if (prev) mergeDelta(prev, d, true);
				else top.beforeBlocks.set(id, d);
			}
			for (const [id, d] of afterBlocks) {
				const prev = top.afterBlocks.get(id);
				if (prev) mergeDelta(prev, d, false);
				else top.afterBlocks.set(id, d);
			}
			if (rootChanged) {
				top.beforeRoot ??= t.beforeRoot;
				top.afterRoot = [...rootChildren];
			}
			if (dataChanged) {
				top.beforeData ??= t.beforeData;
				top.afterData = cloneJsonSafe(docDataObj);
			}
			for (const [id, ts] of t.beforeTombstones)
				if (!top.beforeTombstones.has(id)) top.beforeTombstones.set(id, ts);
			for (const [id, ts] of afterTombstones) top.afterTombstones.set(id, ts);
			top.time = now;
			lastCapture = now;
			undoManager.redoStack.length = 0;
			for (const fn of [...undoListeners]) fn({ stackItem: top });
			return;
		}
		const item: LocalStackItem = {
			meta: new Map(),
			origin: t.origin,
			time: now,
			beforeBlocks,
			afterBlocks,
			...(rootChanged && { beforeRoot: t.beforeRoot, afterRoot: [...rootChildren] }),
			...(dataChanged && { beforeData: t.beforeData, afterData: cloneJsonSafe(docDataObj) }),
			beforeTombstones: t.beforeTombstones,
			afterTombstones
		};
		undoManager.undoStack.push(item);
		if (undoManager.undoStack.length > undoManager.limit) undoManager.undoStack.shift();
		undoManager.redoStack.length = 0;
		lastCapture = now;
		for (const fn of [...undoListeners]) fn({ stackItem: item });
	};

	const buildChange = (t: TxState): DocChange | null => {
		const added = new Map<BlockId, ProjectedBlock>();
		const removed = new Set<BlockId>();
		const moved = new Set<BlockId>();
		const meta = new Map<BlockId, { type: string; data?: Record<string, unknown> }>();
		const content = new Map<BlockId, readonly ContentRun[]>();
		const orderMap = new Map<BlockId | null, readonly BlockId[]>();

		for (const [id, before] of t.beforeBlocks) {
			const nowLive = live(id);
			const wasLive = before !== null && (t.preVisible.has(id) || before.parent !== undefined);
			if (before === null && nowLive) {
				added.set(id, projectBlock(id));
			} else if (before !== null && !nowLive) {
				removed.add(id);
				if (before.children.length) orderMap.set(id, EMPTY_IDS);
			} else if (wasLive && nowLive) {
				const prevPos = t.preVisible.get(id);
				const nowPos = positionOf(id);
				if (
					prevPos &&
					nowPos &&
					(prevPos.parent !== nowPos.parent || prevPos.index !== nowPos.index)
				)
					moved.add(id);
			}
		}
		for (const p of t.touchedParents) {
			const prev = t.beforeOrder.get(p) ?? [];
			if (p !== null && !live(p)) {
				if (prev.length) orderMap.set(p, EMPTY_IDS);
				for (const id of prev) {
					if (!live(id)) removed.add(id);
					else {
						const prevPos = t.preVisible.get(id);
						const nowPos = positionOf(id);
						if (
							prevPos &&
							nowPos &&
							(prevPos.parent !== nowPos.parent || prevPos.index !== nowPos.index)
						)
							moved.add(id);
					}
				}
				continue;
			}
			const curr = childrenIds(p);
			if (prev.length !== curr.length || prev.some((id, i) => id !== curr[i])) {
				orderMap.set(p, Object.freeze(curr));
				for (const id of prev) if (!live(id)) removed.add(id);
				for (const id of curr) {
					const prevPos = t.preVisible.get(id);
					const nowPos = positionOf(id);
					if (
						prevPos &&
						nowPos &&
						(prevPos.parent !== nowPos.parent || prevPos.index !== nowPos.index)
					)
						moved.add(id);
				}
			}
		}
		for (const id of t.touchedMeta) {
			if (!live(id) || added.has(id)) continue;
			const b = blocks.get(id)!;
			meta.set(id, { type: blockTypeOf(id) ?? b.type, data: cloneJsonSafe(b.data) });
		}
		for (const id of t.touchedContent) {
			if (!live(id) || added.has(id)) continue;
			content.set(id, runs(id));
		}
		const changed =
			added.size > 0 ||
			removed.size > 0 ||
			moved.size > 0 ||
			meta.size > 0 ||
			content.size > 0 ||
			orderMap.size > 0 ||
			t.dataChanged;
		if (!changed) return null;
		version++;
		return {
			origin: t.origin,
			local: t.local,
			version,
			added,
			removed,
			moved,
			meta,
			content,
			order: orderMap,
			...(t.dataChanged && { data: docData() })
		};
	};

	const doc = {
		clientID: 1,
		_transaction: null as { origin: unknown; local: boolean } | null,
		on(name: string, fn: (...args: unknown[]) => void) {
			getOr(docListeners, name, () => new Set()).add(fn);
		},
		off(name: string, fn: (...args: unknown[]) => void) {
			docListeners.get(name)?.delete(fn);
		},
		transact<R>(fn: () => R, origin: unknown = null): R {
			if (tx) return fn();
			emitDoc('beforeAllTransactions', doc);
			const trObj = { origin, local: true };
			const current: TxState = {
				origin,
				local: true,
				wrote: false,
				beforeBlocks: new Map(),
				beforeTombstones: new Map(),
				beforeOrder: new Map(),
				preVisible: new Map(),
				touchedParents: new Set(),
				touchedMeta: new Set(),
				touchedContent: new Set(),
				touchedStruct: new Set(),
				dataChanged: false
			};
			tx = current;
			doc._transaction = trObj;
			emitDoc('beforeTransaction', trObj, doc);
			let result: R;
			try {
				result = fn();
			} finally {
				const finished = tx;
				tx = null;
				if (finished) {
					const change = buildChange(finished);
					if (readiness !== 'pending' && change) captureHistory(finished, trObj);
					if (change) {
						callEach('[edytor] onChange', [...changeListeners], change);
						emitDoc('update', new Uint8Array(0), finished.origin, doc, trObj);
					}
					emitDoc('afterTransaction', trObj, doc);
					doc._transaction = null;
				} else {
					doc._transaction = null;
				}
			}
			return result;
		},
		destroy() {
			emitDoc('destroy', doc);
			docListeners.clear();
		}
	};

	// ── Shared docOps planner ───────────────────────────────────
	const collides = (specs: readonly BlockSpec[]): boolean => {
		const seen = new Set<BlockId>();
		const walk = (list: readonly BlockSpec[]): boolean => {
			for (const s of list) {
				if (seen.has(s.id) || hasBlock(s.id) || s.id.includes('\u0000')) return true;
				seen.add(s.id);
				if (s.children && walk(s.children)) return true;
			}
			return false;
		};
		return walk(specs);
	};

	const ops = docOps({
		roles,
		version: () => version,
		orderInfo: getOrder,
		displayType: displayTypeOf,
		storedType: (id) => blocks.get(id)?.type,
		hasBlock,
		collides,
		isSelfOrDescendant: (desc, anc) => desc === anc || ancestorsOf(desc).includes(anc),
		displaysOf: (id) => [id],
		rawDataOf: blockDataOf,
		planData: (id, inlineId, patches) => {
			const cur = dataObjOf(id, inlineId);
			if (!cur) return [];
			const next = applyDataPatches(cur, patches);
			if (next === null) return null;
			return jsonEquals(cur, next) ? [] : [['d/', next]];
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
		next,
		previous,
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
		if (destroyed) throw new Error('document: the document is destroyed');
		if (!('writes' in p)) return p;
		if (p.version !== version)
			throw new Error('[edytor-doc] stale plan: prepared against another document version');
		if (!p.writes.length) return NOOP;
		return doc.transact(() => {
			for (const w of p.writes) writeStep(w);
			version++;
			return { status: 'applied', ids: p.ids };
		});
	};

	const compose = (...parts: Prepared[]): Prepared => {
		const plans = parts as Plan[];
		return (
			parts.find((p) => !('writes' in p)) ?? {
				...ops.plan(
					plans.flatMap((p) => p.ids),
					plans.flatMap((p) => p.writes)
				),
				version: Math.min(...plans.map((p) => p.version))
			}
		);
	};

	const toJSON = (): JSONDoc => {
		const data = docData();
		const children = childrenIds(null).map(blockJSON);
		return Object.keys(data).length ? { data: data as JSONDoc['data'], children } : { children };
	};

	const api: DocumentOperations = {
		project: (): ProjectedDoc => ({ children: childrenIds(null).map(projectBlock) }),
		toJSON,
		blockJSON: byRef(blockJSON),
		childrenIds: byRef(childrenIds),
		positionOf: byRef(positionOf),
		pathOf: byRef(pathOf),
		parentOf: byRef((id: BlockId) => positionOf(id)?.parent ?? null),
		ancestorsOf: byRef(ancestorsOf),
		listBlockIds: () => [...blocks.keys()],
		blockText: byRef(blockText),
		blockTypeOf: byRef(blockTypeOf),
		blockDataOf: byRef(blockDataOf),
		docData,
		dataItemIds,
		dataPreview,
		blockAttribution: () => undefined,
		displayLength: byRef(displayLength),
		contentItems: byRef(contentItems),
		hasBlock: byRef(hasBlock),
		isVisibleBlock: byRef(live),
		order,
		compare: (a: BlockId, b: BlockId) => compare(ref(a), ref(b)),
		next: byRef(next),
		previous: byRef(previous),
		anchorAt: byRef(anchorAt),
		resolveAnchor,
		isVoid: byRef(isVoid),
		isIsland: byRef(isIsland),
		isLines: byRef(isLines),
		isLayout: byRef(isLayout),
		isLayoutItem: byRef(isLayoutItem),
		besideAt: (id: BlockId, kind?: string) => ops.besideAt(id, kind),
		islandOf: byRef(islandOf),
		isTable: byRef(isTable),
		isTableRow: byRef(isTableRow),
		isTableCell: byRef(isTableCell),
		tableOf: byRef(tableOf),
		tableColumns: byRef(tableColumns),
		tableGrid: byRef(tableGrid),
		insideIsland: byRef(insideIsland),
		canPlace: (ids: readonly BlockId[], parent?: BlockId | null) =>
			ops.canPlace(ids.map(ref), parent == null ? parent : ref(parent)),
		canMerge: (from: BlockId, into: BlockId) => ops.canMerge(ref(from), ref(into)),
		fits: (parent: BlockId | null, kind: string) =>
			ops.fits(parent == null ? null : ref(parent), ref(kind)),
		nestParent: (ids: readonly BlockId[], parent: BlockId) =>
			ops.nestParent(ids.map(ref), ref(parent)),
		landingOf: (id: BlockId, kind: string, after?: boolean) =>
			ops.landingOf(ref(id), ref(kind), after),
		runs: byRef(runs),
		onChange: (listener: (change: DocChange) => void) => {
			changeListeners.add(listener);
			return () => void changeListeners.delete(listener);
		},
		...applied(prepare, apply),
		prepare,
		apply,
		compose,
		transact: <R>(fn: () => R, origin?: unknown): R => doc.transact(fn, origin),
		get version() {
			return version;
		}
	};

	const seed = (value: JSONBlock[], data?: JsonObj) => {
		const list = value.length
			? value.map((b) => sanitizeSpec(jsonBlockToSpec(b)))
			: [sanitizeSpec({ id: genId('b'), type: defaultType, data: {} })];
		doc.transact(() => {
			if (isRecord(data) && Object.keys(data).length) {
				docDataObj = sanitizeWireJson(data);
				if (tx) tx.dataChanged = true;
			}
			const ids = list.map((s) => createSpec(s, null));
			insertChildIds(null, 0, ids);
		}, 'seed');
	};

	const facade = Object.defineProperties(
		{
			seed,
			dispose: () => {
				changeListeners.clear();
			},
			createUndoManager: () => undoManager as unknown as YUndoManager,
			childSlots: byRef(childSlots),
			slotOf: byRef(slotOf),
			crdtId: byRef((id: BlockId) => (blocks.has(id) ? id : null)),
			followUndo: (anchor: DocAnchor) => anchor,
			rolesChanged: () => {
				kindsCache = new Map();
				declaredCache = undefined;
				invalidateOrder();
			},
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
		get clientID() {
			return doc.clientID;
		},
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
		set access(next: 'write' | 'suggest' | 'comment' | 'read') {
			access = next;
		},
		get writable() {
			return !destroyed && (access === 'write' || access === 'suggest');
		},
		get syncPending() {
			return false;
		},
		get syncRefusal() {
			return null;
		},
		get history() {
			if (destroyed) throw new Error('history: the document is destroyed');
			if (readiness === 'pending') throw new Error('history: the document is not ready');
			return undoManager as unknown as YUndoManager;
		},
		get data() {
			return (dataProxy ??= propsProxy(
				docData,
				(patches) => void apply(prepare.patchData(null, patches)),
				() => []
			));
		},
		adoptSemantics(incoming: DocumentSemanticsConfig) {
			const next = mergeSemantics(capability.config, incoming);
			capability.config = next;
			capability.of = facadeConfigOf(next);
			facade.rolesChanged();
		},
		defaultChild(parentType: string | null) {
			return (
				(parentType === null ? undefined : capability.of.defaultChildOf(parentType)) ?? defaultType
			);
		},
		rendersContent(type: string) {
			return capability.of.rendersContent(type);
		},
		sync(value: JSONDoc = { children: [] }) {
			if (destroyed) throw new Error('sync: the document is destroyed');
			if (readiness !== 'pending') return;
			seed(value.children ?? [], value.data as JsonObj | undefined);
			readiness = 'local';
			const listeners = [...readyListeners];
			readyListeners.clear();
			callEach('[edytor-document] ready', listeners);
		},
		trackOrigin(origin: unknown) {
			if (!destroyed) trackedOrigins.add(origin);
		},
		untrackOrigin(origin: unknown) {
			if (!destroyed) trackedOrigins.delete(origin);
		},
		clearHistory() {
			undoManager.clear();
		},
		endHistory() {
			if (!destroyed) undoManager.end();
		},
		transact<T>(cb: () => T, origin: unknown = transaction): T {
			return doc.transact(cb, origin);
		},
		onReady(listener: () => void) {
			if (destroyed) return () => {};
			readyListeners.add(listener);
			return () => void readyListeners.delete(listener);
		},
		onWritableChange() {
			return () => {};
		},
		onSyncRefused() {
			return () => {};
		},
		attachSync() {
			throw new Error(
				'Edytor: `sync` requires a CRDT document — pass `document={createDocument()}` or use `<CollaborativeEdytor />`.'
			);
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			undoManager.destroy();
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
