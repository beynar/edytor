import { DEV } from 'esm-env';
import type { EngineApi, EngineDoc, EngineNode } from '../engine-api.js';
import { DOC_DATA_ROOT, TYPE } from '../schema.js';
import {
	blockNodeOf,
	displayParentOf,
	displaySlotOf,
	isLive,
	isLiveIn,
	positionInView,
	positionOf as modelPositionOf,
	type BlockId,
	type ContentItem,
	type Destination,
	type ModelView
} from '../placement/model.js';
import { DEAD, findAtom, ownedLength } from '../text/model.js';
import type { DisplayRoles, KindRole, RunView } from '../text/runs.js';
import { holdsPending } from '../structs.js';
import { itemIds, previewData, readData, type DataPatch } from '../data.js';
import { columnIds, listedColumns, unlistedOrder } from '../tables.js';
import { cloneJsonSafe, type JSONBlock } from '../../utils/json.js';
import { ref } from './plan.js';
import type { BlockRole, DataTarget, JsonObj, OrderPolicy } from './types.js';

/** What every part of a document facade is built over: one doc, its engine layers, its index and its roles. */
export type DocBase = {
	Y: EngineApi;
	doc: EngineDoc;
	/** The doc's index (`text/runs.ts`): the one owner of derived state. */
	runsView: RunView;
	/** The role table the display and every guard ask of a block's shown kind. */
	roles: DisplayRoles;
	/** A kind's structural role, as configured. */
	roleOf: (type: string) => BlockRole | undefined;
	/** The adopted `rendersContent` per kind. */
	rendersContentOf: (type: string) => boolean;
};

