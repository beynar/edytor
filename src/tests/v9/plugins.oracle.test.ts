/**
 * This oracle owns Edytor v9's stateful structural and editing plugin
 * invariants across `tablePlugin`, `columnsPlugin`, `codePlugin`, and
 * `markdownShortcutsPlugin`, verified on both `createLocalBackend` and
 * `createCrdtBackend`. It owns `src/lib/plugins/table.ts#insertTable`,
 * `src/lib/plugins/table.ts#addTableRow`, `src/lib/plugins/table.ts#addTableColumn`,
 * `src/lib/plugins/table.ts#deleteTableRow`, `src/lib/plugins/table.ts#deleteTableColumn`,
 * `src/lib/plugins/table.ts#moveTableRow`, `src/lib/plugins/table.ts#moveTableColumn`,
 * `src/lib/plugins/table.ts#setTableColumnWidths`, `src/lib/plugins/table.ts#normalizeTable`,
 * `src/lib/plugins/columns.ts#insertColumns`, `src/lib/plugins/columns.ts#addLayoutColumn`,
 * `src/lib/plugins/columns.ts#setColumnWidths`, `src/lib/plugins/columns.ts#dissolveColumns`,
 * `src/lib/plugins/columns.ts#normalizeColumnsInTx`, `src/lib/plugins/code.ts#codePlugin`,
 * `src/lib/plugins/code.ts#setCodeLanguage`, and
 * `src/lib/plugins/markdownShortcuts.ts#markdownShortcutsPlugin`.
 *
 * ```ts
 * // Table: insertTable / addRow / addCol / deleteRow / deleteCol / move / widths / undo / redo
 * // → every live table is rectangular, widths match column count (each >= 60),
 * //   deleting last row or col removes the table, and local === crdt
 *
 * // Columns: insertColumns / addLayoutColumn / setColumnWidths / dissolve / normalize / undo
 * // → data.count === children.length, widths positive finite, empty/single-column layouts dissolve
 *
 * // Code: auto-pair, Backspace empty pair, Enter indent, double-space guard, Smart Home
 * // Markdown shortcuts: block & inline triggers convert and undo cleanly on local and crdt
 * ```
 *
 * The easy mistake in stateful rich-text plugins is keeping grid or layout
 * invariants only on the happy path: moving a column after setting explicit
 * widths, deleting the last remaining column, emptying one column of a
 * 2-column layout, or undoing a Markdown shortcut can leave stale widths,
 * empty shells, or local-vs-CRDT divergence.
 *
 * Four moving parts govern these contracts: the **table grid** (rows, cells,
 * and `data.columns` widths), the **columns layout** (`columns` count,
 * `column` widths, and dissolution), the **code keymap/beforeCommit hook**
 * (auto-pairing, indentation, double-space guard, Smart Home), and the
 * **markdown shortcut interceptor** (space/enter/inline triggers + undo).
 *
 * Laws:
 * - For every sequence of table operations (`insertTable`, `addTableRow`,
 *   `addTableColumn`, `deleteTableRow`, `deleteTableColumn`, `moveTableRow`,
 *   `moveTableColumn`, `setTableColumnWidths`, cell typing, `normalizeTable`,
 *   `undo`, `redo`), every live table stays rectangular, every explicit
 *   `data.columns` entry is `>= 60` and matches the column count, deleting the
 *   last row or column removes the table, and local matches CRDT.
 * - For every sequence of columns operations (`insertColumns`,
 *   `addLayoutColumn`, `setColumnWidths`, column emptying +
 *   `normalizeColumnsInTx`, `dissolveColumns`, `undo`, `redo`), `data.count`
 *   matches child count, invalid widths are rejected without mutation,
 *   dissolution preserves inner text, normalization leaves no empty or
 *   single-column layout, and local matches CRDT.
 * - For every code block interaction (auto-pairing, closing-char skip,
 *   empty-pair Backspace, Enter inside brackets, double-space period guard,
 *   Smart Home toggle, `setCodeLanguage`), local and CRDT match the
 *   independent code-editing model.
 * - For every Markdown block or inline trigger followed by `undo()`, the
 *   converted block type/data/marks match the rule table on both local and
 *   CRDT, and `undo()` restores the pre-conversion block type and text.
 *
 * Limits: Driven headlessly through `createEditor` + plugin commands and
 * keymap handlers without DOM layout measurement (pointer resize dragging is
 * covered by Playwright browser tests).
 */
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles';
import { insertText, splitBlock } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import { caret } from '../../lib/core/selection.js';
import type { BlockId, Editor, JsonDoc } from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { codePlugin, setCodeLanguage } from '../../lib/plugins/code.js';
import {
	addLayoutColumn,
	columnsPlugin,
	dissolveColumns,
	insertColumns,
	normalizeColumnsInTx,
	setColumnWidths
} from '../../lib/plugins/columns.js';
import { markdownShortcutsPlugin } from '../../lib/plugins/markdownShortcuts.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import {
	addTableColumn,
	addTableRow,
	deleteTableColumn,
	deleteTableRow,
	insertTable,
	moveTableColumn,
	moveTableRow,
	normalizeTable,
	setTableColumnWidths,
	tablePlugin
} from '../../lib/plugins/table.js';

// ── Shared pure helpers ─────────────────────────────────────────────────────

