import { newSet } from '../../utils/collections.js';
import type { BlockId, BlockSpec } from '../placement/model.js';
import type { FlowLine } from '../flow.js';
import type { DocPosition, RangeView } from '../rangeDelete.js';
import { columnIds, listedColumns, unlistedOrder } from '../tables.js';
import { jsonEquals } from '../../utils/json.js';
import type { JsonObj, PlanStep, Prepared } from './types.js';
import type { OpsHost, RolePreds, TableOpsHelpers, TableOps } from './ops.js';

export const tableOps = (c: OpsHost & RolePreds, h: TableOpsHelpers): TableOps => {
	const {
		roles,
		orderInfo,
		ancestorsOf,
		isRowKind,
		isCellKind,
		isTableCell,
		tableOf,
		displayLength
	} = c;
	const { parentOf, plan, cutText, remove, dissolving } = h;

	const tableKind = (kind: string): 'table' | 'row' | 'cell' | undefined =>
		roles.of(kind).table !== undefined
			? 'table'
			: isRowKind(kind)
				? 'row'
				: isCellKind(kind)
					? 'cell'
					: undefined;

	const unbare = (l: FlowLine, holder: 'table' | 'row' | null): FlowLine[] => {
		const kind = l.type ? tableKind(l.type) : undefined;
		const kids = (nextHolder: 'table' | 'row' | null) =>
			(l.children ?? []).flatMap((kid) => unbare(kid, nextHolder));
		if (kind === 'cell' && holder !== 'row')
			return [{ id: l.id, content: l.content }, ...kids(null)];
		if (kind === 'row' && holder !== 'table') return kids(null);
		return l.children
			? [{ ...l, children: kids(kind === 'cell' ? null : (kind ?? null)) as BlockSpec[] }]
			: [l];
	};

	const inTables = (s: DocPosition, e: DocPosition, view: RangeView): Prepared => {
		const { ids, at } = orderInfo();
		const [S, E] = [s.block, e.block];
		const kept = newSet(ancestorsOf(E));
		const [tableS, tableE] = [tableOf(S), tableOf(E)];
		const writes: PlanStep[] = [...cutText(S, s.offset, displayLength(S) - s.offset)];
		const doomed = newSet<BlockId>();
		for (const id of ids.slice(at.get(S)! + 1, at.get(E)!)) {
			if (view.hidden?.(id)) continue;
			const table = tableOf(id);
			if (kept.has(id) || (table !== null && (table === tableS || table === tableE)))
				writes.push(...cutText(id, 0, isTableCell(id) || kept.has(id) ? displayLength(id) : 0));
			else doomed.add(id);
		}
		writes.push(...cutText(E, 0, e.offset));
		const roots = [...doomed].filter((id) => !doomed.has(parentOf(id)!));
		for (const id of roots) writes.push(remove(id));
		writes.push(...dissolving(newSet(roots), [], writes));
		return plan([S], writes, s);
	};

	return { inTables, unbare };
};

type LocalBlock = { t: string; d: JsonObj; p: BlockId | null; c: BlockId[] };

const rowCellMap = (
	cells: readonly BlockId[],
	getBlock: (id: BlockId) => LocalBlock | undefined
) => {
	const by = new Map<string, BlockId>();
	for (const cid of cells) {
		const col = getBlock(cid)?.d.column;
		if (typeof col === 'string' && !by.has(col)) by.set(col, cid);
	}
	return by;
};

export const localTableExt = {
	ops: tableOps,
	rowChildren(
		tableData: JsonObj | undefined,
		cells: BlockId[],
		getBlock: (id: BlockId) => LocalBlock | undefined
	): BlockId[] {
		const listed = tableData ? listedColumns(tableData) : null;
		if (!listed) return cells;
		const by = rowCellMap(cells, getBlock);
		const unlabelled = cells.filter((c) => typeof getBlock(c)?.d?.column !== 'string');
		return [...listed.flatMap((c) => (by.has(c) ? [by.get(c)!] : [])), ...unlabelled];
	},
	columnsChanged: (prev: JsonObj, next: JsonObj) =>
		!jsonEquals(listedColumns(prev), listedColumns(next)),
	tableColumns(d: JsonObj | undefined) {
		const ids = columnIds(d);
		return (
			ids &&
			listedColumns(d)!.map((id) => {
				const w = (d!.columns as { width?: unknown }[])[ids.indexOf(id)]!.width;
				return typeof w === 'number' && Number.isFinite(w) ? { id, width: w } : { id };
			})
		);
	},
	tableGrid(
		table: BlockId,
		getBlock: (id: BlockId) => LocalBlock | undefined,
		childrenIds: (id: BlockId) => BlockId[],
		isTableRow: (id: BlockId) => boolean
	) {
		const listed = localTableExt.tableColumns(getBlock(table)?.d);
		const rows = childrenIds(table).filter(isTableRow);
		if (!listed) {
			const cells = rows.map(childrenIds);
			const columns = Array.from(
				{ length: Math.max(0, ...cells.map((c) => c.length)) },
				(_, i) => `${i}`
			);
			return {
				columns,
				rows: rows.map((id, i) => ({ id, cells: columns.map((_, j) => cells[i]![j] ?? null) }))
			};
		}
		const ids = newSet(listed.map((c) => c.id));
		const shown = rows.map((id) => ({ id, by: rowCellMap(childrenIds(id), getBlock) }));
		const columns = [
			...ids,
			...unlistedOrder(shown.flatMap(({ by }) => [...by.keys()].filter((c) => !ids.has(c))))
		];
		return {
			columns,
			rows: shown.map(({ id, by }) => ({ id, cells: columns.map((c) => by.get(c) ?? null) }))
		};
	}
};
export type LocalTableExt = typeof localTableExt;

/** Attach table ops & display rules to a local document (no-op on CRDT documents). */
export const installLocalTable = (document: unknown) => {
	(document as { _installTable?: (ext: LocalTableExt) => void })?._installTable?.(localTableExt);
};
