/** Pure CRDT table ops applied on a document: `tables(doc).insertTableRow('T', 0)`. */
import { id as newId } from '$lib/utils.js';
import { columnIds } from '$lib/crdt/tables.js';
import { ref, refused } from '$lib/crdt/doc/plan.js';
import type { DataPatch } from '$lib/crdt/data.js';
import type { BlockId, BlockSpec } from '$lib/crdt/placement/model.js';
import type { DocumentOperations } from '$lib/crdt/operations.js';
import type { Prepared } from '$lib/crdt/doc/types.js';
import type { OpResult } from '$lib/crdt/index.js';

type TableColumn = { id: string; width?: number };
type Doc = Omit<DocumentOperations, 'transact'> & {
	apply(plan: Prepared): OpResult;
};
const REFUSED = refused(null);

type Adopted = {
	columns: TableColumn[];
	raw: (string | null)[];
	listed: boolean;
	adopt: Prepared[];
	first: DataPatch[];
	grid: NonNullable<ReturnType<DocumentOperations['tableGrid']>>;
	row: string;
	cell: string;
};

const clamp = (n: number, max: number) => Math.max(0, Math.min(Math.trunc(n) || 0, max));

const adopted = (doc: Doc, table: BlockId): Adopted | null => {
	const grid = doc.tableGrid(table);
	const head = grid?.rows[0];
	const sample = head?.cells.find((c) => c !== null);
	if (!grid || !head || !sample) return null;
	const row = doc.blockTypeOf(head.id)!;
	const cell = doc.blockTypeOf(sample)!;
	const listed = doc.tableColumns(table);
	const columns = listed ?? grid.columns.map((_, i) => ({ id: `c${i + 1}` }));
	const cIds = columns.map((c) => c.id);
	return {
		columns,
		raw: listed ? columnIds(doc.blockDataOf(table))! : cIds,
		listed: listed !== null,
		adopt: listed
			? []
			: grid.rows.flatMap((r) =>
					r.cells.flatMap((cid, i) =>
						cid === null
							? []
							: [doc.prepare.patchData(cid, [{ path: ['column'], value: cIds[i]! }])]
					)
				),
		first: listed ? [] : [{ path: ['columns'], value: columns }],
		grid: listed ? grid : { columns: cIds, rows: grid.rows },
		row,
		cell
	};
};

const copyProps = (doc: Doc, t: BlockId, a: Adopted, ps: DataPatch[] = []): Prepared[] => [
	...a.adopt,
	doc.prepare.patchData(t, [...a.first, ...ps])
];

const planOf = (doc: Doc, ids: readonly BlockId[], parts: Prepared[]): Prepared => {
	const p = doc.compose(...parts);
	return 'writes' in p ? { ...p, ids } : p;
};

const cellSpec = (a: Adopted, column: string): BlockSpec => ({
	id: newId('b'),
	type: a.cell,
	data: { column }
});

const posIn = (a: Adopted | null, col: string | number) => {
	if (!a) return -1;
	const at = typeof col === 'number' ? col : a.listed ? a.grid.columns.indexOf(col) : Number(col);
	return Number.isInteger(at) && at >= 0 && at < a.grid.columns.length ? at : -1;
};

const rawIdx = (a: Adopted, at: number) => {
	const id = a.columns[at]?.id;
	const i = id === undefined ? -1 : a.raw.indexOf(id);
	return i < 0 ? a.raw.length : i;
};

const slotOf = (doc: Doc, cells: readonly (BlockId | null)[], row: BlockId, at: number) =>
	Math.min(cells.slice(0, at).filter((x) => x !== null).length, doc.childrenIds(row).length);

const colPlan = (doc: Doc, table: BlockId, col: string | number) => {
	const t = ref(table);
	const a = adopted(doc, t);
	const at = posIn(a, col);
	return a && at >= 0 ? { t, a, at } : null;
};