const stripIds = (v: unknown): unknown => {
	if (Array.isArray(v)) return v.map(stripIds);
	if (v && typeof v === 'object') {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v as Record<string, unknown>).sort()) {
			if (k === 'id' || k === 'column') continue;
			const val = (v as Record<string, unknown>)[k];
			if (val !== undefined) out[k] = stripIds(val);
		}
		return out;
	}
	return v;
};

const runKey = (ed: Editor, chord: string): boolean => {
	for (const fn of ed.keymap.get(chord) ?? [])
		if (fn(ed, undefined as unknown as KeyboardEvent)) return true;
	return false;
};

const checkTableGrid = (ed: Editor): string | null => {
	for (const id of ed.doc.order()) {
		const b = ed.doc.block(id);
		if (b?.type !== 'table') continue;
		const rows = ed.doc.children(id);
		if (rows.length === 0) return 'live table has 0 rows';
		const firstCols = ed.doc.children(rows[0]!).length;
		if (firstCols === 0) return 'live table row has 0 cells';
		for (const r of rows) {
			if (ed.doc.block(r)?.type !== 'tableRow') return 'table child is not tableRow';
			const cells = ed.doc.children(r);
			if (cells.length !== firstCols) {
				return `ragged table: row has ${cells.length} cells, expected ${firstCols}`;
			}
			for (const c of cells) {
				if (ed.doc.block(c)?.type !== 'tableCell') return 'row child is not tableCell';
			}
		}
		const cols = b.data?.columns;
		if (Array.isArray(cols)) {
			if (cols.length !== firstCols) {
				return `table data.columns length (${cols.length}) !== col count (${firstCols})`;
			}
			if (
				cols.some((c) => {
					if (typeof c === 'number') return !Number.isFinite(c) || c < 60;
					if (!c || typeof c !== 'object') return true;
					const { id, width } = c as { id?: unknown; width?: unknown };
					return (
						typeof id !== 'string' ||
						!id ||
						(width !== undefined &&
							(typeof width !== 'number' || !Number.isFinite(width) || width < 60))
					);
				})
			) {
				return `invalid table column width in ${JSON.stringify(cols)}`;
			}
		}
	}
	return null;
};

const findFirstOfType = (ed: Editor, type: string): BlockId | null =>
	ed.doc.order().find((id) => ed.doc.block(id)?.type === type) ?? null;

// ── Law 1: Table grid invariants & local/CRDT parity ────────────────────────

type TableAction =
	| { kind: 'add-row'; index: number }
	| { kind: 'add-col'; index: number }
	| { kind: 'del-row'; index: number }
	| { kind: 'del-col'; index: number }
	| { kind: 'move-row'; from: number; to: number }
	| { kind: 'move-col'; from: number; to: number }
	| { kind: 'set-widths'; base: number }
	| { kind: 'type-cell'; rowIdx: number; colIdx: number; text: string }
	| { kind: 'ragged-and-normalize' }
	| { kind: 'undo' }
	| { kind: 'redo' };

type TableHistory = {
	initRows: number;
	initCols: number;
	actions: readonly TableAction[];
};

