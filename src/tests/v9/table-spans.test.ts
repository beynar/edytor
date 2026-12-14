import { DOMParser as LinkedomParser } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import { pasteDataTransfer, serializeSelection } from '../../lib/commands/clipboard.js';
import { parseHtmlToBlocks } from '../../lib/commands/html.js';
import { insertAtom, insertText, setMark, toggleMark } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { createLocalBackend } from '../../lib/core/local.js';
import {
	blocksSelection,
	caret,
	isRange,
	point,
	rangeSelection
} from '../../lib/core/selection.js';
import type { BlockId, DocView, Editor, JsonDoc } from '../../lib/core/types.js';
import { createCrdtBackend } from '../../lib/crdt/v9/backend.js';
import { defaultSemantics, loadDocument } from '../../lib/crdt/index.js';
import type { EngineDoc } from '../../lib/crdt/engine-api.js';
import { indexOf } from '../../lib/crdt/text/runs.js';
import { embedSourceOf } from '../../lib/plugins/media.js';
import {
	bundledForms,
	fromHTML,
	toHTML,
	toMarkdown,
	type HtmlParser
} from '../../lib/export/index.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import {
	addTableColumn,
	addTableRow,
	canMergeTableCells,
	canSplitTableCell,
	cellRect,
	deleteTableColumn,
	deleteTableRow,
	insertTable,
	mergeTableCells,
	moveTableColumn,
	moveTableRow,
	normalizeTable,
	splitTableCell,
	tableColumns,
	tablePlugin
} from '../../lib/plugins/table.js';
import { resolveTableSpans, spanNum } from '../../lib/utils/tableSpan.js';
import { createView } from '../../lib/view/view.js';

type BackendKind = 'local' | 'crdt';
const BACKENDS: readonly BackendKind[] = ['local', 'crdt'];

const linkedomParser = LinkedomParser as unknown as HtmlParser;

const makeEditor = (kind: BackendKind, initial?: JsonDoc, readonly = false): Editor => {
	const init: JsonDoc = initial ?? {
		children: [
			{ id: 'p0', type: 'paragraph', runs: [] },
			{ id: 'p1', type: 'paragraph', runs: [] }
		]
	};
	return createEditor({
		backend:
			kind === 'crdt'
				? createCrdtBackend({ initial: init })
				: createLocalBackend({ initial: init }),
		plugins: [richTextPlugin(), tablePlugin()],
		readonly
	});
};

const runKey = (ed: Editor, chord: string): boolean => {
	for (const fn of ed.keymap.get(chord) ?? [])
		if (fn(ed, undefined as unknown as KeyboardEvent)) return true;
	return false;
};

const makeDataTransfer = (map: Record<string, string>): DataTransfer =>
	({
		files: [],
		types: Object.keys(map),
		getData: (t: string) => map[t] ?? ''
	}) as unknown as DataTransfer;

const gridOf = (doc: DocView, tid: BlockId): BlockId[][] =>
	doc.children(tid).map((r) => [...doc.children(r)]);

const cellAt = (doc: DocView, tid: BlockId, r: number, c: number): BlockId =>
	doc.children(doc.children(tid)[r]!)[c]!;

const spanAt = (doc: DocView, tid: BlockId, r: number, c: number) => {
	const d = doc.block(cellAt(doc, tid, r, c))!.data;
	return {
		cs: spanNum(d.colspan),
		rs: spanNum(d.rowspan),
		rawCs: d.colspan,
		rawRs: d.rowspan
	};
};

const resolvedOf = (doc: DocView, tid: BlockId) => {
	const grid = gridOf(doc, tid);
	return resolveTableSpans(
		grid,
		(id) => [spanNum(doc.block(id)?.data.colspan), spanNum(doc.block(id)?.data.rowspan)],
		(id) => !doc.lengthOf(id)
	);
};

const seedTable = (ed: Editor, rows: number, cols: number, fill = true): BlockId => {
	ed.setSelection(caret('p0', 0));
	const tid = insertTable(ed, rows, cols)!;
	if (fill) {
		const g = gridOf(ed.doc, tid);
		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				ed.setSelection(caret(g[r]![c]!, 0));
				insertText(ed, `r${r}c${c}`);
			}
		}
	}
	ed.backend.stopCapturing();
	return tid;
};

const selectBox = (ed: Editor, tid: BlockId, r0: number, c0: number, r1: number, c1: number) => {
	const g = resolvedOf(ed.doc, tid);
	const owners = new Set<BlockId>();
	for (let r = r0; r <= r1; r++) {
		for (let c = c0; c <= c1; c++) {
			const own = g.owner[r]?.[c];
			if (own) owners.add(own);
		}
	}
	ed.setSelection(blocksSelection([...owners]));
};

describe('resolveTableSpans & spanNum', () => {
	it('parses spanNum safely and resolves overlapping, out-of-bounds, and non-empty cells deterministically', () => {
		expect(spanNum(undefined)).toBe(1);
		expect(spanNum(0)).toBe(1);
		expect(spanNum(1)).toBe(1);
		expect(spanNum(-3)).toBe(1);
		expect(spanNum(NaN)).toBe(1);
		expect(spanNum(Infinity)).toBe(1);
		expect(spanNum('2')).toBe(1);
		expect(spanNum(2.9)).toBe(2);

		// Grid 2x3: (0,0) requests 5x5, (0,2) is non-empty -> cs clamped to 2;
		// (1,1) is non-empty -> rs clamped to 1 so (1,1) is never hidden.
		const grid = [
			['a', 'b', 'c'],
			['d', 'e', 'f']
		];
		const nonEmpty = new Set(['a', 'c', 'e']);
		const res = resolveTableSpans(
			grid,
			(id) => (id === 'a' ? [5, 5] : id === 'b' ? [2, 2] : [1, 1]),
			(id) => !nonEmpty.has(id)
		);
		expect(res.hasSpans).toBe(true);
		expect(res.spans.get('a')).toEqual({ r: 0, c: 0, cs: 2, rs: 1 });
		expect(res.covered.has('b')).toBe(true);
		expect(res.spans.has('b')).toBe(false);
		expect(res.spans.get('c')).toEqual({ r: 0, c: 2, cs: 1, rs: 1 });
		expect(res.spans.get('e')).toEqual({ r: 1, c: 1, cs: 1, rs: 1 });
		expect(res.covered.has('e')).toBe(false);
	});
});

