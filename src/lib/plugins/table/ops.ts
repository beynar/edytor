import { id as newId } from '$lib/utils.js';
import { columnIds } from '$lib/crdt/tables.js';
import { ref, refused } from '$lib/crdt/doc/plan.js';
import type { DataPatch } from '$lib/crdt/data.js';
import type { BlockId, BlockSpec } from '$lib/crdt/placement/model.js';
import type { DocumentOperations } from '$lib/crdt/operations.js';
import type { Prepared } from '$lib/crdt/doc/types.js';

type TableColumn = { id: string; width?: number };
type Doc = Omit<DocumentOperations, 'transact'>;
const REFUSED = refused(null);

type Adopted = {
	columns: TableColumn[];
	raw: (string | null)[];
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
	if (listed !== null)
		return {
			columns: listed,
			raw: columnIds(doc.blockDataOf(table))!,
			adopt: [],
			first: [],
			grid,
			row,
			cell
		};
	const columns = grid.columns.map((_, i) => ({ id: `c${i + 1}` }));
	const cIds = columns.map((c) => c.id);
	return {
		columns,
		raw: cIds,
		adopt: grid.rows.flatMap((r) =>
			r.cells.flatMap((cid, i) =>
				cid === null ? [] : [doc.prepare.patchData(cid, [{ path: ['column'], value: cIds[i]! }])]
			)
		),
		first: [{ path: ['columns'], value: columns }],
		grid: { columns: cIds, rows: grid.rows },
		row,
		cell
	};
};

const colsParts = (doc: Doc, t: BlockId, a: Adopted, ps: DataPatch[] = []): Prepared[] => [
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

const posIn = (a: Adopted, listed: boolean, col: string | number) => {
	const at = typeof col === 'number' ? col : listed ? a.grid.columns.indexOf(col) : Number(col);
	return Number.isInteger(at) && at >= 0 && at < a.grid.columns.length ? at : -1;
};

const rawIdx = (a: Adopted, at: number) => {
	const id = a.columns[at]?.id;
	const i = id === undefined ? -1 : a.raw.indexOf(id);
	return i < 0 ? a.raw.length : i;
};

const slotOf = (doc: Doc, cells: readonly (BlockId | null)[], row: BlockId, at: number) =>
	Math.min(cells.slice(0, at).filter((x) => x !== null).length, doc.childrenIds(row).length);

export const insertTableRow = (doc: Doc, table: BlockId, index: number): Prepared => {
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
			...colsParts(doc, table, a),
			doc.prepare.insertBlocks(
				{ parent: table, index: clamp(index, doc.childrenIds(table).length) },
				[row]
			)
		]
	);
};

export const deleteTableRows = (doc: Doc, rows: readonly BlockId[]): Prepared => {
	const ids = [...new Set(rows.map(ref))];
	return !ids.length || ids.some((id) => !doc.isVisibleBlock(id) || !doc.isTableRow(id))
		? REFUSED
		: doc.prepare.deleteBlocks(ids);
};

export const insertTableColumn = (
	doc: Doc,
	table: BlockId,
	index: number,
	width?: number
): Prepared => {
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
			...colsParts(doc, table, a, [{ path: ['columns'], splice: [rawIdx(a, at), 0, col] }]),
			...a.grid.rows.map((r) =>
				doc.prepare.insertBlocks({ parent: r.id, index: slotOf(doc, r.cells, r.id, at) }, [
					cellSpec(a, col.id)
				])
			)
		]
	);
};

export const deleteTableColumn = (doc: Doc, table: BlockId, column: string | number): Prepared => {
	table = ref(table);
	const listed = doc.tableColumns(table) !== null;
	const a = adopted(doc, table);
	const at = a ? posIn(a, listed, column) : -1;
	if (!a || at < 0) return REFUSED;
	if (a.grid.columns.length === 1) return doc.prepare.deleteBlock(table, { keepChildren: false });
	const id = a.grid.columns[at]!;
	const items = listed ? doc.dataItemIds(table, ['columns']) : [];
	return planOf(
		doc,
		[table],
		[
			...colsParts(
				doc,
				table,
				a,
				listed
					? a.raw.flatMap((c, i) =>
							c === id && items[i] ? [{ path: ['columns', items[i]!] }] : []
						)
					: [{ path: ['columns'], splice: [at, 1] }]
			),
			doc.prepare.deleteBlocks(a.grid.rows.flatMap((r) => r.cells[at] ?? []))
		]
	);
};

export const moveTableColumn = (
	doc: Doc,
	table: BlockId,
	column: string | number,
	to: number
): Prepared => {
	table = ref(table);
	const listed = doc.tableColumns(table) !== null;
	const a = adopted(doc, table);
	const from = a ? posIn(a, listed, column) : -1;
	const dest = Math.trunc(to);
	if (!a || from < 0 || from >= a.columns.length || !(dest >= 0 && dest < a.columns.length))
		return REFUSED;
	if (from === dest) return planOf(doc, [table], colsParts(doc, table, a));
	const moved = a.columns.map((_, i) => i);
	moved.splice(from, 1);
	moved.splice(dest, 0, from);
	const firsts = moved.map((i) => rawIdx(a, i));
	const rest = a.raw.map((_, i) => i).filter((i) => !firsts.includes(i));
	return planOf(
		doc,
		[table],
		colsParts(doc, table, a, [{ path: ['columns'], order: [...firsts, ...rest] }])
	);
};

export const moveTableRows = (doc: Doc, rows: readonly BlockId[], to: number): Prepared => {
	const ids = rows.map(ref);
	const table = ids.length ? doc.parentOf(ids[0]!) : null;
	if (table === null || ids.some((id) => !doc.isTableRow(id) || doc.parentOf(id) !== table))
		return REFUSED;
	return doc.prepare.moveBlocks(ids, {
		parent: table,
		index: clamp(to, doc.childrenIds(table).length)
	});
};

export const fillTableCell = (doc: Doc, row: BlockId, column: string | number): Prepared => {
	row = ref(row);
	if (!doc.isTableRow(row)) return REFUSED;
	const table = doc.parentOf(row)!;
	const listed = doc.tableColumns(table) !== null;
	const a = adopted(doc, table);
	const at = a ? posIn(a, listed, column) : -1;
	const shown = a?.grid.rows.find((r) => r.id === row);
	if (!a || at < 0 || !shown || shown.cells[at] !== null) return REFUSED;
	const id = a.grid.columns[at]!;
	const spec = cellSpec(a, id);
	return planOf(
		doc,
		[spec.id],
		[
			...colsParts(
				doc,
				table,
				a,
				at < a.columns.length ? [] : [{ path: ['columns'], splice: [a.raw.length, 0, { id }] }]
			),
			doc.prepare.insertBlocks({ parent: row, index: slotOf(doc, shown.cells, row, at) }, [spec])
		]
	);
};