const tableActionArb: fc.Arbitrary<TableAction> = fc.oneof(
	fc.record({ kind: fc.constant('add-row' as const), index: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('add-col' as const), index: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('del-row' as const), index: fc.integer({ min: 0, max: 4 }) }),
	fc.record({ kind: fc.constant('del-col' as const), index: fc.integer({ min: 0, max: 4 }) }),
	fc.record({
		kind: fc.constant('move-row' as const),
		from: fc.integer({ min: 0, max: 3 }),
		to: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({
		kind: fc.constant('move-col' as const),
		from: fc.integer({ min: 0, max: 3 }),
		to: fc.integer({ min: 0, max: 4 })
	}),
	fc.record({ kind: fc.constant('set-widths' as const), base: fc.integer({ min: 20, max: 220 }) }),
	fc.record({
		kind: fc.constant('type-cell' as const),
		rowIdx: fc.integer({ min: 0, max: 3 }),
		colIdx: fc.integer({ min: 0, max: 3 }),
		text: fc.stringMatching(/^[a-z0-9]{1,4}$/)
	}),
	fc.record({ kind: fc.constant('ragged-and-normalize' as const) }),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const tableHistoryArb: fc.Arbitrary<TableHistory> = fc.record({
	initRows: fc.integer({ min: 1, max: 3 }),
	initCols: fc.integer({ min: 1, max: 3 }),
	actions: fc.array(tableActionArb, { minLength: 1, maxLength: 10 })
});

oracleProperty({
	id: 'table-grid-invariants',
	owns: [
		'src/lib/plugins/table.ts#insertTable',
		'src/lib/plugins/table.ts#addTableRow',
		'src/lib/plugins/table.ts#addTableColumn',
		'src/lib/plugins/table.ts#deleteTableRow',
		'src/lib/plugins/table.ts#deleteTableColumn',
		'src/lib/plugins/table.ts#moveTableRow',
		'src/lib/plugins/table.ts#moveTableColumn',
		'src/lib/plugins/table.ts#setTableColumnWidths',
		'src/lib/plugins/table.ts#normalizeTable'
	],
	law: {
		statement:
			'For every sequence of table grid operations (insertTable, addTableRow, addTableColumn, deleteTableRow, deleteTableColumn, moveTableRow, moveTableColumn, setTableColumnWidths, cell typing, normalizeTable, undo, redo), every live table remains rectangular with aligned widths >= 60, deleting the last row or column removes the table cleanly, and createLocalBackend matches createCrdtBackend at every step.',
		authority: 'src/lib/plugins/table.ts JSDoc and exports.',
		limits:
			'Seals each step with stopCapturing() so undo tests single operations deterministically.'
	},
	histories: {
		arbitrary: tableHistoryArb,
		runs: 60,
		fixedSeeds: [1101],
		bases: 3,
		states: [
			'widths-and-move-col',
			'delete-last-row-removes-table',
			'delete-last-col-removes-table',
			'noop-array-patch-undo'
		],
		constructed: [
			{
				name: 'widths-move-and-delete-col',
				enters: ['widths-and-move-col'],
				build: (): TableHistory => ({
					initRows: 2,
					initCols: 3,
					actions: [
						{ kind: 'type-cell', rowIdx: 0, colIdx: 0, text: 'a1' },
						{ kind: 'set-widths', base: 80 },
						{ kind: 'move-col', from: 0, to: 3 },
						{ kind: 'add-col', index: 1 },
						{ kind: 'del-col', index: 0 },
						{ kind: 'undo' },
						{ kind: 'redo' }
					]
				})
			},
			{
				name: 'delete-last-row',
				enters: ['delete-last-row-removes-table'],
				build: (): TableHistory => ({
					initRows: 1,
					initCols: 2,
					actions: [{ kind: 'del-row', index: 0 }, { kind: 'undo' }]
				})
			},
			{
				name: 'delete-last-col',
				enters: ['delete-last-col-removes-table'],
				build: (): TableHistory => ({
					initRows: 2,
					initCols: 1,
					actions: [{ kind: 'del-col', index: 0 }, { kind: 'undo' }]
				})
			},
			{
				name: 'repeated-equal-widths-undo',
				enters: ['noop-array-patch-undo'],
				build: (): TableHistory => ({
					initRows: 1,
					initCols: 1,
					actions: [
						{ kind: 'set-widths', base: 20 },
						{ kind: 'set-widths', base: 20 },
						{ kind: 'undo' }
					]
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		const kinds = plan.actions.map((a) => a.kind);
		if (kinds.includes('set-widths') && kinds.includes('move-col')) tags.add('widths-and-move-col');
		if (plan.initRows === 1 && kinds.includes('del-row')) tags.add('delete-last-row-removes-table');
		if (plan.initCols === 1 && kinds.includes('del-col')) tags.add('delete-last-col-removes-table');
		for (let i = 1; i < plan.actions.length; i++) {
			const prev = plan.actions[i - 1]!;
			const cur = plan.actions[i]!;
			if (prev.kind === 'set-widths' && cur.kind === 'set-widths' && prev.base === cur.base) {
				tags.add('noop-array-patch-undo');
				break;
			}
		}
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'doc' }] }]
		};
		const mk = (crdt: boolean) => {
			const ed = createEditor({
				backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
				plugins: [richTextPlugin(), tablePlugin()]
			});
			ed.setSelection(caret('p0', 3));
			ed.backend.stopCapturing();
			insertTable(ed, plan.initRows, plan.initCols);
			ed.backend.stopCapturing();
			return ed;
		};
		const edL = mk(false);
		const edC = mk(true);

		const runStep = (ed: Editor, act: TableAction) => {
			const tid = findFirstOfType(ed, 'table');
			if (act.kind === 'undo') return void ed.undo();
			if (act.kind === 'redo') return void ed.redo();
			if (!tid) return;
			ed.backend.stopCapturing();
			const rows = ed.doc.children(tid);
			const colsCount = rows.length ? ed.doc.children(rows[0]!).length : 0;
			switch (act.kind) {
				case 'add-row':
					addTableRow(ed, tid, act.index);
					break;
				case 'add-col':
					addTableColumn(ed, tid, act.index);
					break;
				case 'del-row':
					if (rows.length) deleteTableRow(ed, rows[act.index % rows.length]!);
					break;
				case 'del-col':
					if (colsCount) deleteTableColumn(ed, tid, act.index % colsCount);
					break;
				case 'move-row':
					if (rows.length) moveTableRow(ed, tid, act.from % rows.length, act.to);
					break;
				case 'move-col':
					if (colsCount) moveTableColumn(ed, tid, act.from % colsCount, act.to);
					break;
				case 'set-widths':
					if (colsCount) {
						setTableColumnWidths(
							ed,
							tid,
							Array.from({ length: colsCount }, (_, i) => act.base + i * 25)
						);
					}
					break;
				case 'type-cell': {
					if (!rows.length || !colsCount) break;
					const r = rows[act.rowIdx % rows.length]!;
					const cells = ed.doc.children(r);
					const c = cells[act.colIdx % cells.length];
					if (c) {
						ed.setSelection(caret(c, ed.doc.lengthOf(c)));
						insertText(ed, act.text);
					}
					break;
				}
				case 'ragged-and-normalize':
					if (colsCount >= 2) {
						ed.backend.commit([
							{
								op: 'insert',
								parent: tid,
								index: rows.length,
								blocks: [{ type: 'tableRow', children: [{ type: 'tableCell' }] }]
							}
						]);
					}
					normalizeTable(ed, tid);
					break;
			}
			ed.backend.stopCapturing();
		};

		try {
			for (let i = 0; i < plan.actions.length; i++) {
				const act = plan.actions[i]!;
				let errL: string | null = null;
				let errC: string | null = null;
				try {
					runStep(edL, act);
				} catch (e) {
					errL = e instanceof Error ? e.message : String(e);
				}
				try {
					runStep(edC, act);
				} catch (e) {
					errC = e instanceof Error ? e.message : String(e);
				}
				observe(`tbl-${i}`, {
					errL,
					errC,
					gridIssueL: checkTableGrid(edL),
					gridIssueC: checkTableGrid(edC),
					localDoc: stripIds(edL.doc.toJSON()),
					crdtDoc: stripIds(edC.doc.toJSON())
				});
			}
		} finally {
			edL.destroy();
			edC.destroy();
		}
	},
	check: (_plan, observations) => {
		for (const obs of observations) {
			const val = obs.value as {
				errL: string | null;
				errC: string | null;
				gridIssueL: string | null;
				gridIssueC: string | null;
				localDoc: unknown;
				crdtDoc: unknown;
			};
			if (val.errL || val.errC) {
				return violation(
					obs.checkpoint,
					`table op threw: local=${val.errL ?? 'ok'}, crdt=${val.errC ?? 'ok'}`,
					'table-grid-invariants'
				);
			}
			if (val.gridIssueL || val.gridIssueC) {
				return violation(
					obs.checkpoint,
					`table grid invariant broken: local=${val.gridIssueL ?? 'ok'}, crdt=${val.gridIssueC ?? 'ok'}`,
					'table-grid-invariants'
				);
			}
			const d = differs(
				obs.checkpoint,
				'table-grid-invariants',
				val.crdtDoc,
				val.localDoc,
				'crdt table diverged from local'
			);
			if (d) return d;
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-ragged-table',
			law: 'table-grid-invariants',
			history: { constructed: 'widths-move-and-delete-col' },
			corrupt: (trace) =>
				trace.map((obs, idx) =>
					idx === 0
						? {
								...obs,
								value: { ...(obs.value as Record<string, unknown>), gridIssueL: 'ragged table' }
							}
						: obs
				)
		}
	]
});

// ── Law 2: Columns layout invariants & local/CRDT parity ────────────────────

type ColsAction =
	| { kind: 'add-col' }
	| { kind: 'set-widths-valid'; w0: number }
	| { kind: 'set-widths-invalid'; mode: 'zero' | 'neg' | 'mismatch' }
	| { kind: 'type-in-col'; colIdx: number; text: string }
	| { kind: 'empty-col-and-normalize'; colIdx: number }
	| { kind: 'dissolve' }
	| { kind: 'undo' }
	| { kind: 'redo' };

type ColsHistory = {
	initCols: number;
	actions: readonly ColsAction[];
};

const colsActionArb: fc.Arbitrary<ColsAction> = fc.oneof(
	fc.record({ kind: fc.constant('add-col' as const) }),
	fc.record({
		kind: fc.constant('set-widths-valid' as const),
		w0: fc.integer({ min: 10, max: 80 })
	}),
	fc.record({
		kind: fc.constant('set-widths-invalid' as const),
		mode: fc.constantFrom('zero' as const, 'neg' as const, 'mismatch' as const)
	}),
	fc.record({
		kind: fc.constant('type-in-col' as const),
		colIdx: fc.integer({ min: 0, max: 3 }),
		text: fc.stringMatching(/^[a-z]{1,6}$/)
	}),
	fc.record({
		kind: fc.constant('empty-col-and-normalize' as const),
		colIdx: fc.integer({ min: 0, max: 3 })
	}),
	fc.record({ kind: fc.constant('dissolve' as const) }),
	fc.record({ kind: fc.constant('undo' as const) }),
	fc.record({ kind: fc.constant('redo' as const) })
);

const colsHistoryArb: fc.Arbitrary<ColsHistory> = fc.record({
	initCols: fc.integer({ min: 2, max: 3 }),
	actions: fc.array(colsActionArb, { minLength: 1, maxLength: 8 })
});

const checkColumnsInvariants = (ed: Editor): string | null => {
	for (const id of ed.doc.order()) {
		const b = ed.doc.block(id);
		if (b?.type !== 'columns') continue;
		const kids = ed.doc.children(id);
		if (kids.length < 2) return `live columns layout has ${kids.length} columns (< 2)`;
		if (b.data?.count !== kids.length)
			return `columns data.count (${String(b.data?.count)}) !== children (${kids.length})`;
		for (const cid of kids) {
			const c = ed.doc.block(cid);
			if (c?.type !== 'column') return 'columns child is not column';
			if (ed.doc.children(cid).length === 0)
				return 'live column has 0 children after normalization';
			if (c.data?.width !== undefined) {
				const w = c.data.width;
				if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) {
					return `invalid column width ${String(w)}`;
				}
			}
		}
	}
	return null;
};

oracleProperty({
	id: 'columns-layout-invariants',
	owns: [
		'src/lib/plugins/columns.ts#insertColumns',
		'src/lib/plugins/columns.ts#addLayoutColumn',
		'src/lib/plugins/columns.ts#setColumnWidths',
		'src/lib/plugins/columns.ts#dissolveColumns',
		'src/lib/plugins/columns.ts#normalizeColumnsInTx'
	],
	law: {
		statement:
			'For every sequence of columns layout operations (insertColumns with >= 2 columns, addLayoutColumn, valid/invalid setColumnWidths, emptying a column + normalizeColumnsInTx, dissolveColumns, undo, redo), every live columns block has >= 2 non-empty columns with data.count === children.length and positive finite widths, invalid widths are rejected, dissolution preserves inner text, and local matches CRDT.',
		authority: 'src/lib/plugins/columns.ts JSDoc and exports.',
		limits:
			'Tests layouts seeded with >= 2 columns; insertColumns(1) behavior is outside the multi-column layout contract.'
	},
	histories: {
		arbitrary: colsHistoryArb,
		runs: 50,
		fixedSeeds: [1202],
		bases: 3,
		states: ['invalid-widths-rejected', 'single-column-unwrapped', 'dissolve-and-undo'],
		constructed: [
			{
				name: 'reject-invalid-widths',
				enters: ['invalid-widths-rejected'],
				build: (): ColsHistory => ({
					initCols: 2,
					actions: [
						{ kind: 'set-widths-valid', w0: 30 },
						{ kind: 'set-widths-invalid', mode: 'zero' },
						{ kind: 'set-widths-invalid', mode: 'neg' },
						{ kind: 'set-widths-invalid', mode: 'mismatch' }
					]
				})
			},
			{
				name: 'empty-column-unwraps-2col-layout',
				enters: ['single-column-unwrapped'],
				build: (): ColsHistory => ({
					initCols: 2,
					actions: [
						{ kind: 'type-in-col', colIdx: 0, text: 'keep' },
						{ kind: 'empty-col-and-normalize', colIdx: 1 },
						{ kind: 'undo' }
					]
				})
			},
			{
				name: 'dissolve-preserves-text-and-undoes',
				enters: ['dissolve-and-undo'],
				build: (): ColsHistory => ({
					initCols: 2,
					actions: [
						{ kind: 'type-in-col', colIdx: 0, text: 'left' },
						{ kind: 'type-in-col', colIdx: 1, text: 'right' },
						{ kind: 'dissolve' },
						{ kind: 'undo' }
					]
				})
			}
		]
	},
	model: () => true,
	reached: (plan) => {
		const tags = new Set<string>();
		const kinds = plan.actions.map((a) => a.kind);
		if (kinds.includes('set-widths-invalid')) tags.add('invalid-widths-rejected');
		if (plan.initCols === 2 && kinds.includes('empty-col-and-normalize'))
			tags.add('single-column-unwrapped');
		if (kinds.includes('dissolve') && kinds.includes('undo')) tags.add('dissolve-and-undo');
		return tags;
	},
	driver: (plan, observe) => {
		const initial: JsonDoc = {
			children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'top' }] }]
		};
		const mk = (crdt: boolean) => {
			const ed = createEditor({
				backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
				plugins: [richTextPlugin(), columnsPlugin()]
			});
			ed.setSelection(caret('p0', 3));
			ed.backend.stopCapturing();
			insertColumns(ed, plan.initCols);
			ed.backend.stopCapturing();
			return ed;
		};
		const edL = mk(false);
		const edC = mk(true);

		const runStep = (ed: Editor, act: ColsAction): boolean | null => {
			const lid = findFirstOfType(ed, 'columns');
			if (act.kind === 'undo') return (ed.undo(), null);
			if (act.kind === 'redo') return (ed.redo(), null);
			if (!lid) return null;
			ed.backend.stopCapturing();
			const cols = ed.doc.children(lid);
			let res: boolean | null = null;
			switch (act.kind) {
				case 'add-col':
					addLayoutColumn(ed, lid);
					break;
				case 'set-widths-valid': {
					const rest = (100 - act.w0) / Math.max(1, cols.length - 1);
					res = setColumnWidths(
						ed,
						lid,
						cols.map((_, i) => (i === 0 ? act.w0 : Math.max(1, rest)))
					);
					break;
				}
				case 'set-widths-invalid': {
					const bad =
						act.mode === 'zero'
							? cols.map((_, i) => (i === 0 ? 0 : 1))
							: act.mode === 'neg'
								? cols.map((_, i) => (i === 0 ? -5 : 1))
								: [1];
					res = setColumnWidths(ed, lid, bad);
					break;
				}
				case 'type-in-col': {
					const cid = cols[act.colIdx % cols.length]!;
					const firstChild = ed.doc.children(cid)[0];
					if (firstChild) {
						ed.setSelection(caret(firstChild, ed.doc.lengthOf(firstChild)));
						insertText(ed, act.text);
					}
					break;
				}
				case 'empty-col-and-normalize': {
					const cid = cols[act.colIdx % cols.length]!;
					const kids = ed.doc.children(cid);
					ed.transact((tx) => {
						if (kids.length) tx.remove(kids, false);
						normalizeColumnsInTx(tx, lid);
					});
					break;
				}
				case 'dissolve':
					dissolveColumns(ed, lid);
					break;
			}
			ed.backend.stopCapturing();
			return res;
		};

		try {
			for (let i = 0; i < plan.actions.length; i++) {
				const act = plan.actions[i]!;
				let errL: string | null = null;
				let errC: string | null = null;
				let resL: boolean | null = null;
				let resC: boolean | null = null;
				try {
					resL = runStep(edL, act);
				} catch (e) {
					errL = e instanceof Error ? e.message : String(e);
				}
				try {
					resC = runStep(edC, act);
				} catch (e) {
					errC = e instanceof Error ? e.message : String(e);
				}
				observe(`col-${i}`, {
					kind: act.kind,
					errL,
					errC,
					resL,
					resC,
					issueL: checkColumnsInvariants(edL),
					issueC: checkColumnsInvariants(edC),
					localDoc: stripIds(edL.doc.toJSON()),
					crdtDoc: stripIds(edC.doc.toJSON())
				});
			}
		} finally {
			edL.destroy();
			edC.destroy();
		}
	},
	check: (_plan, observations) => {
		for (const obs of observations) {
			const val = obs.value as {
				kind: ColsAction['kind'];
				errL: string | null;
				errC: string | null;
				resL: boolean | null;
				resC: boolean | null;
				issueL: string | null;
				issueC: string | null;
				localDoc: unknown;
				crdtDoc: unknown;
			};
			if (val.errL || val.errC) {
				return violation(
					obs.checkpoint,
					`columns op threw: local=${val.errL ?? 'ok'}, crdt=${val.errC ?? 'ok'}`,
					'columns-layout-invariants'
				);
			}
			if (val.kind === 'set-widths-invalid' && (val.resL === true || val.resC === true)) {
				return violation(
					obs.checkpoint,
					'setColumnWidths accepted invalid widths',
					'columns-layout-invariants'
				);
			}
			if (val.issueL || val.issueC) {
				return violation(
					obs.checkpoint,
					`columns invariant broken: local=${val.issueL ?? 'ok'}, crdt=${val.issueC ?? 'ok'}`,
					'columns-layout-invariants'
				);
			}
			const d = differs(
				obs.checkpoint,
				'columns-layout-invariants',
				val.crdtDoc,
				val.localDoc,
				'crdt columns diverged from local'
			);
			if (d) return d;
		}
		return pass;
	},
	calibrations: [
		{
			name: 'rejects-invalid-column-width-acceptance',
			law: 'columns-layout-invariants',
			history: { constructed: 'reject-invalid-widths' },
			corrupt: (trace) =>
				trace.map((obs, idx) =>
					idx === 1
						? { ...obs, value: { ...(obs.value as Record<string, unknown>), resL: true } }
						: obs
				)
		}
	]
});