const ops = {
	insertTableRow: (doc: Doc, table: BlockId, index: number): Prepared => {
		table = ref(table);
		const a = adopted(doc, table);
		if (!a) return REFUSED;
		const row: BlockSpec = {
			id: newId('b'),
			type: a.row,
			data: {},
			children: a.columns.map((c) => cellSpec(a, c.id))
		};
		return planOf(
			doc,
			[row.id],
			[
				...copyProps(doc, table, a),
				doc.prepare.insertBlocks(
					{ parent: table, index: clamp(index, doc.childrenIds(table).length) },
					[row]
				)
			]
		);
	},
	deleteTableRows: (doc: Doc, rows: readonly BlockId[]): Prepared => {
		const ids = [...new Set(rows.map(ref))];
		return !ids.length || ids.some((id) => !doc.isVisibleBlock(id) || !doc.isTableRow(id))
			? REFUSED
			: doc.prepare.deleteBlocks(ids);
	},
	insertTableColumn: (doc: Doc, table: BlockId, index: number, width?: number): Prepared => {
		table = ref(table);
		const a = adopted(doc, table);
		if (!a) return REFUSED;
		const at = clamp(index, a.columns.length);
		const col: TableColumn =
			typeof width === 'number' && Number.isFinite(width) && width > 0
				? { id: newId('c'), width }
				: { id: newId('c') };
		return planOf(
			doc,
			[table],
			[
				...copyProps(doc, table, a, [{ path: ['columns'], splice: [rawIdx(a, at), 0, col] }]),
				...a.grid.rows.map((r) =>
					doc.prepare.insertBlocks({ parent: r.id, index: slotOf(doc, r.cells, r.id, at) }, [
						cellSpec(a, col.id)
					])
				)
			]
		);
	},
	deleteTableColumn: (doc: Doc, table: BlockId, column: string | number): Prepared => {
		const h = colPlan(doc, table, column);
		if (!h) return REFUSED;
		const { t, a, at } = h;
		if (a.grid.columns.length === 1) return doc.prepare.deleteBlock(t, { keepChildren: false });
		const id = a.grid.columns[at]!;
		const items = a.listed ? doc.dataItemIds(t, ['columns']) : [];
		return planOf(
			doc,
			[t],
			[
				...copyProps(
					doc,
					t,
					a,
					a.listed
						? a.raw.flatMap((c, i) =>
								c === id && items[i] ? [{ path: ['columns', items[i]!] }] : []
							)
						: [{ path: ['columns'], splice: [at, 1] }]
				),
				doc.prepare.deleteBlocks(a.grid.rows.flatMap((r) => r.cells[at] ?? []))
			]
		);
	},
	moveTableColumn: (doc: Doc, table: BlockId, column: string | number, to: number): Prepared => {
		const h = colPlan(doc, table, column);
		const dest = Math.trunc(to);
		if (!h || h.at >= h.a.columns.length || !(dest >= 0 && dest < h.a.columns.length))
			return REFUSED;
		const { t, a, at: from } = h;
		if (from === dest) return planOf(doc, [t], copyProps(doc, t, a));
		const moved = a.columns.map((_, i) => i);
		moved.splice(from, 1);
		moved.splice(dest, 0, from);
		const firsts = moved.map((i) => rawIdx(a, i));
		const rest = a.raw.map((_, i) => i).filter((i) => !firsts.includes(i));
		return planOf(
			doc,
			[t],
			copyProps(doc, t, a, [{ path: ['columns'], order: [...firsts, ...rest] }])
		);
	},
	moveTableRows: (doc: Doc, rows: readonly BlockId[], to: number): Prepared => {
		const ids = rows.map(ref);
		const table = ids.length ? doc.parentOf(ids[0]!) : null;
		if (table === null || ids.some((id) => !doc.isTableRow(id) || doc.parentOf(id) !== table))
			return REFUSED;
		return doc.prepare.moveBlocks(ids, {
			parent: table,
			index: clamp(to, doc.childrenIds(table).length)
		});
	},
	fillTableCell: (doc: Doc, row: BlockId, column: string | number): Prepared => {
		row = ref(row);
		if (!doc.isTableRow(row)) return REFUSED;
		const h = colPlan(doc, doc.parentOf(row)!, column);
		const shown = h?.a.grid.rows.find((r) => r.id === row);
		if (!h || !shown || shown.cells[h.at] !== null) return REFUSED;
		const { t, a, at } = h;
		const id = a.grid.columns[at]!;
		const spec = cellSpec(a, id);
		return planOf(
			doc,
			[spec.id],
			[
				...copyProps(
					doc,
					t,
					a,
					at < a.columns.length ? [] : [{ path: ['columns'], splice: [a.raw.length, 0, { id }] }]
				),
				doc.prepare.insertBlocks({ parent: row, index: slotOf(doc, shown.cells, row, at) }, [spec])
			]
		);
	}
};

type Rest<F> = F extends (doc: Doc, ...args: infer A) => unknown ? A : never;
export type TableOps = { [K in keyof typeof ops]: (...args: Rest<(typeof ops)[K]>) => OpResult };

export const tables = (doc: Doc): TableOps =>
	Object.fromEntries(
		Object.entries(ops).map(([name, op]) => [
			name,
			(...args: unknown[]) => doc.apply((op as (d: Doc, ...a: unknown[]) => Prepared)(doc, ...args))
		])
	) as TableOps;
