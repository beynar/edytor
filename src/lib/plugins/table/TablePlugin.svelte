<script module lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	import { tableForms } from '$lib/export/forms.js';
	import { installLocalTable } from '$lib/crdt/doc/tableOps.js';
	import './table.css';
	import type { BlockSnippetPayload, BlockView, KindMenuAction, Plugin } from '$lib/plugins.js';
	import type { Block } from '$lib/block/block.svelte.js';
	import type { Edytor } from '$lib/edytor.svelte.js';

	import { listedColumns, tableBlock } from '$lib/crdt/tables.js';
	import { onPress } from '$lib/events/onFocus.js';
	import { all } from '$lib/utils/listen.js';
	import { getOr } from '$lib/utils.js';
	import type { HotKey } from '$lib/session/keymap.js';
	import { tableEnglish, keywordsOf, labelsOf, type TableLabels } from '$lib/labels.js';
	import { hoverChrome } from '../bands.svelte.js';
	import TableChromeLayer from './TableChrome.svelte';
	import { createTableChrome, type TableChrome } from './chrome.svelte.js';
	import {
		caretCell,
		deleteColumn,
		deleteRows,
		distributeColumns,
		fillCell,
		gridOf,
		insertColumn,
		insertRow,
		isFullWidth,
		kebab,
		positionOf,
		tableOf,
		tabFrom,
		verticalFrom,
		widthOf,
		type TableGrid,
		type TablePluginOptions
	} from './table.js';

	export type { TablePluginOptions };

	/** Each view's chrome (the first table plugin listed in it claims the view). */
	const chromes = new WeakMap<Edytor, TableChrome>();
	const tableVers = new WeakMap<Edytor, SvelteMap<string, number>>();

	const cellOf = (edytor: Edytor, id: string) => edytor.cells?.get(id);
	let lastGrid: { e: Edytor; t: string; v: number; g: TableGrid | null } | null = null;
	const gridFor = (edytor: Edytor, table: string): TableGrid | null => {
		void tableVers.get(edytor)?.get(table);
		const v = edytor.facade.version;
		if (lastGrid && lastGrid.e === edytor && lastGrid.t === table && lastGrid.v === v)
			return lastGrid.g;
		return (lastGrid = { e: edytor, t: table, v, g: edytor.facade.tableGrid(table) }).g;
	};
	const columnsOfTable = (edytor: Edytor, table: string): string[] =>
		gridFor(edytor, table)?.columns ?? [];

	/**
	 * A cell's column position in its table (reactive through the cells), `-1`
	 * when none. A cell naming a listed column reads only the table's list:
	 * a keystroke in another cell re-renders nothing here
	 * (`table.render.scale`). Only a column the table no longer lists (an
	 * undo's) scans the rows, as `columnsOfTable` orders those after the
	 * listed ones.
	 */
	const columnIndex = (edytor: Edytor, table: string, row: string, id: string): number => {
		const ids = listedColumns(cellOf(edytor, table)?.data);
		if (ids === null) return cellOf(edytor, row)?.childIds.indexOf(id) ?? -1;
		const column = cellOf(edytor, id)?.data?.column;
		if (typeof column !== 'string') return -1;
		const index = ids.indexOf(column);
		return index !== -1 ? index : columnsOfTable(edytor, table).indexOf(column);
	};

	/**
	 * Notion's simple table (`table.*` in the delete contract): a `table` of
	 * `tableRow`s of `tableCell`s, each cell a text island whose lines are line
	 * breaks (Enter is a line break in a cell). The columns are the table's
	 * `data.columns` (ids and widths), each cell names its column, and the
	 * header flags are `data.headerRow` and `data.headerColumn`. The table is a
	 * CSS grid (`table.css`): a row shows its cells in its table's column
	 * order, a padded cell (a peer's row inserted while a column was) as an
	 * empty placeholder whose first press creates it. Tab and Shift+Tab walk
	 * the cells (Tab in the last one adds a row), ArrowUp and ArrowDown go to
	 * the cell above and below. On hover, a `+` under and beside the table adds
	 * a row or a column, the grips of a row and a column open their menus
	 * (insert, move, delete), and a band on each column's edge resizes it. The
	 * block menu of a table has its Header row and Header column switches.
	 * Not a default plugin; its roles are in `defaultSemantics`.
	 */
	export const createTablePlugin = (options: TablePluginOptions = {}): Plugin => {
		const columnWidth = options.columnWidth ?? 120;
		const minColumnWidth = options.minColumnWidth ?? 48;
		const fullWidth = options.fullWidth ?? true;
		const fresh = tableBlock({ rows: options.rows ?? 3, columns: options.columns ?? 3 });
		const plugin: Plugin = (edytor) => {
			installLocalTable(edytor.document);
			const labels = labelsOf(edytor, 'table', tableEnglish);
			const chrome = getOr(chromes, edytor, () =>
				createTableChrome(edytor, columnWidth, minColumnWidth, fullWidth)
			);
			const ver = getOr(tableVers, edytor, () => new SvelteMap<string, number>());
			/** A cell's element: its role, its column, and whether a header row or column holds it. */
			const cellElement = (_: unknown, id?: string) => {
				// The ids of its row and its table, from the handle (stable while it shows).
				const row = id ? edytor.idToBlock.get(id)?.parent : undefined;
				const table = row?.parent?.id;
				if (!id || !row?.id || !table)
					return { tag: 'div', attributes: { 'data-edytor-table-cell': '' } };
				const cell = cellOf(edytor, table);
				const column = columnIndex(edytor, table, row.id, id);
				const headerRow = cell?.data?.headerRow === true && cell.childIds.indexOf(row.id) === 0;
				const headerColumn = cell?.data?.headerColumn === true && column === 0;
				return {
					tag: 'div',
					attributes: {
						'data-edytor-table-cell': '',
						'data-edytor-column': String(column),
						'data-edytor-table-header': headerRow || headerColumn ? 'true' : undefined,
						role: headerRow ? 'columnheader' : headerColumn ? 'rowheader' : 'cell'
					}
				};
			};
			/**
			 * The block menu's row and column actions on `table`: at the row and
			 * column of the cell the caret was last in (`chrome.cell`), else the
			 * last row and column (an insert puts the caret in the new cells);
			 * then its Header row and Header column switches.
			 */
			const menuOf = (table: Block): KindMenuAction[] => {
				const action = (key: keyof TableLabels, icon: string, run: () => unknown) => ({
					id: `table.${kebab(key)}`,
					label: labels[key] as string,
					icon,
					run
				});
				const switches = (['headerRow', 'headerColumn', 'fullWidth'] as const).map((flag) => {
					const on = (data: Record<string, unknown>) =>
						flag === 'fullWidth' ? isFullWidth(data, fullWidth) : data[flag] === true;
					return {
						...action(flag, `table.${kebab(flag)}`, () =>
							table.edytor.patchData(table.id, [{ path: [flag], value: !on(table.data) }])
						),
						checked: on(table.data)
					};
				});
				const grid = gridOf(table);
				if (!grid || grid.rows.length === 0) return switches;
				const cell = chrome.cell ? edytor.idToBlock.get(chrome.cell) : undefined;
				const at = cell && tableOf(cell)?.id === table.id ? positionOf(cell) : null;
				const row = at?.row ?? grid.rows.length - 1;
				const column = at?.column ?? grid.columns.length - 1;
				const rowBlock = edytor.idToBlock.get(grid.rows[row]!.id);
				const actions: [keyof TableLabels, string, () => unknown][] = [
					['insertRowAbove', 'action.up', () => insertRow(table, row, true)],
					['insertRowBelow', 'action.down', () => insertRow(table, row + 1, true)],
					['insertColumnLeft', 'table.left', () => insertColumn(table, column, undefined, row)],
					[
						'insertColumnRight',
						'table.right',
						() => insertColumn(table, column + 1, undefined, row)
					],
					['deleteRow', 'action.delete', () => rowBlock && deleteRows(table, [rowBlock])],
					['deleteColumn', 'action.delete', () => deleteColumn(table, column)],
					[
						'distributeColumns',
						'table.distribute-columns',
						() => distributeColumns(table, columnWidth, minColumnWidth)
					]
				];
				return [...actions.map((a) => action(...a)), ...switches];
			};
			/** The kinds' export and import forms. */
			const forms = tableForms();
			/** Tab/Shift+Tab and ArrowUp/ArrowDown walk the table cells. */
			const cellKey =
				(fn: (cell: Block, prevent: (cb?: () => unknown) => void) => void): HotKey =>
				({ prevent }) => {
					const cell = caretCell(edytor);
					if (cell) fn(cell, prevent);
				};
			const tab = (step: 1 | -1) =>
				cellKey(
					(c, prevent) => !edytor.selection.selectedBlocks.size && prevent(() => tabFrom(c, step))
				);
			const vertical = (step: 1 | -1) =>
				cellKey((c, prevent) => verticalFrom(c, step) && prevent());
			return {
				onDocChange: (c) => {
					if (
						chromes.get(edytor) !== chrome ||
						!(c.meta.size || c.order.size || c.added.size || c.removed.size)
					)
						return;
					const { facade } = edytor;
					const bump = (id: string | null) => id && ver.set(id, (ver.get(id) ?? 0) + 1);
					for (const id of c.removed) ver.delete(id);
					for (const id of new Set([...c.meta.keys(), ...c.order.keys(), ...c.added.keys()])) {
						if (!id) continue;
						bump(facade.isTable(id) ? id : facade.tableOf(id));
						if (c.meta.has(id) && facade.isTableCell(id)) bump(facade.parentOf(id));
					}
				},
				onSelectionChange: () => {
					if (chromes.get(edytor) === chrome) chrome.track();
				},
				blocks: {
					table: {
						...forms.table,
						element: (data) => {
							const on = (b: boolean) => (b ? 'true' : undefined);
							return {
								tag: 'div',
								attributes: {
									'data-edytor-table': '',
									'data-edytor-table-header-row': on(data.headerRow === true),
									'data-edytor-table-header-column': on(data.headerColumn === true),
									'data-edytor-table-full-width': on(isFullWidth(data, fullWidth)),
									role: 'table',
									'aria-label': labels.table
								}
							};
						},
						snippet: table,
						empty: { content: [], children: fresh.children },
						presets: [
							{
								label: labels.table,
								data: fresh.data,
								keywords: keywordsOf(edytor, 'block.table', [
									'table',
									'grid',
									'simple table',
									'rows',
									'columns'
								]),
								group: 'Advanced blocks'
							}
						],
						menu: menuOf
					},
					tableRow: {
						...forms.tableRow,
						element: { tag: 'div', attributes: { 'data-edytor-table-row': '', role: 'row' } },
						snippet: row
					},
					tableCell: {
						...forms.tableCell,
						element: cellElement,
						snippet: cell
					}
				},
				hotkeys: {
					tab: tab(1),
					'shift+tab': tab(-1),
					arrowup: vertical(-1),
					arrowdown: vertical(1)
				},
				onEdytorAttached: ({ node }) => {
					if (chromes.get(edytor) !== chrome) return;
					const layer = edytor.overlay.layer;
					return all(
						hoverChrome(
							edytor,
							node,
							chrome.hover,
							chrome.leave,
							// Another drag (a block's) hides the chrome; a grip's own drag keeps it (`table.drag`).
							(event) =>
								(chrome.dragging =
									event.type === 'dragstart' &&
									!(event.target instanceof Node && layer?.contains(event.target)))
						),
						// A press outside an open grip menu closes it.
						onPress(
							edytor,
							node.ownerDocument,
							(event) => {
								const target = event.target as Node | null;
								if (!chrome.menu || (target && layer?.contains(target))) return;
								chrome.menu = null;
								edytor.overlay.invalidate();
							},
							true
						),
						edytor.overlay.mount(
							TableChromeLayer,
							{ chrome, grip: options.grip, menu: options.menu, add: options.add },
							'edytor-table-chrome',
							6,
							chrome.measure
						)
					);
				}
			};
		};
		return plugin;
	};

	/**
	 * `table`'s grid template and minimum width: proportional `minmax(min, w fr)`
	 * tracks when full-width, fixed `px` tracks otherwise (the resize preview while
	 * a band drags it). In a suggestion's preview, the widths its data lists.
	 */
	const gridStyleOf = (view: BlockView) => {
		const edytor = view.handle?.edytor;
		const chrome = edytor && chromes.get(edytor);
		const listed = Array.isArray(view.data.columns) ? view.data.columns : null;
		const fallback = chrome?.columnWidth ?? 120;
		const min = chrome?.minColumnWidth ?? 48;
		const full = isFullWidth(view.data, chrome?.fullWidth ?? true);
		// A suggestion's preview has no handle (no document grid): its listed columns, in order.
		const columns = edytor
			? columnsOfTable(edytor, view.id)
			: (listed ?? []).map((c, i) => String((c as { id?: unknown } | null)?.id ?? i));
		const track = (w: number) =>
			full ? `minmax(${min}px, ${w}fr)` : `${Math.max(min, Math.round(w))}px`;
		const n = Math.max(1, columns.length);
		const tpl = listed
			? columns.map((id, i) => {
					const column = listed.find((c) => (c as { id?: unknown } | null)?.id === id);
					return track(chrome ? chrome.width(view.id, i, column) : widthOf(column, fallback));
				})
			: Array.from({ length: n }, () => track(fallback));
		return `grid-template-columns:${tpl.join(' ')}${full ? `;min-width:${n * min}px` : ''}`;
	};

	/** The columns a row shows no cell of (`table.pad`), by position (O(1) on cell text edits). */
	const padsOf = (view: BlockView): number[] => {
		const edytor = view.handle?.edytor;
		const table = view.handle?.parent?.id;
		if (!edytor || !table) return [];
		void tableVers.get(edytor)?.get(view.id);
		const row = gridFor(edytor, table)?.rows.find((r) => r.id === view.id);
		return row ? row.cells.flatMap((c, i) => (c === null ? [i] : [])) : [];
	};

	/** A padded cell's press: its cell is created, the caret in it (`table.pad`). */
	const fillPad = (view: BlockView, column: number, event: MouseEvent) => {
		const edytor = view.handle?.edytor;
		const table = view.handle?.parent;
		if (!edytor || !table?.id || edytor.readonly || event.button !== 0) return;
		event.preventDefault();
		fillCell(table, view.id, column);
	};

	/** The table's HTML (`<table>`): its header row's and header column's cells are `th`. */