// ── Law 3: Code block editing invariants ────────────────────────────────────

type CodeScenarioHistory = {
	opener: '(' | '[' | '{' | '"' | "'" | '`';
	indentSpaces: number;
	prefixWord: string;
	lang: 'typescript' | 'python' | 'rust' | 'js';
};

const codeScenarioArb: fc.Arbitrary<CodeScenarioHistory> = fc.record({
	opener: fc.constantFrom(
		'(' as const,
		'[' as const,
		'{' as const,
		'"' as const,
		"'" as const,
		'`' as const
	),
	indentSpaces: fc.integer({ min: 0, max: 4 }),
	prefixWord: fc.stringMatching(/^[a-z]{1,6}$/),
	lang: fc.constantFrom('typescript' as const, 'python' as const, 'rust' as const, 'js' as const)
});

const PAIR_MAP: Record<CodeScenarioHistory['opener'], string> = {
	'(': ')',
	'[': ']',
	'{': '}',
	'"': '"',
	"'": "'",
	'`': '`'
};

oracleProperty({
	id: 'code-plugin-editing-invariants',
	owns: ['src/lib/plugins/code.ts#codePlugin', 'src/lib/plugins/code.ts#setCodeLanguage'],
	law: {
		statement:
			'Inside a code block on both local and CRDT backends, typing an auto-pair opener inserts its matching closer with the caret between them, Backspace deletes an empty pair atomically, Enter inside distinct brackets expands with +2-space indentation, double-space period replacement is converted into two spaces, Smart Home toggles between line indentation and column 0, and setCodeLanguage updates data.language.',
		authority: 'src/lib/plugins/code.ts (codePlugin keymap and onBeforeCommit).',
		limits: 'Tests single-line and bracket-expanded code blocks headlessly.'
	},
	histories: {
		arbitrary: codeScenarioArb,
		runs: 50,
		fixedSeeds: [1303],
		bases: 3,
		states: ['bracket-pair', 'quote-pair', 'indented-smart-home'],
		constructed: [
			{
				name: 'brace-pair-and-indent',
				enters: ['bracket-pair', 'indented-smart-home'],
				build: (): CodeScenarioHistory => ({
					opener: '{',
					indentSpaces: 2,
					prefixWord: 'fn',
					lang: 'typescript'
				})
			},
			{
				name: 'quote-pair-and-backspace',
				enters: ['quote-pair'],
				build: (): CodeScenarioHistory => ({
					opener: '"',
					indentSpaces: 0,
					prefixWord: 'str',
					lang: 'python'
				})
			}
		]
	},
	model: (h) => {
		const close = PAIR_MAP[h.opener];
		const indent = ' '.repeat(h.indentSpaces);
		const isDistinctBracket = close !== h.opener;
		return {
			pairedText: `${h.opener}${close}`,
			afterBackspace: '',
			afterEnter: isDistinctBracket
				? `${indent}${h.opener}\n${indent}  \n${indent}${close}`
				: `${indent}${h.opener}\n${indent}${close}`,
			afterDoubleSpace: `${h.prefixWord}  `,
			home1: h.indentSpaces > 0 ? h.indentSpaces : 0,
			home2: h.indentSpaces > 0 ? 0 : 0,
			home3: h.indentSpaces > 0 ? h.indentSpaces : 0,
			lang: h.lang
		};
	},
	reached: (h) => {
		const tags = new Set<string>();
		if (h.opener === '(' || h.opener === '[' || h.opener === '{') tags.add('bracket-pair');
		else tags.add('quote-pair');
		if (h.indentSpaces > 0) tags.add('indented-smart-home');
		return tags;
	},
	driver: (h, observe) => {
		const runOn = (crdt: boolean) => {
			const plugins = [richTextPlugin(), codePlugin()];
			const mk = (text: string) => {
				const initial: JsonDoc = {
					children: [
						{
							id: 'c0',
							type: 'code',
							data: { language: 'plaintext' },
							runs: text ? [{ text }] : []
						}
					]
				};
				return createEditor({
					backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
					plugins
				});
			};

			// 1. Auto-pair + empty-pair Backspace
			const e1 = mk('');
			e1.setSelection(caret('c0', 0));
			insertText(e1, h.opener);
			const pairedText = e1.doc.textOf('c0');
			runKey(e1, 'backspace');
			const afterBackspace = e1.doc.textOf('c0');
			setCodeLanguage(e1, 'c0', h.lang);
			const lang = e1.doc.block('c0')?.data.language;
			e1.destroy();

			// 2. Enter inside paired delimiters with outer indentation
			const indent = ' '.repeat(h.indentSpaces);
			const e2 = mk(indent);
			e2.setSelection(caret('c0', indent.length));
			insertText(e2, h.opener);
			runKey(e2, 'enter');
			const afterEnter = e2.doc.textOf('c0');
			e2.destroy();

			// 3. Double-space period guard
			const e3 = mk(`${h.prefixWord} `);
			e3.transact((tx) => tx.splice('c0', h.prefixWord.length, 1, '. '), 'local');
			const afterDoubleSpace = e3.doc.textOf('c0');
			e3.destroy();

			// 4. Smart Home toggle
			const e4 = mk(`${indent}${h.prefixWord}`);
			e4.setSelection(caret('c0', indent.length + h.prefixWord.length));
			runKey(e4, 'home');
			const home1 = e4.selection?.kind === 'range' ? e4.selection.focus.offset : -1;
			runKey(e4, 'home');
			const home2 = e4.selection?.kind === 'range' ? e4.selection.focus.offset : -1;
			runKey(e4, 'home');
			const home3 = e4.selection?.kind === 'range' ? e4.selection.focus.offset : -1;
			e4.destroy();

			return {
				pairedText,
				afterBackspace,
				afterEnter,
				afterDoubleSpace,
				home1,
				home2,
				home3,
				lang
			};
		};

		observe('code', { local: runOn(false), crdt: runOn(true) });
	},
	check: (_h, observations, expected) => {
		const obs = observations[0];
		if (!obs) return violation('code', 'missing observation', 'code-plugin-editing-invariants');
		const val = obs.value as { local: unknown; crdt: unknown };
		return (
			differs(
				'code',
				'code-plugin-editing-invariants',
				val.local,
				expected,
				'local code plugin deviated from model'
			) ??
			differs(
				'code',
				'code-plugin-editing-invariants',
				val.crdt,
				expected,
				'crdt code plugin deviated from model'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-double-space-period-leak',
			law: 'code-plugin-editing-invariants',
			history: { constructed: 'brace-pair-and-indent' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						local: {
							...(obs.value as { local: Record<string, unknown> }).local,
							afterDoubleSpace: 'fn. '
						}
					}
				}))
		}
	]
});