/** The reads of the facade over `c.doc`. */
export const docReads = (c: DocBase) => {
	const { doc, runsView, roles } = c;
	const view = (): ModelView => runsView.view();

	const dataNode = (id?: BlockId, inlineId?: string): EngineNode | undefined =>
		id === undefined
			? doc.get(DOC_DATA_ROOT)
			: inlineId === undefined
				? (blockNodeOf(doc, id) ?? undefined)
				: (findAtom(view().own, id, inlineId)?.node as EngineNode | undefined);

	const targetNode = (target: DataTarget): EngineNode | undefined => {
		const [id, atom] =
			typeof target === 'object' && target ? [target.block, target.atom] : [target ?? undefined];
		return dataNode(id && ref(id), atom && ref(atom));
	};

	const blockTypeOf = (id: BlockId): string | undefined => {
		const t = runsView.displayType(id) ?? blockNodeOf(doc, id)?.getAttr(TYPE);
		return typeof t === 'string' ? t : undefined;
	};

	const blockDataOf = (id: BlockId): Record<string, unknown> | undefined => {
		const node = blockNodeOf(doc, id);
		const d = node && readData(node);
		return d != null ? (cloneJsonSafe(d) as JsonObj) : undefined;
	};

	const docData = (): JsonObj => cloneJsonSafe(readData(doc.get(DOC_DATA_ROOT)) ?? {});

	const dataItemIds = (target: DataTarget, path: readonly string[]): string[] => {
		const node = targetNode(target);
		return node && Array.isArray(path) ? itemIds(node, path) : [];
	};

	const dataPreview = (target: DataTarget, pending: readonly DataPatch[]) =>
		previewData(targetNode(target), pending);

	const childrenIds = (parent: BlockId | null): BlockId[] =>
		(view().kids.get(parent) ?? []).map((k) => k.id);

	const blockJSON = (id: BlockId): JSONBlock => {
		const type = blockTypeOf(id);
		if (DEV && type === undefined && blockNodeOf(doc, id) !== null && !holdsPending(doc))
			throw new Error(`[edytor-doc] block ${id} has no type`);
		const content = runsView.contentJSON(id) as JSONBlock['content'] & unknown[];
		const children = childrenIds(id);
		return {
			type: type ?? '',
			id,
			data: (blockDataOf(id) ?? {}) as JSONBlock['data'],
			...(content.length && { content }),
			...(children.length && { children: children.map(blockJSON) })
		};
	};

	const positionOf = (id: BlockId): Destination | null => modelPositionOf(doc, id);

	const pathOf = (id: BlockId): number[] | null => {
		const v = view();
		const path: number[] = [];
		for (let cur: BlockId | null = id; cur !== null; ) {
			const pos = positionInView(v, cur);
			if (!pos) return null;
			path.unshift(pos.index);
			cur = pos.parent;
		}
		return path;
	};

	const ancestorsOf = (id: BlockId, v: ModelView = view()): BlockId[] => {
		const out: BlockId[] = [];
		const slots = (v as { slots?: ReadonlyMap<BlockId, { parent: BlockId | null }> }).slots;
		if (slots) {
			for (let p = slots.get(id)?.parent ?? null; p !== null; p = slots.get(p)?.parent ?? null)
				out.push(p);
			return out;
		}
		if (!isLiveIn(v, id)) return out;
		for (let p = displayParentOf(v.own, v.placements.get(id)!, v.placements, id); p !== null; ) {
			out.push(p as BlockId);
			p = displayParentOf(v.own, v.placements.get(p as BlockId)!, v.placements, p as BlockId);
		}
		return out;
	};

	const slotOf = (id: BlockId): { parent: BlockId | null; rank: string } | null => {
		const v = view();
		const pl = v.placements.get(id);
		if (!pl) return null;
		const slot = displaySlotOf(v.own, v.placements, pl, id);
		return slot.parent === DEAD ? pl : (slot as { parent: BlockId | null; rank: string });
	};

	const kindOf = (id: BlockId): KindRole | undefined => {
		const t = blockTypeOf(id);
		return t === undefined ? undefined : roles.of(t);
	};
	const isVoid = (id: BlockId): boolean => kindOf(id)?.childless === true;
	const isIsland = (id: BlockId): boolean => kindOf(id)?.island === true;
	const isLines = (id: BlockId): boolean => kindOf(id)?.line !== undefined;
	const islandOf = (id: BlockId, v: ModelView = view()): BlockId | null =>
		ancestorsOf(id, v).find(isIsland) ?? null;
	const insideIsland = (id: BlockId, v?: ModelView): boolean => islandOf(id, v) !== null;
	const isLine = (id: BlockId): boolean => {
		const p = positionOf(id)?.parent;
		return p != null && isLines(p);
	};
	const childOf =
		(kind: (parent: KindRole) => string | undefined) =>
		(id: BlockId): boolean => {
			const p = positionOf(id)?.parent;
			return p != null && blockTypeOf(id) === kind(kindOf(p)!);
		};
	const itemKindOf = (id: BlockId): string | undefined => kindOf(id)?.layout;
	const isLayout = (id: BlockId): boolean => itemKindOf(id) !== undefined;
	const isLayoutItem = childOf((k) => k?.layout);
	const holdsLayout = (id: BlockId): boolean => isLayout(id) || childrenIds(id).some(holdsLayout);
	const insideItem = (id: BlockId, v?: ModelView): boolean =>
		isLayoutItem(id) || ancestorsOf(id, v).some(isLayoutItem);

	const isTable = (id: BlockId): boolean => kindOf(id)?.table !== undefined;
	const isRowKind = (type: string | undefined): boolean =>
		type !== undefined && roles.declared().rows.has(type);
	const isCellKind = (type: string | undefined): boolean =>
		type !== undefined && roles.declared().cells.has(type);
	const isTableRow = childOf((k) => k?.table);
	const isTableCell = (id: BlockId): boolean => {
		const row = positionOf(id)?.parent;
		return row != null && isTableRow(row) && blockTypeOf(id) === kindOf(row)!.child;
	};
	const tableOf = (id: BlockId): BlockId | null =>
		isTable(id)
			? id
			: isTableRow(id)
				? positionOf(id)!.parent
				: isTableCell(id)
					? positionOf(positionOf(id)!.parent!)!.parent
					: null;

	const tableColumns = (table: BlockId): { id: string; width?: number }[] | null => {
		const data = blockDataOf(table);
		const ids = columnIds(data);
		return (
			ids &&
			listedColumns(data)!.map((id) => {
				const w = (data!.columns as { width?: unknown }[])[ids.indexOf(id)].width;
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
				const col = blockDataOf(cell)?.column;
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

	const order = (): readonly BlockId[] => view().order.ids;
	const compare = (a: BlockId, b: BlockId): number => {
		const { at } = view().order;
		return (at.get(a) ?? Infinity) - (at.get(b) ?? Infinity) || 0;
	};
	const step = (id: BlockId, dir: 1 | -1, policy?: OrderPolicy): BlockId | null => {
		const v = view();
		const { ids, at } = v.order;
		const i = at.get(id);
		if (i === undefined) return null;
		const open = policy?.sealed ? new Set(ancestorsOf(id, v)) : null;
		for (let j = i + dir; j >= 0 && j < ids.length; j += dir) {
			const island = open && islandOf(ids[j], v);
			if (!island || open!.has(island)) return ids[j];
		}
		return null;
	};
	const next = (id: BlockId, policy?: OrderPolicy) => step(id, 1, policy);
	const previous = (id: BlockId, policy?: OrderPolicy) => step(id, -1, policy);
	const displayLength = (id: BlockId): number => ownedLength(view().own.display(id) ?? []);
	const contentItems = (id: BlockId): ContentItem[] => runsView.contentItems(id);
	const hasBlock = (id: BlockId): boolean => blockNodeOf(doc, id) !== null;
	const live = (id: BlockId): boolean => isLive(doc, id);
	const contentTarget = (id: BlockId): boolean => live(id) && view().blocks.has(id);

	return {
		dataNode,
		blockJSON,
		view,
		blockTypeOf,
		blockDataOf,
		docData,
		dataItemIds,
		dataPreview,
		childrenIds,
		positionOf,
		pathOf,
		ancestorsOf,
		slotOf,
		kindOf,
		isVoid,
		isIsland,
		isLines,
		islandOf,
		insideIsland,
		isLine,
		itemKindOf,
		isLayout,
		isLayoutItem,
		holdsLayout,
		insideItem,
		isTable,
		isRowKind,
		isCellKind,
		isTableRow,
		isTableCell,
		tableOf,
		tableColumns,
		tableGrid,
		order,
		compare,
		next,
		previous,
		displayLength,
		contentItems,
		hasBlock,
		live,
		contentTarget
	};
};

export type DocReads = ReturnType<typeof docReads>;