</script>

<!--
	The table: a horizontal scroller around its grid (`table.css`), the rows
	its one children container.
-->
{#snippet table({ block, children }: BlockSnippetPayload)}
	<div data-edytor-table-scroll>
		<div data-edytor-children data-edytor-table-grid style={gridStyleOf(block)}>
			{@render children?.()}
		</div>
	</div>
{/snippet}

<!-- A row: its cells, then a placeholder in each column it shows none of (`table.pad`). -->
{#snippet row({ block, children }: BlockSnippetPayload)}
	{@const labels = labelsOf(block.handle?.edytor, 'table', tableEnglish)}
	<div data-edytor-children data-edytor-table-cells>
		{@render children?.()}<!--
		-->{#each padsOf(block) as column (column)}
			<!-- A pointer's way to a padded cell: the keyboard fills none (Tab skips it). -->
			<!-- svelte-ignore a11y_interactive_supports_focus -->
			<div
				data-edytor-table-pad
				data-edytor-column={column}
				contenteditable="false"
				role="cell"
				aria-label={labels.emptyCell}
				style={`grid-column:${column + 1};grid-row:1`}
				onmousedown={(event) => fillPad(block, column, event)}
			></div>
		{/each}
	</div>
{/snippet}

<!-- A cell: its text (its lines are line breaks), and any block a race left in it. -->
{#snippet cell({
	content,
	children
}: BlockSnippetPayload)}{@render content()}<!--
-->{#if children}<div data-edytor-children>
			{@render children()}
		</div>{/if}{/snippet}