// ── Law 4: Markdown shortcuts conversion & undo invariants ──────────────────

type MdTriggerSpec =
	| {
			mode: 'space';
			trigger: '#' | '##' | '###' | '-' | '*' | '1.' | '[]' | '[x]' | '>' | '>>' | '```ts' | '---';
	  }
	| { mode: 'enter'; trigger: '---' | '```js' }
	| { mode: 'inline'; delim: '**' | '*' | '`' | '~~'; word: string };

const mdTriggerArb: fc.Arbitrary<MdTriggerSpec> = fc.oneof(
	fc.record({
		mode: fc.constant('space' as const),
		trigger: fc.constantFrom(
			'#' as const,
			'##' as const,
			'###' as const,
			'-' as const,
			'*' as const,
			'1.' as const,
			'[]' as const,
			'[x]' as const,
			'>' as const,
			'>>' as const,
			'```ts' as const,
			'---' as const
		)
	}),
	fc.record({
		mode: fc.constant('enter' as const),
		trigger: fc.constantFrom('---' as const, '```js' as const)
	}),
	fc.record({
		mode: fc.constant('inline' as const),
		delim: fc.constantFrom('**' as const, '*' as const, '`' as const, '~~' as const),
		word: fc.stringMatching(/^[a-zA-Z]{2,8}$/)
	})
);