describe.each(BACKENDS)('table spans (%s backend)', (backend) => {
	it('does not materialize a clean table record on each keystroke', () => {
		const ed = makeEditor(backend);
		const tid = seedTable(ed, 2, 2);
		const cell = cellAt(ed.doc, tid, 0, 0);
		ed.setSelection(caret(cell, 0));
		insertText(ed, 'x');
		const read = vi.spyOn(ed.doc, 'block');
		try {
			insertText(ed, 'y');
			expect(read).not.toHaveBeenCalledWith(tid);
			expect(ed.doc.textOf(cell)).toBe('xyr0c0');
		} finally {
			read.mockRestore();
			ed.destroy();
		}
	});

	describe('mergeTableCells, splitTableCell, canMergeTableCells, canSplitTableCell', () => {
		it('supports horizontal (1x2, 1x3), vertical (2x1, 3x1), rectangular (2x2), and fixpoint-expanded merges', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 4, 4);

				// Horizontal 1x2 at row 0, cols 0..1
				selectBox(ed, tid, 0, 0, 0, 1);
				expect(canMergeTableCells(ed)).toBe(true);
				expect(canSplitTableCell(ed)).toBe(false);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({
					cs: 2,
					rs: 1,
					rawCs: 2,
					rawRs: undefined
				});
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe('r0c0\nr0c1');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 1))).toBe('');

				// Expand horizontal 1x2 into 1x3 by selecting (0,0..2)
				selectBox(ed, tid, 0, 0, 0, 2);
				expect(canMergeTableCells(ed)).toBe(true);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 3, rs: 1 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe('r0c0\nr0c1\nr0c2');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 2))).toBe('');

				// Vertical 2x1 at rows 1..2, col 3
				selectBox(ed, tid, 1, 3, 2, 3);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 1, 3)).toMatchObject({
					cs: 1,
					rs: 2,
					rawCs: undefined,
					rawRs: 2
				});
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 1, 3))).toBe('r1c3\nr2c3');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 2, 3))).toBe('');

				// Expand vertical 2x1 into 3x1 at rows 1..3, col 3
				selectBox(ed, tid, 1, 3, 3, 3);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 1, 3)).toMatchObject({ cs: 1, rs: 3 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 1, 3))).toBe('r1c3\nr2c3\nr3c3');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 3, 3))).toBe('');

				// Rectangular 2x2 at rows 1..2, cols 0..1
				selectBox(ed, tid, 1, 0, 2, 1);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 1, 0)).toMatchObject({ cs: 2, rs: 2 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 1, 0))).toBe('r1c0\nr1c1\nr2c0\nr2c1');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 1, 1))).toBe('');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 2, 0))).toBe('');
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 2, 1))).toBe('');

				// Fixpoint expansion: Shift+ArrowDown from (0,0) (colspan 3) into row 1 (which has 2x2 at cols 0..1 and 1x1 at col 2)
				// must expand selection to rows 0..2, cols 0..2!
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
				expect(runKey(ed, 'shift+arrowdown')).toBe(true);
				const cr = cellRect(ed);
				expect(cr).not.toBeNull();
				expect({ r0: cr!.r0, r1: cr!.r1, c0: cr!.c0, c1: cr!.c1 }).toEqual({
					r0: 0,
					r1: 2,
					c0: 0,
					c1: 2
				});
				expect(canMergeTableCells(ed)).toBe(true);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 3, rs: 3 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe(
					'r0c0\nr0c1\nr0c2\nr1c0\nr1c1\nr2c0\nr2c1\nr1c2\nr2c2'
				);
				// Every covered cell inside (0..2, 0..2) is empty and has no stale span attrs
				for (let r = 0; r <= 2; r++) {
					for (let c = 0; c <= 2; c++) {
						if (r === 0 && c === 0) continue;
						expect(ed.doc.textOf(cellAt(ed.doc, tid, r, c))).toBe('');
						expect(spanAt(ed.doc, tid, r, c)).toMatchObject({ rawCs: undefined, rawRs: undefined });
					}
				}
			} finally {
				ed.destroy();
			}
		});

		it('joins text, marks (bold/link), and inline atoms with zero data loss, and single undo/redo restores exact state', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 2, false);
				const c00 = cellAt(ed.doc, tid, 0, 0);
				const c01 = cellAt(ed.doc, tid, 0, 1);
				const c10 = cellAt(ed.doc, tid, 1, 0);
				const c11 = cellAt(ed.doc, tid, 1, 1);

				// c00: bold "Alpha"
				ed.setSelection(caret(c00, 0));
				insertText(ed, 'Alpha');
				ed.setSelection(rangeSelection(point(c00, 0), point(c00, 5)));
				toggleMark(ed, 'bold');

				// c01: link "Docs"
				ed.setSelection(caret(c01, 0));
				insertText(ed, 'Docs');
				ed.setSelection(rangeSelection(point(c01, 0), point(c01, 4)));
				setMark(ed, 'link', 'https://edytor.dev');

				// c10: inline mention atom + text " hi"
				ed.setSelection(caret(c10, 0));
				insertAtom(ed, { id: 'm1', type: 'mention', data: { id: 'u1', label: 'Ada' } });
				insertText(ed, ' hi');

				// c11: empty (should not add trailing newline!)
				ed.backend.stopCapturing();

				const snapBefore = JSON.stringify(ed.doc.toJSON());

				selectBox(ed, tid, 0, 0, 1, 1);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				const mergedRuns = ed.doc.block(c00)!.runs;
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 2 });
				expect(
					mergedRuns.some((r) => !('atom' in r) && r.text === 'Alpha' && r.marks?.bold === true)
				).toBe(true);
				expect(
					mergedRuns.some(
						(r) => !('atom' in r) && r.text === 'Docs' && r.marks?.link === 'https://edytor.dev'
					)
				).toBe(true);
				expect(
					mergedRuns.some((r) => 'atom' in r && r.type === 'mention' && r.data?.label === 'Ada')
				).toBe(true);
				expect(ed.doc.textOf(c00)).toBe('Alpha\nDocs\n\uFFFC hi');
				expect(ed.doc.textOf(c01)).toBe('');
				expect(ed.doc.textOf(c10)).toBe('');
				expect(ed.doc.textOf(c11)).toBe('');

				const snapAfterMerge = JSON.stringify(ed.doc.toJSON());

				// Single undo step restores exact pre-merge text, marks, atoms, and spans
				expect(ed.undo()).toBe(true);
				expect(JSON.stringify(ed.doc.toJSON())).toBe(snapBefore);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({
					cs: 1,
					rs: 1,
					rawCs: undefined,
					rawRs: undefined
				});
				expect(ed.doc.block(c00)!.runs.some((r) => !('atom' in r) && r.marks?.bold === true)).toBe(
					true
				);
				expect(
					ed.doc
						.block(c01)!
						.runs.some((r) => !('atom' in r) && r.marks?.link === 'https://edytor.dev')
				).toBe(true);
				expect(ed.doc.block(c10)!.runs.some((r) => 'atom' in r && r.type === 'mention')).toBe(true);

				// Single redo step re-applies cleanly
				expect(ed.redo()).toBe(true);
				expect(JSON.stringify(ed.doc.toJSON())).toBe(snapAfterMerge);
			} finally {
				ed.destroy();
			}
		});

		it('does not insert a leading newline when top-left anchor is empty, and keeps all-empty merges empty', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 3, false);
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 1), 0));
				insertText(ed, 'B');
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 2), 0));
				insertText(ed, 'C');
				ed.backend.stopCapturing();

				selectBox(ed, tid, 0, 0, 0, 2);
				expect(mergeTableCells(ed)).toBe(true);
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe('B\nC');

				// All-empty row 1 merge must stay completely empty (no stray '\n')
				selectBox(ed, tid, 1, 0, 1, 2);
				expect(mergeTableCells(ed)).toBe(true);
				expect(spanAt(ed.doc, tid, 1, 0)).toMatchObject({ cs: 3, rs: 1 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 1, 0))).toBe('');
			} finally {
				ed.destroy();
			}
		});

		it('exposes mergeCells and splitCell in the table block menu only when applicable and writable', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 2);
				const menuIds = () => (ed.blocks.get('table')?.menu?.(ed, tid) ?? []).map((a) => a.id);

				// Single unmerged cell: neither merge nor split
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
				expect(menuIds()).not.toContain('table.merge-cells');
				expect(menuIds()).not.toContain('table.split-cell');

				// Multi-cell rectangle: merge shown, split hidden
				selectBox(ed, tid, 0, 0, 0, 1);
				expect(menuIds()).toContain('table.merge-cells');
				expect(menuIds()).not.toContain('table.split-cell');

				// Invoke menu merge action -> now caret is in merged cell -> split shown, merge hidden
				const mergeAction = ed.blocks.get('table')!.menu!(ed, tid).find(
					(a) => a.id === 'table.merge-cells'
				)!;
				expect(mergeAction.run?.(ed, tid)).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 1 });
				expect(menuIds()).not.toContain('table.merge-cells');
				expect(menuIds()).toContain('table.split-cell');

				// Invoke menu split action -> back to 1x1
				const splitAction = ed.blocks.get('table')!.menu!(ed, tid).find(
					(a) => a.id === 'table.split-cell'
				)!;
				expect(splitAction.run?.(ed, tid)).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 1, rs: 1 });
			} finally {
				ed.destroy();
			}
		});

		it('splits merged cells from caret AND from blocksSelection, and undo restores spans', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 3, 3);

				// Merge (0,0..1) and (1..2, 2)
				selectBox(ed, tid, 0, 0, 0, 1);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();
				selectBox(ed, tid, 1, 2, 2, 2);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				// 1) Split from caret inside (0,0)
				const a = cellAt(ed.doc, tid, 0, 0);
				ed.setSelection(caret(a, 0));
				expect(canMergeTableCells(ed)).toBe(false);
				expect(canSplitTableCell(ed)).toBe(true);
				expect(splitTableCell(ed)).toBe(true);
				ed.backend.stopCapturing();
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({
					cs: 1,
					rs: 1,
					rawCs: undefined,
					rawRs: undefined
				});
				expect(canSplitTableCell(ed)).toBe(false);
				// Undo restores colspan=2
				expect(ed.undo()).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 1 });

				// 2) Split multiple merged cells at once from blocksSelection covering the entire table
				selectBox(ed, tid, 0, 0, 2, 2);
				expect(canSplitTableCell(ed)).toBe(true);
				expect(splitTableCell(ed)).toBe(true);
				ed.backend.stopCapturing();
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 1, rs: 1 });
				expect(spanAt(ed.doc, tid, 1, 2)).toMatchObject({ cs: 1, rs: 1 });
				expect(resolvedOf(ed.doc, tid).hasSpans).toBe(false);

				// Undo restores BOTH spans in one step
				expect(ed.undo()).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 1 });
				expect(spanAt(ed.doc, tid, 1, 2)).toMatchObject({ cs: 1, rs: 2 });
			} finally {
				ed.destroy();
			}
		});

		it('refuses mergeTableCells and splitTableCell on readonly editor', () => {
			const init: JsonDoc = {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
						children: [
							{
								id: 'r0',
								type: 'tableRow',
								children: [
									{
										id: 'a0',
										type: 'tableCell',
										data: { column: 'c1', colspan: 2 },
										runs: [{ text: 'Merged' }]
									},
									{ id: 'a1', type: 'tableCell', data: { column: 'c2' }, runs: [] },
									{ id: 'a2', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'Right' }] }
								]
							}
						]
					}
				]
			};
			const ed = makeEditor(backend, init, true);
			try {
				ed.setSelection(blocksSelection(['a0', 'a2']));
				expect(canMergeTableCells(ed)).toBe(false);
				expect(mergeTableCells(ed)).toBe(false);
				expect(spanAt(ed.doc, 't1', 0, 0)).toMatchObject({ cs: 2, rs: 1 });

				ed.setSelection(caret('a0', 0));
				expect(canSplitTableCell(ed)).toBe(false);
				expect(splitTableCell(ed)).toBe(false);
				expect(spanAt(ed.doc, 't1', 0, 0)).toMatchObject({ cs: 2, rs: 1 });
			} finally {
				ed.destroy();
			}
		});
	});

	describe('structural operations on merged tables', () => {
		it('addTableRow strictly inside a rowspan increments rowspan and selects an uncovered cell', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 3, 2);
				// Merge col 0 across rows 0..1 (rowspan = 2)
				selectBox(ed, tid, 0, 0, 1, 0);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				// Insert row at index 1 (strictly inside rowspan 0..1)
				const insertedRow = addTableRow(ed, tid, 1);
				expect(insertedRow).toBeTruthy();
				expect(ed.doc.children(tid)).toHaveLength(4);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 1, rs: 3 });

				// Caret must NOT land on a covered cell!
				const g = resolvedOf(ed.doc, tid);
				expect(isRange(ed.selection)).toBe(true);
				if (isRange(ed.selection)) {
					expect(g.covered.has(ed.selection.anchor.block)).toBe(false);
					expect(g.spans.has(ed.selection.anchor.block)).toBe(true);
				}

				// Insert row outside the rowspan (at index 0 and at end) leaves rowspan at 3
				addTableRow(ed, tid, 0);
				expect(spanAt(ed.doc, tid, 1, 0)).toMatchObject({ cs: 1, rs: 3 });
				addTableRow(ed, tid, 5);
				expect(spanAt(ed.doc, tid, 1, 0)).toMatchObject({ cs: 1, rs: 3 });
			} finally {
				ed.destroy();
			}
		});

		it('addTableColumn strictly inside a colspan increments colspan', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 3);
				// Merge row 0, cols 0..1 (colspan = 2)
				selectBox(ed, tid, 0, 0, 0, 1);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				// Insert column at index 1 (strictly inside colspan 0..1)
				const added = addTableColumn(ed, tid, 1);
				expect(added).toHaveLength(2);
				expect(tableColumns(ed.doc, tid)).toHaveLength(4);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 3, rs: 1 });

				// Insert column outside colspan (index 0 and index 4) leaves colspan at 3
				addTableColumn(ed, tid, 0);
				expect(spanAt(ed.doc, tid, 0, 1)).toMatchObject({ cs: 3, rs: 1 });
				addTableColumn(ed, tid, 5);
				expect(spanAt(ed.doc, tid, 0, 1)).toMatchObject({ cs: 3, rs: 1 });
			} finally {
				ed.destroy();
			}
		});

		it('deleteTableRow inside a rowspan shrinks rowspan, and deleting the anchor row promotes text + colspan + rowspan-1', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 4, 3);
				// Merge a 3x2 block at rows 0..2, cols 0..1
				selectBox(ed, tid, 0, 0, 2, 1);
				expect(mergeTableCells(ed)).toBe(true);
				const anchor = cellAt(ed.doc, tid, 0, 0);
				ed.setSelection(rangeSelection(point(anchor, 0), point(anchor, 4)));
				toggleMark(ed, 'bold');
				const mergedText = ed.doc.textOf(anchor);
				ed.backend.stopCapturing();

				// 1) Delete middle row (index 1) -> shrinks rowspan 3 -> 2, keeps colspan 2
				expect(deleteTableRow(ed, ed.doc.children(tid)[1]!)).toBe(true);
				expect(ed.doc.children(tid)).toHaveLength(3);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 2 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe(mergedText);

				// 2) Delete anchor row (index 0) -> promotes text + marks + colspan=2 + rowspan=1 into the row below!
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
				expect(deleteTableRow(ed, ed.doc.children(tid)[0]!)).toBe(true);
				expect(ed.doc.children(tid)).toHaveLength(2);
				const promoted = cellAt(ed.doc, tid, 0, 0);
				expect(ed.doc.textOf(promoted)).toBe(mergedText);
				expect(
					ed.doc.block(promoted)!.runs.some((r) => !('atom' in r) && r.marks?.bold === true)
				).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({
					cs: 2,
					rs: 1,
					rawCs: 2,
					rawRs: undefined
				});
				// Selection must point to a live, uncovered cell
				if (isRange(ed.selection)) {
					expect(ed.doc.block(ed.selection.anchor.block)).not.toBeUndefined();
					expect(resolvedOf(ed.doc, tid).covered.has(ed.selection.anchor.block)).toBe(false);
				}
			} finally {
				ed.destroy();
			}
		});

		it('deleteTableColumn inside a colspan shrinks colspan, and deleting the anchor column promotes text + colspan-1 + rowspan', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 3, 4);
				// Merge a 2x3 block at rows 0..1, cols 0..2
				selectBox(ed, tid, 0, 0, 1, 2);
				expect(mergeTableCells(ed)).toBe(true);
				const anchor = cellAt(ed.doc, tid, 0, 0);
				ed.setSelection(rangeSelection(point(anchor, 0), point(anchor, 4)));
				toggleMark(ed, 'bold');
				const mergedText = ed.doc.textOf(anchor);
				ed.backend.stopCapturing();

				// 1) Delete interior column (index 1) -> shrinks colspan 3 -> 2, keeps rowspan 2
				expect(deleteTableColumn(ed, tid, 1)).toBe(true);
				expect(tableColumns(ed.doc, tid)).toHaveLength(3);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({ cs: 2, rs: 2 });
				expect(ed.doc.textOf(cellAt(ed.doc, tid, 0, 0))).toBe(mergedText);

				// 2) Delete anchor column (index 0) -> promotes text + marks + colspan=1 + rowspan=2 into column to the right!
				ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
				expect(deleteTableColumn(ed, tid, 0)).toBe(true);
				expect(tableColumns(ed.doc, tid)).toHaveLength(2);
				const promoted = cellAt(ed.doc, tid, 0, 0);
				expect(ed.doc.textOf(promoted)).toBe(mergedText);
				expect(
					ed.doc.block(promoted)!.runs.some((r) => !('atom' in r) && r.marks?.bold === true)
				).toBe(true);
				expect(spanAt(ed.doc, tid, 0, 0)).toMatchObject({
					cs: 1,
					rs: 2,
					rawCs: undefined,
					rawRs: 2
				});
				if (isRange(ed.selection)) {
					expect(ed.doc.block(ed.selection.anchor.block)).not.toBeUndefined();
					expect(resolvedOf(ed.doc, tid).covered.has(ed.selection.anchor.block)).toBe(false);
				}
			} finally {
				ed.destroy();
			}
		});

		it('moveTableRow and moveTableColumn refuse moves crossing spans while allowing moves outside spans', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 4, 4);
				// Rowspan on rows 1..2, col 0; Colspan on row 0, cols 1..2
				selectBox(ed, tid, 1, 0, 2, 0);
				expect(mergeTableCells(ed)).toBe(true);
				selectBox(ed, tid, 0, 1, 0, 2);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				const rowsBefore = [...ed.doc.children(tid)];
				// Moving row 1 or row 2 (part of rowspan) is refused
				expect(moveTableRow(ed, tid, 1, 0)).toBe(false);
				expect(moveTableRow(ed, tid, 2, 4)).toBe(false);
				// Moving row 0 into slot 2 (strictly inside rowspan 1..2) is refused
				expect(moveTableRow(ed, tid, 0, 2)).toBe(false);
				expect(moveTableRow(ed, tid, 3, 2)).toBe(false);
				expect(ed.doc.children(tid)).toEqual(rowsBefore);

				// Moving row 3 to slot 0 (completely outside rowspan 1..2) IS allowed!
				expect(moveTableRow(ed, tid, 3, 0)).toBe(true);
				expect(ed.doc.children(tid)[0]).toBe(rowsBefore[3]);
				// Span now sits on rows 2..3 (colspan on row 1, cols 1..2)
				expect(spanAt(ed.doc, tid, 2, 0)).toMatchObject({ cs: 1, rs: 2 });
				expect(spanAt(ed.doc, tid, 1, 1)).toMatchObject({ cs: 2, rs: 1 });

				const colsBefore = tableColumns(ed.doc, tid).map((c) => c.id);
				// Moving col 1 or col 2 (part of colspan) is refused
				expect(moveTableColumn(ed, tid, 1, 0)).toBe(false);
				expect(moveTableColumn(ed, tid, 2, 4)).toBe(false);
				// Moving col 0 or col 3 into slot 2 (strictly inside colspan 1..2) is refused
				expect(moveTableColumn(ed, tid, 0, 2)).toBe(false);
				expect(moveTableColumn(ed, tid, 3, 2)).toBe(false);
				expect(tableColumns(ed.doc, tid).map((c) => c.id)).toEqual(colsBefore);

				// Moving col 3 to slot 0 (completely outside colspan 1..2) IS allowed!
				expect(moveTableColumn(ed, tid, 3, 0)).toBe(true);
				expect(tableColumns(ed.doc, tid)[0]!.id).toBe(colsBefore[3]);
				expect(spanAt(ed.doc, tid, 1, 2)).toMatchObject({ cs: 2, rs: 1 });
			} finally {
				ed.destroy();
			}
		});
	});

	describe('navigation & selection invariants across merged cells', () => {
		it('Tab, Shift+Tab, ArrowUp/Down/Left/Right, and Shift+Arrow* skip covered cells and never land on one', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 3, 3);
				// Create a 2x2 merged block at (0..1, 0..1), leaving:
				// visible cells in order: (0,0), (0,2), (1,2), (2,0), (2,1), (2,2)
				selectBox(ed, tid, 0, 0, 1, 1);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				const g = resolvedOf(ed.doc, tid);
				const c00 = cellAt(ed.doc, tid, 0, 0);
				const c02 = cellAt(ed.doc, tid, 0, 2);
				const c12 = cellAt(ed.doc, tid, 1, 2);
				const c20 = cellAt(ed.doc, tid, 2, 0);
				const c21 = cellAt(ed.doc, tid, 2, 1);
				const c22 = cellAt(ed.doc, tid, 2, 2);
				const expectedOrder = [c00, c02, c12, c20, c21, c22];

				// Tab forward through every visible cell
				ed.setSelection(caret(c00, 0));
				const visitedFwd: BlockId[] = [c00];
				for (let i = 0; i < expectedOrder.length - 1; i++) {
					expect(runKey(ed, 'tab')).toBe(true);
					expect(isRange(ed.selection)).toBe(true);
					const cur = isRange(ed.selection) ? ed.selection.anchor.block : '';
					expect(g.covered.has(cur)).toBe(false);
					visitedFwd.push(cur);
				}
				expect(visitedFwd).toEqual(expectedOrder);

				// Shift+Tab backward through every visible cell
				const visitedBack: BlockId[] = [c22];
				for (let i = 0; i < expectedOrder.length - 1; i++) {
					expect(runKey(ed, 'shift+tab')).toBe(true);
					expect(isRange(ed.selection)).toBe(true);
					const cur = isRange(ed.selection) ? ed.selection.anchor.block : '';
					expect(g.covered.has(cur)).toBe(false);
					visitedBack.push(cur);
				}
				expect(visitedBack).toEqual([...expectedOrder].reverse());

				// ArrowDown from (0,0) (rowspan 2) skips row 1 and lands on (2,0)
				ed.setSelection(caret(c00, ed.doc.lengthOf(c00)));
				expect(runKey(ed, 'arrowdown')).toBe(true);
				expect(isRange(ed.selection) && ed.selection.anchor.block).toBe(c20);

				// ArrowUp from (2,1) lands on (0,0) (owner of covered cell (1,1))
				ed.setSelection(caret(c21, 0));
				expect(runKey(ed, 'arrowup')).toBe(true);
				expect(isRange(ed.selection) && ed.selection.anchor.block).toBe(c00);

				// ArrowRight from (0,0) (colspan 2) at end jumps to (0,2)
				// Note: arrowleft/arrowright in table.ts require being in a cell rect or shift+arrow;
				// check Shift+ArrowRight and Shift+ArrowLeft as well as ArrowLeft/ArrowRight from a rect
				ed.setSelection(caret(c00, ed.doc.lengthOf(c00)));
				expect(runKey(ed, 'shift+arrowright')).toBe(true);
				let cr = cellRect(ed);
				expect(cr).not.toBeNull();
				// Expanding from (0..1, 0..1) right to (0,2) must include (1,2) too (fixpoint rectangle 0..1, 0..2)
				expect({ r0: cr!.r0, r1: cr!.r1, c0: cr!.c0, c1: cr!.c1 }).toEqual({
					r0: 0,
					r1: 1,
					c0: 0,
					c1: 2
				});
				expect(cr!.cellIds.every((id) => !g.covered.has(id))).toBe(true);

				// ArrowRight on rect collapses to last visible owner (c12)
				expect(runKey(ed, 'arrowright')).toBe(true);
				expect(isRange(ed.selection) && ed.selection.anchor.block).toBe(c12);

				// Shift+ArrowLeft from (1,2) at offset 0 expands into (0..1, 0..1) -> full rect (0..1, 0..2)
				ed.setSelection(caret(c12, 0));
				expect(runKey(ed, 'shift+arrowleft')).toBe(true);
				cr = cellRect(ed);
				expect(cr).not.toBeNull();
				expect({ r0: cr!.r0, r1: cr!.r1, c0: cr!.c0, c1: cr!.c1 }).toEqual({
					r0: 0,
					r1: 1,
					c0: 0,
					c1: 2
				});
				// ArrowLeft on rect collapses to first visible owner (c00)
				expect(runKey(ed, 'arrowleft')).toBe(true);
				expect(isRange(ed.selection) && ed.selection.anchor.block).toBe(c00);

				// Shift+ArrowUp from (2,1) expands to cover (0..2, 0..1)
				ed.setSelection(caret(c21, 0));
				expect(runKey(ed, 'shift+arrowup')).toBe(true);
				cr = cellRect(ed);
				expect(cr).not.toBeNull();
				expect({ r0: cr!.r0, r1: cr!.r1, c0: cr!.c0, c1: cr!.c1 }).toEqual({
					r0: 0,
					r1: 2,
					c0: 0,
					c1: 1
				});
				expect(cr!.cellIds.every((id) => !g.covered.has(id))).toBe(true);

				// Tab from last visible cell (2,2) adds a new row and focuses an uncovered cell
				ed.setSelection(caret(c22, 0));
				expect(runKey(ed, 'tab')).toBe(true);
				expect(ed.doc.children(tid)).toHaveLength(4);
				expect(
					isRange(ed.selection) && !resolvedOf(ed.doc, tid).covered.has(ed.selection.anchor.block)
				).toBe(true);
			} finally {
				ed.destroy();
			}
		});

		it('redirects programmatic selection of a covered cell to its visible owner cell', () => {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 2);
				selectBox(ed, tid, 0, 0, 1, 1);
				expect(mergeTableCells(ed)).toBe(true);

				const owner = cellAt(ed.doc, tid, 0, 0);
				for (const [r, c] of [
					[0, 1],
					[1, 0],
					[1, 1]
				] as const) {
					const cov = cellAt(ed.doc, tid, r, c);
					ed.setSelection(caret(cov, 0));
					expect(isRange(ed.selection)).toBe(true);
					if (isRange(ed.selection)) {
						expect(ed.selection.anchor.block).toBe(owner);
					}
				}
			} finally {
				ed.destroy();
			}
		});
	});

	describe('clipboard serialization & paste with spans', () => {
		it('serializes merged rectangle with colspan/rowspan omitting covered slots and pastes into another table splitting overlapping spans', () => {
			const ed = makeEditor(backend);
			try {
				const srcTid = seedTable(ed, 3, 3);
				// Merge (0,0..1) colspan=2 and (1..2, 0) rowspan=2
				selectBox(ed, srcTid, 0, 0, 0, 1);
				expect(mergeTableCells(ed)).toBe(true);
				selectBox(ed, srcTid, 1, 0, 2, 0);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				selectBox(ed, srcTid, 0, 0, 2, 2);
				const ser = serializeSelection(ed);
				expect(ser).not.toBeNull();
				expect(ser!.html).toBe(
					'<table>' +
						'<tr><td colspan="2">r0c0\nr0c1</td><td>r0c2</td></tr>' +
						'<tr><td rowspan="2">r1c0\nr2c0</td><td>r1c1</td><td>r1c2</td></tr>' +
						'<tr><td>r2c1</td><td>r2c2</td></tr>' +
						'</table>'
				);
				expect(ser!.fragment).toBeTruthy();

				// Create a second table with a pre-existing overlapping span at (0..1, 1..2)
				ed.setSelection(caret('p1', 0));
				const dstTid = insertTable(ed, 3, 3)!;
				selectBox(ed, dstTid, 0, 1, 1, 2);
				expect(mergeTableCells(ed)).toBe(true);
				ed.backend.stopCapturing();

				// Paste serialized merged table into dstTid at (0,0)
				ed.setSelection(blocksSelection([cellAt(ed.doc, dstTid, 0, 0)]));
				expect(
					pasteDataTransfer(
						ed,
						makeDataTransfer({
							'text/plain': ser!.plain,
							'text/html': ser!.html,
							'application/x-edytor-fragment': ser!.fragment!
						})
					)
				).toBe(true);

				// Destination table reproduces exact spans & text, with old overlapping span cleared
				expect(spanAt(ed.doc, dstTid, 0, 0)).toMatchObject({ cs: 2, rs: 1 });
				expect(spanAt(ed.doc, dstTid, 0, 1)).toMatchObject({
					cs: 1,
					rs: 1,
					rawCs: undefined,
					rawRs: undefined
				});
				expect(spanAt(ed.doc, dstTid, 1, 0)).toMatchObject({ cs: 1, rs: 2 });
				expect(ed.doc.textOf(cellAt(ed.doc, dstTid, 0, 0))).toBe('r0c0\nr0c1');
				expect(ed.doc.textOf(cellAt(ed.doc, dstTid, 0, 2))).toBe('r0c2');
				expect(ed.doc.textOf(cellAt(ed.doc, dstTid, 1, 0))).toBe('r1c0\nr2c0');
				expect(ed.doc.textOf(cellAt(ed.doc, dstTid, 1, 1))).toBe('r1c1');
				expect(ed.doc.textOf(cellAt(ed.doc, dstTid, 2, 2))).toBe('r2c2');
				// Caret must not land on a covered cell
				if (isRange(ed.selection)) {
					expect(resolvedOf(ed.doc, dstTid).covered.has(ed.selection.anchor.block)).toBe(false);
				}

				// Also paste HTML-only (no fragment) into a smaller 1x1 table -> expands & reproduces spans
				ed.setSelection(caret('p1', 0));
				const smallTid = insertTable(ed, 1, 1)!;
				ed.setSelection(caret(cellAt(ed.doc, smallTid, 0, 0), 0));
				expect(
					pasteDataTransfer(
						ed,
						makeDataTransfer({
							'text/html': ser!.html
						})
					)
				).toBe(true);
				expect(ed.doc.children(smallTid)).toHaveLength(3);
				expect(tableColumns(ed.doc, smallTid)).toHaveLength(3);
				expect(spanAt(ed.doc, smallTid, 0, 0)).toMatchObject({ cs: 2, rs: 1 });
				expect(spanAt(ed.doc, smallTid, 1, 0)).toMatchObject({ cs: 1, rs: 2 });
			} finally {
				ed.destroy();
			}
		});
	});
});

describe('HTML & Markdown export/import with table spans', () => {
	it('toHTML emits real colspan/rowspan and <th> for headerRow/headerColumn, omitting covered cells and preserving marks/atoms', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 't1',
					type: 'table',
					data: {
						columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }],
						headerRow: true,
						headerColumn: true
					},
					children: [
						{
							id: 'r0',
							type: 'tableRow',
							children: [
								{
									id: 'c00',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2 },
									runs: [
										{ text: 'Header ', marks: { bold: true } },
										{ atom: true, id: 'a1', type: 'mention', data: { id: 'u1', label: 'Ada' } }
									]
								},
								{ id: 'c01', type: 'tableCell', data: { column: 'c2' }, runs: [] },
								{ id: 'c02', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'Score' }] }
							]
						},
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'c10',
									type: 'tableCell',
									data: { column: 'c1', rowspan: 2 },
									runs: [{ text: 'Group', marks: { link: 'https://edytor.dev' } }]
								},
								{ id: 'c11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Q1' }] },
								{ id: 'c12', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: '10' }] }
							]
						},
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 'c20', type: 'tableCell', data: { column: 'c1' }, runs: [] },
								{ id: 'c21', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Q2' }] },
								{ id: 'c22', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: '20' }] }
							]
						}
					]
				}
			]
		};

		const html = toHTML(doc);
		expect(html).toBe(
			'<table><tbody>' +
				'<tr>' +
				'<th colspan="2"><strong>Header </strong><span data-edytor-mention="mention" data-mention-id="u1">@Ada</span></th>' +
				'<th>Score</th>' +
				'</tr>' +
				'<tr>' +
				'<th rowspan="2"><a href="https://edytor.dev">Group</a></th>' +
				'<td>Q1</td>' +
				'<td>10</td>' +
				'</tr>' +
				'<tr>' +
				'<td>Q2</td>' +
				'<td>20</td>' +
				'</tr>' +
				'</tbody></table>'
		);
	});

	it.each([
		['linkedom', linkedomParser],
		['jsdom', globalThis.DOMParser as unknown as HtmlParser]
	])(
		'fromHTML (%s) parses colspan & rowspan into canonical Model B and round-trips through toHTML',
		(_name, parser) => {
			const inputHtml =
				'<table><tbody>' +
				'<tr><th colspan="2">Title</th><th>Meta</th></tr>' +
				'<tr><td rowspan="2">Side</td><td colspan="2">Top</td></tr>' +
				'<tr><td>L</td><td>R</td></tr>' +
				'</tbody></table>';

			const doc = fromHTML(inputHtml, { DOMParser: parser });
			expect(doc.children).toHaveLength(1);
			const tbl = doc.children[0]!;
			expect(tbl.type).toBe('table');
			expect(tbl.data?.columns).toEqual([{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }]);
			expect(tbl.data?.headerRow).toBe(true);
			expect(tbl.children).toHaveLength(3);

			// Model B invariant: EVERY row has exactly 3 cells with canonical column IDs
			for (const row of tbl.children!) {
				expect(row.type).toBe('tableRow');
				expect(row.children).toHaveLength(3);
				expect(row.children!.map((c) => c.data?.column)).toEqual(['c1', 'c2', 'c3']);
			}

			// Verify anchor spans and empty covered slots
			const r0 = tbl.children![0]!.children!;
			const r1 = tbl.children![1]!.children!;
			const r2 = tbl.children![2]!.children!;
			expect(r0[0]!.data).toEqual({ column: 'c1', colspan: 2 });
			expect(r0[1]!.runs ?? []).toEqual([]);
			expect(r0[1]!.data).toEqual({ column: 'c2' });
			expect(r0[2]!.data).toEqual({ column: 'c3' });

			expect(r1[0]!.data).toEqual({ column: 'c1', rowspan: 2 });
			expect(r1[1]!.data).toEqual({ column: 'c2', colspan: 2 });
			expect(r1[2]!.runs ?? []).toEqual([]);
			expect(r1[2]!.data).toEqual({ column: 'c3' });

			expect(r2[0]!.runs ?? []).toEqual([]);
			expect(r2[0]!.data).toEqual({ column: 'c1' });
			expect(r2[1]!.runs).toEqual([{ text: 'L' }]);
			expect(r2[2]!.runs).toEqual([{ text: 'R' }]);

			// Round-trip: toHTML(fromHTML(inputHtml)) === inputHtml
			expect(toHTML(doc)).toBe(inputHtml);
		}
	);

	it('fromHTML round-trips headerColumn tables with colspans', () => {
		const html =
			'<table><tbody>' +
			'<tr><th>Row1</th><td colspan="2">Span1</td></tr>' +
			'<tr><th>Row2</th><td>A</td><td>B</td></tr>' +
			'</tbody></table>';
		const doc = fromHTML(html, { DOMParser: linkedomParser });
		expect(doc.children[0]!.data?.headerColumn).toBe(true);
		expect(toHTML(doc)).toBe(html);
	});

	it('fromHTML handles 2x2 spans and clamps excessive spans to table bounds', () => {
		const html =
			'<table><tr><td colspan="2" rowspan="2">Big</td><td>X</td></tr><tr><td>Y</td></tr></table>';
		const doc = fromHTML(html, { DOMParser: linkedomParser });
		const tbl = doc.children[0]!;
		expect(tbl.children).toHaveLength(2);
		expect(tbl.children![0]!.children).toHaveLength(3);
		expect(tbl.children![1]!.children).toHaveLength(3);
		expect(tbl.children![0]!.children![0]!.data).toEqual({ column: 'c1', colspan: 2, rowspan: 2 });
		expect(toHTML(doc)).toBe(
			'<table><tbody><tr><td colspan="2" rowspan="2">Big</td><td>X</td></tr><tr><td>Y</td></tr></tbody></table>'
		);

		// parseHtmlToBlocks clamps rowspan to actual <tr> count (no phantom rows) and preserves colspan
		const clampedSpecs = parseHtmlToBlocks(
			'<table><tr><td colspan="9" rowspan="9">One</td></tr></table>'
		);
		expect(clampedSpecs).toHaveLength(1);
		expect(clampedSpecs[0]!.children).toHaveLength(1);
		expect(clampedSpecs[0]!.children![0]!.children).toHaveLength(9);
		expect(clampedSpecs[0]!.children![0]!.children![0]!.data).toEqual({ colspan: 9 });
	});

	it('bounds hostile huge/Infinity colspan & rowspan in fromHTML and parseHtmlToBlocks (P0-1 / P1-3)', () => {
		const cases = [
			'<table><tr><td colspan="100000" rowspan="100000">Big</td></tr></table>',
			'<table><tr><td colspan="1000" rowspan="65534">SpecMax</td></tr></table>',
			'<table><tr><td colspan="Infinity" rowspan="Infinity">Inf</td><td>Next</td></tr></table>',
			'<table><tr><td colspan="3000000000" rowspan="3000000000">Int32</td></tr></table>',
			`<table>${'<tr><td colspan="2000" rowspan="2000">Many</td></tr>'.repeat(200)}</table>`
		];
		for (const html of cases) {
			const doc = fromHTML(html, { DOMParser: linkedomParser });
			const tbl = doc.children[0]!;
			expect(tbl.type).toBe('table');
			const totalFromHtml = (tbl.children ?? []).reduce((s, r) => s + (r.children?.length ?? 0), 0);
			expect(totalFromHtml).toBeGreaterThan(0);
			expect(totalFromHtml).toBeLessThanOrEqual(10_500);
			expect(tbl.children![0]!.children![0]!.runs?.[0]).toBeTruthy();

			const pasted = parseHtmlToBlocks(html);
			expect(pasted).toHaveLength(1);
			const totalPasted = (pasted[0]!.children ?? []).reduce(
				(s, r) => s + (r.children?.length ?? 0),
				0
			);
			expect(totalPasted).toBeGreaterThan(0);
			expect(totalPasted).toBeLessThanOrEqual(10_500);
		}
		// Infinity, hex, and scientific spans match HTML integer parsing without dropping sibling cells
		const infPasted = parseHtmlToBlocks(
			'<table><tr><td colspan="Infinity" rowspan="Infinity">Inf</td><td colspan="0x10">Hex</td><td colspan="1e3">Sci</td><td>Next</td></tr></table>'
		);
		expect(infPasted[0]!.children![0]!.children).toHaveLength(4);
		expect(infPasted[0]!.children![0]!.children![0]!.data).toBeUndefined();
		expect(infPasted[0]!.children![0]!.children![1]!.data).toBeUndefined();
		expect(infPasted[0]!.children![0]!.children![2]!.data).toBeUndefined();

		// Repeated-table amplification (P1-A): shared per-call 10,000-cell budget across all tables
		const repeated = (
			'<table>' +
			'<tr><td colspan="1000">x</td></tr>'.repeat(10) +
			'</table>'
		).repeat(50);
		const multiFromHtml = fromHTML(repeated, { DOMParser: linkedomParser });
		expect(multiFromHtml.children).toHaveLength(50);
		const totalMultiFromHtml = multiFromHtml.children.reduce(
			(sum, tbl) => sum + (tbl.children ?? []).reduce((s, r) => s + (r.children?.length ?? 0), 0),
			0
		);
		expect(totalMultiFromHtml).toBeLessThanOrEqual(11_000);
		expect(multiFromHtml.children[49]!.children![0]!.children![0]!.runs).toEqual([{ text: 'x' }]);

		const multiPasted = parseHtmlToBlocks(repeated);
		expect(multiPasted).toHaveLength(50);
		const totalMultiPasted = multiPasted.reduce(
			(sum, tbl) => sum + (tbl.children ?? []).reduce((s, r) => s + (r.children?.length ?? 0), 0),
			0
		);
		expect(totalMultiPasted).toBeLessThanOrEqual(11_000);
		expect(multiPasted[49]!.children![0]!.children![0]!.runs).toEqual([{ text: 'x' }]);
	});

	it('toHTML preserves table cell text when tableRow uses a string html form (P1-B)', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 't1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }], headerRow: true },
					children: [
						{
							id: 'r0',
							type: 'tableRow',
							children: [
								{ id: 'c00', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'H1' }] },
								{ id: 'c01', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'H2' }] }
							]
						},
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'c10',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2 },
									runs: [{ text: 'MergedBody' }]
								},
								{ id: 'c11', type: 'tableCell', data: { column: 'c2' }, runs: [] }
							]
						}
					]
				}
			]
		};
		const customKinds = {
			blocks: {
				...bundledForms.blocks,
				tableRow: { ...bundledForms.blocks.tableRow, html: 'tr' as const }
			}
		};
		const html = toHTML(doc, { kinds: customKinds });
		expect(html).toBe(
			'<table><tbody><tr><th>H1</th><th>H2</th></tr><tr><td colspan="2">MergedBody</td></tr></tbody></table>'
		);
	});

	it('toHTML preserves colored cells, colored rows, headers, marks, and custom atoms inside merged tables (P0-2)', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 't1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }], headerRow: true },
					children: [
						{
							id: 'r0',
							type: 'tableRow',
							data: { background: 'gray' },
							children: [
								{
									id: 'c00',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2, color: 'red' },
									runs: [{ text: 'Merged Header', marks: { bold: true } }]
								},
								{ id: 'c01', type: 'tableCell', data: { column: 'c2' }, runs: [] },
								{
									id: 'c02',
									type: 'tableCell',
									data: { column: 'c3', background: 'yellow' },
									runs: [{ text: 'Right' }]
								}
							]
						},
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'c10',
									type: 'tableCell',
									data: { column: 'c1', rowspan: 2, color: 'blue' },
									runs: [{ text: 'Tall' }]
								},
								{
									id: 'c11',
									type: 'tableCell',
									data: { column: 'c2', color: 'green' },
									runs: [{ text: 'Mid' }]
								},
								{
									id: 'c12',
									type: 'tableCell',
									data: { column: 'c3' },
									runs: [{ text: 'End' }]
								}
							]
						},
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 'c20', type: 'tableCell', data: { column: 'c1' }, runs: [] },
								{
									id: 'c21',
									type: 'tableCell',
									data: { column: 'c2', background: 'pink' },
									runs: [{ text: 'Bottom' }]
								},
								{ id: 'c22', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'Last' }] }
							]
						}
					]
				}
			]
		};

		const html = toHTML(doc);
		expect(html).toContain('<tr class="block-color-gray_background">');
		expect(html).toContain(
			'<th class="block-color-red" colspan="2"><strong>Merged Header</strong></th>'
		);
		expect(html).toContain('<th class="block-color-yellow_background">Right</th>');
		expect(html).toContain('<td class="block-color-blue" rowspan="2">Tall</td>');
		expect(html).toContain('<td class="block-color-green">Mid</td>');
		expect(html).toContain('<td class="block-color-pink_background">Bottom</td>');
		expect(html).toContain('<td>Last</td>');

		// Round-trip via fromHTML preserves every visible cell's text and spans
		const rt = fromHTML(html, { DOMParser: linkedomParser });
		const rows = rt.children[0]!.children!;
		expect(rows[0]!.children![0]!.runs).toEqual([{ text: 'Merged Header', marks: { bold: true } }]);
		expect(rows[0]!.children![0]!.data).toMatchObject({ colspan: 2 });
		expect(rows[0]!.children![2]!.runs).toEqual([{ text: 'Right' }]);
		expect(rows[1]!.children![0]!.runs).toEqual([{ text: 'Tall' }]);
		expect(rows[1]!.children![0]!.data).toMatchObject({ rowspan: 2 });
		expect(rows[1]!.children![1]!.runs).toEqual([{ text: 'Mid' }]);
		expect(rows[2]!.children![1]!.runs).toEqual([{ text: 'Bottom' }]);
		expect(rows[2]!.children![2]!.runs).toEqual([{ text: 'Last' }]);
	});

	it('Escape bubbles out of a merged table when not in a rectangular cell selection, and collapses when in one (P1-2)', () => {
		for (const backend of BACKENDS) {
			const ed = makeEditor(backend);
			try {
				const tid = seedTable(ed, 2, 3);
				selectBox(ed, tid, 0, 0, 0, 1);
				expect(mergeTableCells(ed)).toBe(true);

				// Caret at start, middle, and END of unmerged cell (1, 1) -> Escape MUST return false and NOT move caret
				const c11 = cellAt(ed.doc, tid, 1, 1);
				for (const off of [0, 2, ed.doc.lengthOf(c11)]) {
					ed.setSelection(caret(c11, off));
					expect(runKey(ed, 'escape')).toBe(false);
					expect(ed.selection).toEqual(caret(c11, off));
				}

				// Caret at start, middle, and END of merged anchor cell (0, 0) -> Escape MUST return false and NOT move caret
				const c00 = cellAt(ed.doc, tid, 0, 0);
				for (const off of [0, 3, ed.doc.lengthOf(c00)]) {
					ed.setSelection(caret(c00, off));
					expect(runKey(ed, 'escape')).toBe(false);
					expect(ed.selection).toEqual(caret(c00, off));
				}

				// Rectangular cell selection -> Escape MUST return true and collapse to first cell
				selectBox(ed, tid, 0, 0, 1, 1);
				expect(cellRect(ed)).not.toBeNull();
				expect(runKey(ed, 'escape')).toBe(true);
				expect(ed.selection).toEqual(caret(c00, 0));
			} finally {
				ed.destroy();
			}
		}
	});

	it('columns keyboard resize refuses non-positive column widths (P2-a)', async () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'cols1',
					type: 'columns',
					children: [
						{
							id: 'col0',
							type: 'column',
							data: { width: 20 },
							children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'A' }] }]
						},
						{
							id: 'col1',
							type: 'column',
							data: { width: 1 },
							children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'B' }] }]
						},
						{
							id: 'col2',
							type: 'column',
							data: { width: 1 },
							children: [{ id: 'p2', type: 'paragraph', runs: [{ text: 'C' }] }]
						}
					]
				}
			]
		};
		const ed = createEditor({
			backend: createLocalBackend({ initial }),
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			await Promise.resolve();
			const seps = host.querySelectorAll<HTMLElement>('[data-edytor-column-resize]');
			expect(seps.length).toBe(2);
			seps[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
			const ws = ['col0', 'col1', 'col2'].map((id) => Number(ed.doc.block(id)!.data.width));
			expect(ws.every((w) => w > 0)).toBe(true);
			expect(ws).toEqual([20, 1, 1]);
		} finally {
			view.destroy();
			ed.destroy();
			host.remove();
		}
	});

	it('typing in normal or anchor cells of a merged table skips full-table span DOM scans (P2-b)', () => {
		const ed = createEditor({
			backend: createLocalBackend({
				initial: { children: [{ id: 'p0', type: 'paragraph', runs: [] }] }
			}),
			plugins: [richTextPlugin(), tablePlugin()]
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			const tid = seedTable(ed, 4, 3);
			selectBox(ed, tid, 0, 0, 0, 1);
			expect(mergeTableCells(ed)).toBe(true);
			const gridSlot = host.querySelector<HTMLElement>('[data-edytor-table-grid]')!;
			expect(gridSlot.closest('[role="table"]')).toBeTruthy();
			expect(gridSlot.querySelectorAll('[role="row"]')).toHaveLength(4);
			expect(gridSlot.querySelector('[role="cell"]')?.getAttribute('aria-colspan')).toBe('2');
			const spy = vi.spyOn(gridSlot, 'querySelectorAll');

			// Typing in an uncovered non-anchor cell does NOT scan table cells
			const c22 = cellAt(ed.doc, tid, 2, 2);
			ed.setSelection(caret(c22, 0));
			insertText(ed, 'hello');
			expect(spy).not.toHaveBeenCalled();

			// Typing in the merged anchor cell itself also does NOT scan table cells
			const c00 = cellAt(ed.doc, tid, 0, 0);
			ed.setSelection(caret(c00, 0));
			insertText(ed, 'anchor');
			expect(spy).not.toHaveBeenCalled();

			// Typing into a covered cell (simulating concurrent CRDT edit) DOES re-scan & reveal it
			const c01 = cellAt(ed.doc, tid, 0, 1);
			ed.transact((tx) => tx.splice(c01, 0, 0, 'concurrent'));
			expect(spy).toHaveBeenCalled();
			const c01El = gridSlot.querySelector<HTMLElement>(`[data-edytor-block="${c01}"]`)!;
			expect(c01El.getAttribute('data-edytor-table-covered')).toBeNull();
		} finally {
			view.destroy();
			ed.destroy();
			host.remove();
		}
	});

	it('toMarkdown degrades merged tables gracefully into valid GFM tables without losing text', () => {
		const doc: JsonDoc = {
			children: [
				{
					id: 't1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }], headerRow: true },
					children: [
						{
							id: 'r0',
							type: 'tableRow',
							children: [
								{
									id: 'c00',
									type: 'tableCell',
									data: { column: 'c1', colspan: 2 },
									runs: [{ text: 'Merged', marks: { bold: true } }]
								},
								{ id: 'c01', type: 'tableCell', data: { column: 'c2' }, runs: [] },
								{ id: 'c02', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'Col3' }] }
							]
						},
						{
							id: 'r1',
							type: 'tableRow',
							children: [
								{
									id: 'c10',
									type: 'tableCell',
									data: { column: 'c1', rowspan: 2 },
									runs: [{ text: 'Line1\nLine2' }]
								},
								{ id: 'c11', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Mid' }] },
								{ id: 'c12', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'End' }] }
							]
						},
						{
							id: 'r2',
							type: 'tableRow',
							children: [
								{ id: 'c20', type: 'tableCell', data: { column: 'c1' }, runs: [] },
								{ id: 'c21', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Bot1' }] },
								{ id: 'c22', type: 'tableCell', data: { column: 'c3' }, runs: [{ text: 'Bot2' }] }
							]
						}
					]
				}
			]
		};

		const md = toMarkdown(doc);
		const lines = md.trim().split('\n');
		expect(lines).toEqual([
			'| **Merged** |  | Col3 |',
			'| --- | --- | --- |',
			'| Line1<br>Line2 | Mid | End |',
			'|  | Bot1 | Bot2 |'
		]);
	});
});