oracleProperty({
	id: 'markdown-shortcuts-invariants',
	owns: ['src/lib/plugins/markdownShortcuts.ts#markdownShortcutsPlugin'],
	law: {
		statement:
			'For every supported Markdown space, Enter, and inline shortcut on both local and CRDT backends, the trigger converts to the documented block type/data or text mark with trigger syntax removed, local and CRDT produce identical results, and undo() restores the pre-conversion paragraph and text.',
		authority:
			'src/lib/plugins/markdownShortcuts.ts (SPACE_RULES, tryEnterBlockRule, INLINE_RULES).',
		limits: 'Tests shortcuts on a clean paragraph block without conflicting surrounding marks.'
	},
	histories: {
		arbitrary: mdTriggerArb,
		runs: 60,
		fixedSeeds: [1404],
		bases: 3,
		states: ['space-trigger', 'enter-trigger', 'inline-trigger'],
		constructed: [
			{
				name: 'space-heading-trigger',
				enters: ['space-trigger'],
				build: (): MdTriggerSpec => ({ mode: 'space', trigger: '##' })
			},
			{
				name: 'enter-divider-trigger',
				enters: ['enter-trigger'],
				build: (): MdTriggerSpec => ({ mode: 'enter', trigger: '---' })
			},
			{
				name: 'inline-bold-trigger',
				enters: ['inline-trigger'],
				build: (): MdTriggerSpec => ({ mode: 'inline', delim: '**', word: 'hello' })
			}
		]
	},
	model: (spec) => {
		if (spec.mode === 'inline') {
			const mark =
				spec.delim === '**'
					? 'bold'
					: spec.delim === '*'
						? 'italic'
						: spec.delim === '`'
							? 'code'
							: 'strike';
			return {
				afterType: 'paragraph',
				afterText: spec.word,
				hasExpectedMark: true,
				expectedMark: mark,
				undoneType: 'paragraph',
				undoneText: `${spec.delim}${spec.word}${spec.delim.slice(0, -1)}`
			};
		}
		if (spec.mode === 'enter') {
			return {
				afterType: spec.trigger === '---' ? 'divider' : 'code',
				afterText: '',
				hasExpectedMark: false,
				expectedMark: null,
				undoneType: 'paragraph',
				undoneText: spec.trigger
			};
		}
		const typeMap: Record<string, string> = {
			'#': 'heading',
			'##': 'heading',
			'###': 'heading',
			'-': 'bullet',
			'*': 'bullet',
			'1.': 'ordered',
			'[]': 'todo',
			'[x]': 'todo',
			'>': 'quote',
			'>>': 'toggle',
			'```ts': 'code',
			'---': 'divider'
		};
		return {
			afterType: typeMap[spec.trigger]!,
			afterText: '',
			hasExpectedMark: false,
			expectedMark: null,
			undoneType: 'paragraph',
			undoneText: spec.trigger
		};
	},
	reached: (spec) => [
		spec.mode === 'space'
			? 'space-trigger'
			: spec.mode === 'enter'
				? 'enter-trigger'
				: 'inline-trigger'
	],
	driver: (spec, observe) => {
		const runOn = (crdt: boolean) => {
			const initText =
				spec.mode === 'inline'
					? `${spec.delim}${spec.word}${spec.delim.slice(0, -1)}`
					: spec.trigger;
			const initial: JsonDoc = {
				children: [{ id: 'm0', type: 'paragraph', runs: [{ text: initText }] }]
			};
			const ed = createEditor({
				backend: crdt ? createCrdtBackend({ initial }) : createLocalBackend({ initial }),
				plugins: [richTextPlugin(), codePlugin(), markdownShortcutsPlugin()]
			});
			try {
				ed.setSelection(caret('m0', initText.length));
				if (spec.mode === 'space') insertText(ed, ' ');
				else if (spec.mode === 'enter') splitBlock(ed);
				else insertText(ed, spec.delim.slice(-1));

				const bAfter = ed.doc.block('m0');
				const afterType = bAfter?.type ?? '';
				const afterText = ed.doc.textOf('m0');
				const expectedMark =
					spec.mode === 'inline'
						? spec.delim === '**'
							? 'bold'
							: spec.delim === '*'
								? 'italic'
								: spec.delim === '`'
									? 'code'
									: 'strike'
						: null;
				const hasExpectedMark =
					spec.mode === 'inline' &&
					expectedMark !== null &&
					Boolean(
						bAfter?.runs.some(
							(r) => !('atom' in r) && r.text === spec.word && Boolean(r.marks?.[expectedMark])
						)
					);

				ed.undo();
				const undoneType = ed.doc.block('m0')?.type ?? '';
				const undoneText = ed.doc.textOf('m0');
				return { afterType, afterText, hasExpectedMark, expectedMark, undoneType, undoneText };
			} finally {
				ed.destroy();
			}
		};
		observe('md-shortcut', { local: runOn(false), crdt: runOn(true) });
	},
	check: (_spec, observations, expected) => {
		const obs = observations[0];
		if (!obs)
			return violation('md-shortcut', 'missing observation', 'markdown-shortcuts-invariants');
		const val = obs.value as { local: unknown; crdt: unknown };
		return (
			differs(
				'md-shortcut',
				'markdown-shortcuts-invariants',
				val.local,
				expected,
				'local markdown shortcut deviated from contract'
			) ??
			differs(
				'md-shortcut',
				'markdown-shortcuts-invariants',
				val.crdt,
				expected,
				'crdt markdown shortcut deviated from contract'
			) ??
			pass
		);
	},
	calibrations: [
		{
			name: 'rejects-broken-shortcut-undo',
			law: 'markdown-shortcuts-invariants',
			history: { constructed: 'space-heading-trigger' },
			corrupt: (trace) =>
				trace.map((obs) => ({
					...obs,
					value: {
						...(obs.value as Record<string, unknown>),
						local: {
							...(obs.value as { local: Record<string, unknown> }).local,
							undoneType: 'heading'
						}
					}
				}))
		}
	]
});