describe('v10.1.1 adversarial hardening regressions (Astra findings #1-#13)', () => {
	it('P0 #1: concurrent deletion of merged anchor row and column preserves all merged content (both ID orders)', () => {
		for (const ids of [
			{ c00: 'c00', c01: 'c01', c10: 'c10', c11: 'c11' },
			{ c00: 'z00', c01: 'z01', c10: 'a10', c11: 'a11' }
		]) {
			const initial: JsonDoc = {
				children: [
					{
						id: 'T1',
						type: 'table',
						data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
						children: [
							{
								id: 'R0',
								type: 'tableRow',
								children: [
									{
										id: ids.c00,
										type: 'tableCell',
										data: { column: 'c1' },
										runs: [{ text: 'Alpha' }]
									},
									{
										id: ids.c01,
										type: 'tableCell',
										data: { column: 'c2' },
										runs: [{ text: 'Beta' }]
									}
								]
							},
							{
								id: 'R1',
								type: 'tableRow',
								children: [
									{
										id: ids.c10,
										type: 'tableCell',
										data: { column: 'c1' },
										runs: [{ text: 'Gamma' }]
									},
									{
										id: ids.c11,
										type: 'tableCell',
										data: { column: 'c2' },
										runs: [{ text: 'Delta' }]
									}
								]
							}
						]
					}
				]
			};
			const bA = createCrdtBackend({ initial });
			const bB = createCrdtBackend({ initial });
			const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
			const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
			try {
				selectBox(eA, 'T1', 0, 0, 1, 1);
				expect(mergeTableCells(eA)).toBe(true);
				bB.applyUpdate(bA.encodeState(), 'remote');
				bA.applyUpdate(bB.encodeState(), 'remote');

				// Concurrent anchor row delete on A and anchor column delete on B
				expect(deleteTableRow(eA, 'R0')).toBe(true);
				expect(deleteTableColumn(eB, 'T1', 0)).toBe(true);

				const sA = bA.encodeState();
				const sB = bB.encodeState();
				bA.applyUpdate(sB, 'remote');
				bB.applyUpdate(sA, 'remote');

				normalizeTable(eA, 'T1');
				bB.applyUpdate(bA.encodeState(), 'remote');
				normalizeTable(eB, 'T1');
				bA.applyUpdate(bB.encodeState(), 'remote');

				const rowsA = eA.doc.children('T1');
				const rowsB = eB.doc.children('T1');
				expect(rowsA).toHaveLength(1);
				expect(rowsB).toHaveLength(1);
				const cellsA = eA.doc.children(rowsA[0]!);
				const cellsB = eB.doc.children(rowsB[0]!);
				expect(cellsA).toHaveLength(1);
				expect(cellsB).toHaveLength(1);
				expect(cellsA[0]).toBe(cellsB[0]);
				const txt = eA.doc.textOf(cellsA[0]!);
				expect(eB.doc.textOf(cellsB[0]!)).toBe(txt);
				for (const tok of ['Alpha', 'Beta', 'Gamma', 'Delta']) expect(txt).toContain(tok);
			} finally {
				eA.destroy();
				eB.destroy();
				bA.destroy();
				bB.destroy();
			}
		}
	});

	it('P1 #4: identical concurrent merges never duplicate covered cell content', () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'A', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'Alpha' }] },
								{ id: 'B', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Beta' }] }
							]
						}
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			selectBox(eA, 'T1', 0, 0, 0, 1);
			selectBox(eB, 'T1', 0, 0, 0, 1);
			expect(mergeTableCells(eA)).toBe(true);
			expect(mergeTableCells(eB)).toBe(true);

			const sA = bA.encodeState();
			const sB = bB.encodeState();
			bA.applyUpdate(sB, 'remote');
			bB.applyUpdate(sA, 'remote');
			normalizeTable(eA, 'T1');
			bB.applyUpdate(bA.encodeState(), 'remote');

			const txtA = eA.doc.textOf(cellAt(eA.doc, 'T1', 0, 0));
			const txtB = eB.doc.textOf(cellAt(eB.doc, 'T1', 0, 0));
			expect(txtA).toBe(txtB);
			expect(txtA.match(/Alpha/g)).toHaveLength(1);
			expect(txtA.match(/Beta/g)).toHaveLength(1);
		} finally {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}
	});

	it('P1 #5: remote merge redirects local caret out of newly covered cell', () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'A', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'First' }] },
								{ id: 'B', type: 'tableCell', data: { column: 'c2' }, runs: [] }
							]
						}
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			// Peer B places caret inside empty cell B
			eB.setSelection(caret('B', 0));
			expect(isRange(eB.selection) && eB.selection.anchor.block).toBe('B');

			// Peer A merges A + B and syncs to B
			selectBox(eA, 'T1', 0, 0, 0, 1);
			expect(mergeTableCells(eA)).toBe(true);
			bB.applyUpdate(bA.encodeState(), 'remote');

			// Peer B's caret must redirect to visible owner A, and typing appends to A without breaking merge
			expect(isRange(eB.selection) && eB.selection.anchor.block).toBe('A');
			insertText(eB, '!');
			expect(eB.doc.textOf('A')).toBe('!First');
			expect(eB.doc.textOf('B')).toBe('');
			expect(spanAt(eB.doc, 'T1', 0, 0)).toMatchObject({ cs: 2, rs: 1 });
		} finally {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}
	});

	it('P1 #6: non-cancelable beforeinput(historyUndo/Redo) paired with input executes once, standalone input still works', () => {
		const ed = createEditor({
			backend: createLocalBackend({
				initial: { children: [{ id: 'p0', type: 'paragraph', runs: [] }] }
			}),
			plugins: [richTextPlugin()]
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		try {
			ed.setSelection(caret('p0', 0));
			insertText(ed, 'X');
			ed.backend.stopCapturing();
			insertText(ed, 'Y');
			ed.backend.stopCapturing();
			expect(ed.doc.textOf('p0')).toBe('XY');

			// Paired non-cancelable beforeinput + input -> must undo ONCE to 'X'
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					bubbles: true,
					cancelable: false,
					inputType: 'historyUndo'
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'historyUndo' })
			);
			expect(ed.doc.textOf('p0')).toBe('X');

			// Paired non-cancelable beforeinput + input redo -> restores 'XY' once
			host.dispatchEvent(
				new InputEvent('beforeinput', {
					bubbles: true,
					cancelable: false,
					inputType: 'historyRedo'
				})
			);
			host.dispatchEvent(
				new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'historyRedo' })
			);
			expect(ed.doc.textOf('p0')).toBe('XY');

			// Standalone input(historyUndo) without beforeinput still undoes once
			host.dispatchEvent(
				new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'historyUndo' })
			);
			expect(ed.doc.textOf('p0')).toBe('X');
		} finally {
			view.destroy();
			ed.destroy();
			host.remove();
		}
	});

	it('P2 #11: ragged spanned HTML tables strictly honor the 10,000 materialized cell budget across both parsers', () => {
		// Row 0 has rowspan="100" colspan="100"; rows 1..99 each have 2 literal cells (102 cols * 100 rows = 10,200 if unbudgeted)
		const rows = [
			'<tr><td rowspan="100" colspan="100">A</td></tr>',
			...Array.from({ length: 99 }, (_, i) => `<tr><td>R${i}A</td><td>R${i}B</td></tr>`)
		].join('');
		const html = `<table>${rows}</table>`;

		const parsedBlocks = parseHtmlToBlocks(html);
		const tbl1 = parsedBlocks.find((b) => b.type === 'table')!;
		const total1 = (tbl1.children ?? []).reduce((n, r) => n + (r.children?.length ?? 0), 0);
		expect(total1).toBeLessThanOrEqual(10_000);

		const exportedDoc = fromHTML(html);
		const tbl2 = exportedDoc.children.find((b) => b.type === 'table')!;
		const total2 = (tbl2.children ?? []).reduce((n, r) => n + (r.children?.length ?? 0), 0);
		expect(total2).toBeLessThanOrEqual(10_000);
	});

	it('P2 #12: plain-text TSV clipboard serialization preserves covered tab slots and quotes multiline cells', () => {
		const ed = makeEditor('local');
		try {
			const tid = seedTable(ed, 2, 3);
			selectBox(ed, tid, 0, 0, 0, 1);
			expect(mergeTableCells(ed)).toBe(true);
			selectBox(ed, tid, 0, 0, 1, 2);
			const ser = serializeSelection(ed);
			expect(ser).not.toBeNull();
			expect(ser!.plain).toBe('"r0c0\nr0c1"\t\tr0c2\nr1c0\tr1c1\tr1c2');
		} finally {
			ed.destroy();
		}
	});

	it('P2 #13: fromHTML -> toHTML round-trip preserves multiple paragraphs and marks inside a table cell', () => {
		const doc = fromHTML(
			'<table><tr><td><p><strong>Alpha</strong></p><p>Beta</p></td><td>Single</td></tr></table>'
		);
		const tbl = doc.children.find((b) => b.type === 'table')!;
		const c0 = tbl.children![0]!.children![0]!;
		expect(c0.children).toBeUndefined();
		const out = toHTML(doc);
		expect(out).toContain('<strong>Alpha</strong>');
		expect(out).toContain('Beta');
		expect(out).toContain('Single');
	});

	it('Round-2 P0-1a: sparse merged content (empty anchor z00, text in c01, empty survivor a11) survives concurrent anchor row+col delete across peers and room', () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c0' }, { id: 'c1' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'z00', type: 'tableCell', data: { column: 'c0' }, runs: [] },
								{ id: 'c01', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'ONLY' }] }
							]
						},
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'a10', type: 'tableCell', data: { column: 'c0' }, runs: [] },
								{ id: 'a11', type: 'tableCell', data: { column: 'c1' }, runs: [] }
							]
						}
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			selectBox(eA, 'T1', 0, 0, 1, 1);
			expect(mergeTableCells(eA)).toBe(true);
			bB.applyUpdate(bA.encodeState(), 'remote');

			expect(deleteTableRow(eA, 'R0')).toBe(true);
			expect(deleteTableColumn(eB, 'T1', 0)).toBe(true);
			const sA = bA.encodeState(),
				sB = bB.encodeState();
			bA.applyUpdate(sB, 'remote');
			bB.applyUpdate(sA, 'remote');

			// Verify pre-normalize room parity AND post-normalize convergence
			const readRoom = (state: Uint8Array) => {
				const room = loadDocument(state, { actor: { id: 'r' }, semantics: defaultSemantics });
				try {
					room.sync();
					return JSON.stringify(room.facade.toJSON());
				} finally {
					room.destroy();
				}
			};
			expect(readRoom(bA.encodeState())).toContain('ONLY');
			normalizeTable(eA, 'T1');
			bB.applyUpdate(bA.encodeState(), 'remote');
			expect(eA.doc.textOf(cellAt(eA.doc, 'T1', 0, 0))).toBe('ONLY');
			expect(eB.doc.textOf(cellAt(eB.doc, 'T1', 0, 0))).toBe('ONLY');
			expect(readRoom(bA.encodeState())).toContain('ONLY');
		} finally {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}
	});

	it('Round-2 P0-1b: 3x3 concurrent adjacent row deletes (R0 & R1) AND col deletes (c0 & c1) preserve all merged content across peers and room', () => {
		const readRoomText = (state: Uint8Array) => {
			const room = loadDocument(state, { actor: { id: 'r' }, semantics: defaultSemantics });
			try {
				room.sync();
				return JSON.stringify(room.facade.toJSON());
			} finally {
				room.destroy();
			}
		};
		for (const rev of [false, true]) {
			const cid = (r: number, c: number) =>
				`${rev ? (r === 0 && c === 0 ? 'z' : 'a') : 'c'}${r}${c}`;
			const initial: JsonDoc = {
				children: [
					{
						id: 'T1',
						type: 'table',
						data: { columns: [{ id: 'c0' }, { id: 'c1' }, { id: 'c2' }] },
						children: [0, 1, 2].map((r) => ({
							id: `R${r}`,
							type: 'tableRow',
							children: [0, 1, 2].map((c) => ({
								id: cid(r, c),
								type: 'tableCell',
								data: { column: `c${c}` },
								runs: [{ text: `V${r}${c}` }]
							}))
						}))
					}
				]
			};
			for (const split of [false, true])
				for (const axis of ['row', 'col'] as const) {
					const bA = createCrdtBackend({ initial });
					const bB = createCrdtBackend({ initial });
					const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
					const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
					try {
						selectBox(eA, 'T1', 0, 0, 2, 2);
						expect(mergeTableCells(eA)).toBe(true);
						bB.applyUpdate(bA.encodeState(), 'remote');

						let splitState: Uint8Array | undefined;
						if (split) {
							const bC = createCrdtBackend({ initial });
							const eC = createEditor({ backend: bC, plugins: [richTextPlugin(), tablePlugin()] });
							try {
								bC.applyUpdate(bA.encodeState(), 'remote');
								eC.setSelection(caret(cid(0, 0), 0));
								expect(splitTableCell(eC)).toBe(true);
								eC.setSelection(caret(cellAt(eC.doc, 'T1', 2, 2), 0));
								insertText(eC, 'EXTRA');
								splitState = bC.encodeState();
							} finally {
								eC.destroy();
								bC.destroy();
							}
						}
						if (axis === 'row') {
							expect(deleteTableRow(eA, 'R0')).toBe(true);
							expect(deleteTableRow(eB, 'R1')).toBe(true);
						} else {
							expect(deleteTableColumn(eA, 'T1', 0)).toBe(true);
							expect(deleteTableColumn(eB, 'T1', 1)).toBe(true);
						}
						const sA = bA.encodeState(),
							sB = bB.encodeState();
						bA.applyUpdate(sB, 'remote');
						bB.applyUpdate(sA, 'remote');

						if (splitState) {
							bA.applyUpdate(splitState, 'remote');
							bB.applyUpdate(splitState, 'remote');
							expect(readRoomText(bA.encodeState())).toContain('EXTRA');
						}
						const preRoom = readRoomText(bA.encodeState());
						for (let r = 0; r < 3; r++)
							for (let c = 0; c < 3; c++) expect(preRoom).toContain(`V${r}${c}`);

						normalizeTable(eA, 'T1');
						bB.applyUpdate(bA.encodeState(), 'remote');
						const txtA = eA.doc
							.order()
							.map((id) => eA.doc.textOf(id))
							.join('\n');
						const txtB = eB.doc
							.order()
							.map((id) => eB.doc.textOf(id))
							.join('\n');
						expect(txtA).toBe(txtB);
						const postRoom = readRoomText(bA.encodeState());
						for (let r = 0; r < 3; r++)
							for (let c = 0; c < 3; c++) {
								expect(txtA).toContain(`V${r}${c}`);
								expect(postRoom).toContain(`V${r}${c}`);
							}
					} finally {
						eA.destroy();
						eB.destroy();
						bA.destroy();
						bB.destroy();
					}
				}
		}
	});

	it.each([true, false])(
		'drops only merge separators after concurrent row deletion (user newline %s)',
		(user) => {
			const a = makeEditor('crdt');
			const tid = seedTable(a, 2, 2);
			if (user)
				a.transact((tx) => {
					for (const id of gridOf(a.doc, tid)[0]!) tx.splice(id, 0, 4, '');
					tx.splice(cellAt(a.doc, tid, 1, 0), 0, 0, '\n');
				});
			const ba = a.backend as ReturnType<typeof createCrdtBackend>;
			const bb = createCrdtBackend();
			bb.applyUpdate(ba.encodeState(), 'remote');
			const b = createEditor({ backend: bb, plugins: [richTextPlugin(), tablePlugin()] });
			try {
				selectBox(a, tid, 0, 0, 1, 1);
				expect(mergeTableCells(a)).toBe(true);
				expect(deleteTableRow(b, b.doc.children(tid)[0]!)).toBe(true);
				const state = bb.encodeState();
				bb.applyUpdate(ba.encodeState(), 'remote');
				ba.applyUpdate(state, 'remote');
				for (const e of [a, b])
					for (const c of [0, 1])
						expect(e.doc.textOf(cellAt(e.doc, tid, 0, c))).toBe(
							(user && !c ? '\n' : '') + 'r1c' + c
						);
			} finally {
				a.destroy();
				b.destroy();
				bb.destroy();
			}
		}
	);
	it('Round-2 P0-1c: 3-peer concurrent del-row + del-col + split-and-edit preserves BOTH merged text and EXTRA across peers and room', () => {
		for (const ids of [
			['c00', 'c01', 'c10', 'c11'],
			['z00', 'a01', 'a10', 'a11']
		] as const) {
			const [id00, id01, id10, id11] = ids;
			const initial: JsonDoc = {
				children: [
					{
						id: 'T1',
						type: 'table',
						data: { columns: [{ id: 'c0' }, { id: 'c1' }] },
						children: [
							{
								id: 'R0',
								type: 'tableRow',
								children: [
									{
										id: id00,
										type: 'tableCell',
										data: { column: 'c0' },
										runs: [{ text: 'Alpha' }]
									},
									{ id: id01, type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'Beta' }] }
								]
							},
							{
								id: 'R1',
								type: 'tableRow',
								children: [
									{
										id: id10,
										type: 'tableCell',
										data: { column: 'c0' },
										runs: [{ text: 'Gamma' }]
									},
									{ id: id11, type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'Delta' }] }
								]
							}
						]
					}
				]
			};
			const bs = [0, 1, 2].map(() => createCrdtBackend({ initial }));
			const eds = bs.map((backend) =>
				createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] })
			);
			try {
				selectBox(eds[0]!, 'T1', 0, 0, 1, 1);
				expect(mergeTableCells(eds[0]!)).toBe(true);
				const mergedState = bs[0]!.encodeState();
				bs[1]!.applyUpdate(mergedState, 'remote');
				bs[2]!.applyUpdate(mergedState, 'remote');

				expect(deleteTableRow(eds[0]!, 'R0')).toBe(true);
				expect(deleteTableColumn(eds[1]!, 'T1', 0)).toBe(true);
				eds[2]!.setSelection(caret(id00, 0));
				expect(splitTableCell(eds[2]!)).toBe(true);
				const survCell = cellAt(eds[2]!.doc, 'T1', 1, 1);
				eds[2]!.setSelection(caret(survCell, 0));
				insertText(eds[2]!, 'EXTRA');

				const states = bs.map((b) => b.encodeState());
				for (let i = 0; i < 3; i++)
					for (let j = 0; j < 3; j++) if (i !== j) bs[i]!.applyUpdate(states[j]!, 'remote');

				const room = loadDocument(bs[0]!.encodeState(), {
					actor: { id: 'room' },
					semantics: defaultSemantics
				});
				try {
					room.sync();
					const roomJson = JSON.stringify(room.facade.toJSON());
					for (const tok of ['Alpha', 'Beta', 'Gamma', 'Delta', 'EXTRA'])
						expect(roomJson).toContain(tok);
				} finally {
					room.destroy();
				}

				const texts = eds.map((e) =>
					e.doc
						.order()
						.map((id) => e.doc.textOf(id))
						.join('\n')
				);
				expect(texts[0]).toBe(texts[1]);
				expect(texts[1]).toBe(texts[2]);
				for (const tok of ['Alpha', 'Beta', 'Gamma', 'Delta', 'EXTRA'])
					expect(texts[0]).toContain(tok);
			} finally {
				for (const e of eds) e.destroy();
				for (const b of bs) b.destroy();
			}
		}
	});

	it('Round-2 P1 #4: 2-peer and 3-peer identical concurrent merges emit a single newline separator and survive undo/redo', () => {
		const initial: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'A', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'Alpha' }] },
								{ id: 'B', type: 'tableCell', data: { column: 'c2' }, runs: [{ text: 'Beta' }] }
							]
						}
					]
				}
			]
		};
		const bs = [0, 1, 2].map(() => createCrdtBackend({ initial }));
		const eds = bs.map((backend) =>
			createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] })
		);
		try {
			for (const e of eds) {
				selectBox(e, 'T1', 0, 0, 0, 1);
				expect(mergeTableCells(e)).toBe(true);
				e.backend.stopCapturing();
			}
			const syncAll = () => {
				const ss = bs.map((b) => b.encodeState());
				for (let i = 0; i < 3; i++)
					for (let j = 0; j < 3; j++) if (i !== j) bs[i]!.applyUpdate(ss[j]!, 'remote');
			};
			syncAll();
			expect(eds[0]!.doc.textOf('A')).toBe('Alpha\nBeta');
			expect(eds[1]!.doc.textOf('A')).toBe('Alpha\nBeta');
			expect(eds[2]!.doc.textOf('A')).toBe('Alpha\nBeta');

			// Undo on peer 2 (winning claimer) and sync -> still single newline!
			eds[2]!.backend.undo();
			syncAll();
			expect(eds[0]!.doc.textOf('A')).toBe('Alpha\nBeta');
			expect(eds[2]!.doc.textOf('A')).toBe('Alpha\nBeta');

			// Redo on peer 2 -> still single newline and span restored!
			eds[2]!.backend.redo();
			syncAll();
			expect(eds[0]!.doc.textOf('A')).toBe('Alpha\nBeta');
			expect(eds[2]!.doc.textOf('A')).toBe('Alpha\nBeta');
			expect(spanAt(eds[0]!.doc, 'T1', 0, 0)).toMatchObject({ cs: 2, rs: 1 });
		} finally {
			for (const e of eds) e.destroy();
			for (const b of bs) b.destroy();
		}
	});

	it('Round-2 P1 #5: range anchored outside table redirects covered focus endpoint on remote merge and explicit setSelection', () => {
		const initial: JsonDoc = {
			children: [
				{ id: 'P', type: 'paragraph', runs: [{ text: 'outside' }] },
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'A', type: 'tableCell', data: { column: 'c1' }, runs: [{ text: 'First' }] },
								{ id: 'z11', type: 'tableCell', data: { column: 'c2' }, runs: [] }
							]
						}
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial });
		const bB = createCrdtBackend({ initial });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			eB.setSelection(rangeSelection(point('P', 2), point('z11', 0)));
			selectBox(eA, 'T1', 0, 0, 0, 1);
			expect(mergeTableCells(eA)).toBe(true);
			bB.applyUpdate(bA.encodeState(), 'remote');

			expect(isRange(eB.selection)).toBe(true);
			if (isRange(eB.selection)) {
				expect(eB.selection.anchor).toEqual({ block: 'P', offset: 2 });
				expect(eB.selection.focus).toEqual({ block: 'A', offset: 0 });
			}
			// Explicit setSelection targeting covered cell also redirects focus
			eB.setSelection(rangeSelection(point('P', 1), point('z11', 0)));
			expect(isRange(eB.selection) && eB.selection.focus.block).toBe('A');
		} finally {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}
	});

	it('Round-2 P1 #11: hostile colspan + 100 sibling cells + 100 rows AND 9x1000-cell shared budget never exceed 10,000 materialized cells', () => {
		const countAllCells = (
			blocks: readonly { type: string; children?: readonly any[] }[]
		): number => {
			let n = 0;
			for (const b of blocks) {
				if (b.type === 'tableCell') n++;
				if (b.children) n += countAllCells(b.children);
			}
			return n;
		};
		const edge =
			'<table><tr><td colspan="998">A</td><td rowspan="2">B</td></tr><tr><td colspan="998">C</td></tr></table>';
		for (const table of [parseHtmlToBlocks(edge)[0], fromHTML(edge).children[0]])
			expect(table?.children?.[0]?.children?.[998]?.data?.rowspan).toBe(2);
		const later =
			'<table><tr><td colspan="1000" rowspan="10">A</td></tr>' +
			'<tr><td>B</td></tr>'.repeat(9) +
			'</table><table><tr><td>Z</td></tr></table>';
		for (const tables of [parseHtmlToBlocks(later), fromHTML(later).children]) {
			expect(countAllCells(tables)).toBeLessThanOrEqual(10000);
			expect(JSON.stringify(tables[1])).toContain('Z');
		}
		// Case 1: 101 rows, row 0 has colspan="9999" + 100 ordinary cells, rows 1..100 have 1 cell each
		const hostile1 =
			'<table><tr><td colspan="9999">H</td>' +
			Array.from({ length: 100 }, (_, i) => `<td>C${i}</td>`).join('') +
			'</tr>' +
			Array.from({ length: 100 }, (_, i) => `<tr><td>R${i}</td></tr>`).join('') +
			'</table>';
		expect(countAllCells(parseHtmlToBlocks(hostile1))).toBeLessThanOrEqual(10_000);
		expect(countAllCells(fromHTML(hostile1).children)).toBeLessThanOrEqual(10_000);

		// Case 2: Nine 1,000-cell tables followed by a spanning cell + sibling
		const oneK =
			'<table>' +
			Array.from(
				{ length: 100 },
				() => '<tr>' + Array.from({ length: 10 }, () => '<td>x</td>').join('') + '</tr>'
			).join('') +
			'</table>';
		const hostile2 =
			Array.from({ length: 9 }, () => oneK).join('') +
			'<table><tr><td colspan="9999">S</td><td>T</td></tr></table>';
		expect(countAllCells(parseHtmlToBlocks(hostile2))).toBeLessThanOrEqual(10_000);
		expect(countAllCells(fromHTML(hostile2).children)).toBeLessThanOrEqual(10_000);
	});

	it('Round-2 P2-build: 400x10 CRDT table triggers 0 placement/redissolve passes on first-char insert & last-char delete, and clearing reversed-ID merge preserves span', () => {
		const initial400: JsonDoc = {
			children: [
				{
					id: 'T400',
					type: 'table',
					data: { columns: Array.from({ length: 10 }, (_, c) => ({ id: `c${c}` })) },
					children: Array.from({ length: 400 }, (_, r) => ({
						id: `R${r}`,
						type: 'tableRow',
						children: Array.from({ length: 10 }, (_, c) => ({
							id: `C_${r}_${c}`,
							type: 'tableCell',
							data: { column: `c${c}` },
							runs: []
						}))
					}))
				}
			]
		};
		const b = createCrdtBackend({ initial: initial400 });
		const ed = createEditor({ backend: b, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			// Warm up index & reset debug counters
			const rv = indexOf(b.ydoc as unknown as EngineDoc);
			ed.doc.order();
			rv.debug.reset();
			ed.setSelection(caret('C_0_0', 0));
			insertText(ed, 'a');
			ed.doc.order();
			expect(rv.debug.placements).toBe(0);
			ed.transact((tx) => tx.splice('C_0_0', 0, 1, ''));
			ed.doc.order();
			expect(rv.debug.placements).toBe(0);
		} finally {
			ed.destroy();
			b.destroy();
		}

		// Clearing a reversed-ID surviving merge keeps its span and caret inside the table
		const revInit: JsonDoc = {
			children: [
				{
					id: 'T1',
					type: 'table',
					data: { columns: [{ id: 'c0' }, { id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R0',
							type: 'tableRow',
							children: [
								{ id: 'z00', type: 'tableCell', data: { column: 'c0' }, runs: [{ text: 'X' }] },
								{ id: 'a01', type: 'tableCell', data: { column: 'c1' }, runs: [] },
								{ id: 'a02', type: 'tableCell', data: { column: 'c2' }, runs: [] }
							]
						},
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'a10', type: 'tableCell', data: { column: 'c0' }, runs: [] },
								{ id: 'a11', type: 'tableCell', data: { column: 'c1' }, runs: [] },
								{ id: 'a12', type: 'tableCell', data: { column: 'c2' }, runs: [] }
							]
						}
					]
				}
			]
		};
		const bA = createCrdtBackend({ initial: revInit });
		const bB = createCrdtBackend({ initial: revInit });
		const eA = createEditor({ backend: bA, plugins: [richTextPlugin(), tablePlugin()] });
		const eB = createEditor({ backend: bB, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			selectBox(eA, 'T1', 0, 0, 1, 2);
			expect(mergeTableCells(eA)).toBe(true);
			bB.applyUpdate(bA.encodeState(), 'remote');
			expect(deleteTableRow(eA, 'R0')).toBe(true);
			expect(deleteTableColumn(eB, 'T1', 0)).toBe(true);
			const sA = bA.encodeState(),
				sB = bB.encodeState();
			bA.applyUpdate(sB, 'remote');
			bB.applyUpdate(sA, 'remote');

			// z00 survives in R1 with colspan: 2; clearing z00 must keep z00, its colspan, and caret
			expect(eA.doc.block('z00')?.data.colspan).toBe(2);
			eA.setSelection(caret('z00', 1));
			eA.transact((tx) => tx.splice('z00', 0, 1, ''));
			expect(eA.doc.block('z00')?.data.colspan).toBe(2);
			expect(isRange(eA.selection) && eA.selection.anchor.block).toBe('z00');
		} finally {
			eA.destroy();
			eB.destroy();
			bA.destroy();
			bB.destroy();
		}
	});

	it('Round-2 P2 #12, #13, media: bare CR TSV quoting, nested list/tail/pre in td, and isolated URL per embed provider', () => {
		// P2 #12: bare CR is quoted in TSV
		const ed = makeEditor('local');
		try {
			const tid = seedTable(ed, 1, 2);
			const c0 = cellAt(ed.doc, tid, 0, 0);
			ed.transact((tx) => tx.splice(c0, 0, ed.doc.lengthOf(c0), 'g\rh'));
			selectBox(ed, tid, 0, 0, 0, 1);
			expect(serializeSelection(ed)!.plain).toBe('"g\rh"\tr0c1');
		} finally {
			ed.destroy();
		}

		// P2 #13: nested lists, trailing inline text, and pre whitespace inside <td>
		const doc1 = fromHTML('<table><tr><td><p>A</p><ul><li>B</li><li>C</li></ul></td></tr></table>');
		const cell1 = doc1.children[0]!.children![0]!.children![0]!;
		expect(cell1.runs?.map((r) => ('text' in r ? r.text : '')).join('')).toBe('A\nB\nC');

		const doc2 = fromHTML('<table><tr><td><p>A</p>tail</td></tr></table>');
		const cell2 = doc2.children[0]!.children![0]!.children![0]!;
		expect(cell2.runs?.map((r) => ('text' in r ? r.text : '')).join('')).toBe('A\ntail');

		const doc3 = fromHTML('<table><tr><td><p>A</p><pre>  x  \n  y</pre></td></tr></table>');
		const cell3 = doc3.children[0]!.children![0]!.children![0]!;
		expect(cell3.runs?.map((r) => ('text' in r ? r.text : '')).join('')).toBe('A\n  x  \n  y');

		// P2 media: mutating URL in first provider does not leak to second provider
		let seenPath = '';
		const hit = embedSourceOf('https://example.com/original', [
			{
				name: 'mutator',
				embed: (u) => {
					u.pathname = '/mutated';
					return null;
				}
			},
			{
				name: 'reader',
				embed: (u) => {
					seenPath = u.pathname;
					return `https://player.example.org${u.pathname}`;
				}
			}
		]);
		expect(seenPath).toBe('/original');
		expect(hit?.src).toBe('https://player.example.org/original');
	});

	it('nested merge + split + delete clears absorbed span metadata so surviving cells stay 1x1 (Neon P1-2)', () => {
		for (const kind of ['local', 'crdt'] as const) {
			// 1x3 horizontal nested merge: merge(c1,c2) -> merge(c0,c1) -> split(c0) -> delete col 0
			{
				const backend = kind === 'crdt' ? createCrdtBackend() : undefined;
				const ed = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
				try {
					const tid = seedTable(ed, 1, 3);
					selectBox(ed, tid, 0, 1, 0, 2);
					expect(mergeTableCells(ed)).toBe(true);
					selectBox(ed, tid, 0, 0, 0, 1);
					expect(mergeTableCells(ed)).toBe(true);
					ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
					expect(splitTableCell(ed)).toBe(true);
					expect(deleteTableColumn(ed, tid, 0)).toBe(true);
					const row = ed.doc.children(tid)[0]!;
					const cells = ed.doc.children(row);
					expect(cells).toHaveLength(2);
					for (const cid of cells) {
						const d = ed.doc.block(cid)?.data;
						expect(d?.colspan ?? 1).toBe(1);
						expect(d?.rowspan ?? 1).toBe(1);
					}
				} finally {
					ed.destroy();
					backend?.destroy();
				}
			}
			// 2x2 nested merge: merge(b0,b1) -> merge(a0,a1,b0) -> split(a0) -> delete row 0
			{
				const backend = kind === 'crdt' ? createCrdtBackend() : undefined;
				const ed = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
				try {
					const tid = seedTable(ed, 2, 2);
					selectBox(ed, tid, 1, 0, 1, 1);
					expect(mergeTableCells(ed)).toBe(true);
					selectBox(ed, tid, 0, 0, 1, 1);
					expect(mergeTableCells(ed)).toBe(true);
					ed.setSelection(caret(cellAt(ed.doc, tid, 0, 0), 0));
					expect(splitTableCell(ed)).toBe(true);
					expect(deleteTableRow(ed, ed.doc.children(tid)[0]!)).toBe(true);
					const row = ed.doc.children(tid)[0]!;
					const cells = ed.doc.children(row);
					expect(cells).toHaveLength(2);
					for (const cid of cells) {
						const d = ed.doc.block(cid)?.data;
						expect(d?.colspan ?? 1).toBe(1);
						expect(d?.rowspan ?? 1).toBe(1);
					}
				} finally {
					ed.destroy();
					backend?.destroy();
				}
			}
		}
	});
});
