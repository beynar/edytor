import { blocksSelection, caret } from '../../../lib/core/selection.js';
import { insertText } from '../../../lib/commands/text.js';
/**
 * Phase 0 (9.1.1) P0 regression tests:
 * 1. v9 table with numeric `data.columns` widths (`[120, 200]`) survives room `toJSON()`,
 *    `cutDocument` (re-seed), and `restoreDocument`.
 * 2. Unmigrated v8 `{ id }` table after v9 `addTableRow` / `addTableColumn` (producing
 *    unlabelled cells and mixed `[{ id }, { id }, 120]`) preserves every row and column
 *    across room `toJSON()`, `cutDocument`, and `restoreDocument`.
 * 3. v9 `code` blocks (plain text runs, no `codeLine` children) survive `cutDocument` and
 *    `restoreDocument`.
 */
import { describe, expect, it } from 'vitest';
import { createEditor } from '../../../lib/core/editor.js';
import { createCrdtBackend } from '../../../lib/crdt/v9/backend.js';
import {
	addTableColumn,
	addTableRow,
	deleteTableColumn,
	insertTable,
	mergeTableCells,
	moveTableColumn,
	setTableColumnWidths,
	tablePlugin
} from '../../../lib/plugins/table.js';
import { fromMarkdown, textToBlocks } from '../../../lib/export/index.js';
import { codePlugin } from '../../../lib/plugins/code.js';
import { richTextPlugin } from '../../../lib/plugins/richText.js';
import { Y } from '../../../lib/crdt/engine.js';
import {
	bindCrdt,
	createDocument,
	defaultSemantics,
	loadDocument,
	tableBlock
} from '../../../lib/crdt/index.js';
import type { EdytorDocument } from '../../../lib/crdt/document.js';
import { cutDocument, type Replica } from '../../../lib/crdt/reseed.js';
import type { JSONBlock, JSONDoc } from '../../../lib/utils/json.js';

const crdt = bindCrdt(Y);

const asReplica = (d: EdytorDocument): Replica => ({
	doc: d.doc as never,
	facade: d.facade as never
});

const collectTexts = (json: JSONDoc): string[] => {
	const out: string[] = [];
	const visit = (b: JSONBlock) => {
		const txt = (b.content ?? []).map((c) => ('text' in c ? c.text : '')).join('');
		if (txt) out.push(txt);
		for (const c of b.children ?? []) visit(c);
	};
	for (const b of json.children) visit(b);
	return out;
};

const findByType = (json: JSONDoc, type: string): JSONBlock[] => {
	const out: JSONBlock[] = [];
	const visit = (b: JSONBlock) => {
		if (b.type === type) out.push(b);
		for (const c of b.children ?? []) visit(c);
	};
	for (const b of json.children) visit(b);
	return out;
};

let seedSeq = 0;
const makeSeed = (json: JSONDoc) => {
	const d = createDocument({ value: json, actor: { id: 'room' }, semantics: defaultSemantics });
	d.doc.clientID = 9100 + 10 * seedSeq++;
	return asReplica(d);
};

describe('Phase 0 (9.1.1): v9 table and code preservation across room JSON, re-seed, and restore', () => {
	it('keeps a marked merged-cell append through re-seed and restore without exposing a backing cell', () => {
		const backend = createCrdtBackend({
			initial: { children: [{ id: 'p', type: 'paragraph', runs: [] }] }
		});
		const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
		try {
			const t = insertTable(editor, 1, 2)!;
			const ids = editor.doc.children(editor.doc.children(t)[0]!);
			const a = ids[0]!,
				b = ids[1]!;
			editor.transact((tx) => {
				tx.splice(a, 0, 0, 'A');
				tx.splice(b, 0, 0, 'B', { bold: true });
			});
			editor.setSelection(blocksSelection(ids));
			expect(mergeTableCells(editor)).toBe(true);
			editor.setSelection(caret(a, editor.doc.lengthOf(a)));
			expect(insertText(editor, 'x')).toBe(true);
			expect(insertText(editor, 'y')).toBe(true);
			expect(editor.doc.textOf(a)).toBe('A\nBxy');
			expect(editor.doc.marksAt({ block: a, offset: 5 }).bold).toBe(true);
			const room = loadDocument(backend.encodeState(), {
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			const target = createDocument({
				value: { children: [{ id: 'p0', type: 'paragraph', content: [] }] },
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			try {
				const json = room.toJSON();
				const { document: epoch } = cutDocument(asReplica(room), makeSeed);
				target.doc.transact(() => crdt.doc.restoreTo(target.doc, target.facade, json));
				for (const value of [json, epoch.facade.toJSON(), target.toJSON()]) {
					const cells = findByType(value, 'tableCell');
					expect(cells).toHaveLength(2);
					expect(collectTexts(value)).toEqual(['A\nBxy']);
					expect(cells[0]!.content?.at(-1)).toMatchObject({ marks: { bold: true } });
				}
			} finally {
				target.destroy();
				room.destroy();
			}
		} finally {
			editor.destroy();
			backend.destroy();
		}
	});
	it('preserves a v9 table with numeric data.columns widths across room toJSON, cutDocument, and restoreDocument', () => {
		const backend = createCrdtBackend({
			initial: { children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'intro' }] }] }
		});
		const editor = createEditor({
			backend,
			plugins: [richTextPlugin(), tablePlugin()]
		});

		const tableId = insertTable(editor, 2, 2)!;
		const rows = editor.doc.children(tableId);
		const cells = rows.flatMap((r) => editor.doc.children(r));
		editor.transact((tx) => {
			tx.splice(cells[0]!, 0, 0, 'A1');
			tx.splice(cells[1]!, 0, 0, 'B1');
			tx.splice(cells[2]!, 0, 0, 'A2');
			tx.splice(cells[3]!, 0, 0, 'B2');
		});
		// Resizing columns writes numeric widths `[180, 220]` into `data.columns`
		expect(setTableColumnWidths(editor, tableId, [180, 220])).toBe(true);

		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();

		// 1. Room JSON preserves the table and all 4 cell values
		const roomJson = roomDoc.toJSON();
		expect(findByType(roomJson, 'table')).toHaveLength(1);
		expect(findByType(roomJson, 'tableRow')).toHaveLength(2);
		expect(findByType(roomJson, 'tableCell')).toHaveLength(4);
		expect(collectTexts(roomJson)).toEqual(['intro', 'A1', 'B1', 'A2', 'B2']);

		// 2. Re-seed cut (`cutDocument`) preserves the table and all 4 cell values
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		const epochJson = epoch.facade.toJSON();
		expect(findByType(epochJson, 'table')).toHaveLength(1);
		expect(collectTexts(epochJson)).toEqual(['intro', 'A1', 'B1', 'A2', 'B2']);

		// 3. Version restore (`restoreTo`) back to roomJson after clearing preserves the table
		const target = createDocument({
			value: { children: [{ id: 'p0', type: 'paragraph', content: [{ text: 'wiped' }] }] },
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		target.doc.transact(() => crdt.doc.restoreTo(target.doc, target.facade, roomJson));
		const restoredJson = target.toJSON();
		expect(findByType(restoredJson, 'table')).toHaveLength(1);
		expect(collectTexts(restoredJson)).toEqual(['intro', 'A1', 'B1', 'A2', 'B2']);

		target.destroy();
		roomDoc.destroy();
		editor.destroy();
	});

	it('preserves unlabelled rows and columns added by v9 to an unmigrated v8 {id} table across room toJSON, cutDocument, and restoreDocument', () => {
		// Seed a v8 table with `{ id }` columns and labelled cells
		const v8SeedDoc = createDocument({
			value: {
				children: [
					{ id: 'p0', type: 'paragraph', content: [{ text: 'header' }] },
					{
						...tableBlock({
							cells: [
								['R1C1', 'R1C2'],
								['R2C1', 'R2C2']
							],
							widths: [140, 160]
						}),
						id: 'T1'
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});

		// Load that unmigrated v8 doc directly into a v9 client backend
		const backend = createCrdtBackend();
		backend.applyUpdate(v8SeedDoc.encode(), 'remote');
		const editor = createEditor({
			backend,
			plugins: [richTextPlugin(), tablePlugin()]
		});

		// v9 client adds a row (unlabelled cells) AND a column (unlabelled cells + numeric 120 in data.columns)
		const newRowId = addTableRow(editor, 'T1')!;
		const newRowCells = editor.doc.children(newRowId);
		editor.transact((tx) => {
			tx.splice(newRowCells[0]!, 0, 0, 'R3C1');
			tx.splice(newRowCells[1]!, 0, 0, 'R3C2');
		});
		expect(addTableColumn(editor, 'T1')).toHaveLength(3);
		const allRows = editor.doc.children('T1');
		editor.transact((tx) => {
			for (let i = 0; i < allRows.length; i++) {
				const lastCell = tx.doc.children(allRows[i]!).at(-1)!;
				tx.splice(lastCell, 0, 0, `R${i + 1}C3`);
			}
		});

		// Sync into a room-style facade with defaultSemantics
		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();

		const expectedTexts = [
			'header',
			'R1C1',
			'R1C2',
			'R1C3',
			'R2C1',
			'R2C2',
			'R2C3',
			'R3C1',
			'R3C2',
			'R3C3'
		];

		// 1. Room JSON must keep ALL 3 rows and ALL 9 cells (no unlabelled cell hidden!)
		const roomJson = roomDoc.toJSON();
		expect(findByType(roomJson, 'table')).toHaveLength(1);
		expect(findByType(roomJson, 'tableRow')).toHaveLength(3);
		expect(findByType(roomJson, 'tableCell')).toHaveLength(9);
		expect(collectTexts(roomJson)).toEqual(expectedTexts);

		// 2. Re-seed cut (`cutDocument`) preserves all 3 rows and all 9 cells
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		const epochJson = epoch.facade.toJSON();
		expect(findByType(epochJson, 'tableRow')).toHaveLength(3);
		expect(findByType(epochJson, 'tableCell')).toHaveLength(9);
		expect(collectTexts(epochJson)).toEqual(expectedTexts);

		// 3. Version restore (`restoreTo`) preserves all 3 rows and all 9 cells
		const target = createDocument({
			value: { children: [{ id: 'p0', type: 'paragraph', content: [{ text: 'wiped' }] }] },
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		target.doc.transact(() => crdt.doc.restoreTo(target.doc, target.facade, roomJson));
		const restoredJson = target.toJSON();
		expect(findByType(restoredJson, 'tableRow')).toHaveLength(3);
		expect(findByType(restoredJson, 'tableCell')).toHaveLength(9);
		expect(collectTexts(restoredJson)).toEqual(expectedTexts);

		target.destroy();
		roomDoc.destroy();
		editor.destroy();
		v8SeedDoc.destroy();
	});

	it('preserves v9 code blocks across cutDocument and restoreDocument', () => {
		const backend = createCrdtBackend({
			initial: {
				children: [
					{
						id: 'c1',
						type: 'code',
						data: { language: 'typescript' },
						runs: [{ text: 'const x = 1;\nexport default x;' }]
					}
				]
			}
		});
		const editor = createEditor({
			backend,
			plugins: [richTextPlugin(), codePlugin()]
		});

		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();

		// Re-seed cut (`cutDocument`) keeps code block & text intact for a v9 client loading the new epoch
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		const v9Reloaded = createCrdtBackend();
		v9Reloaded.applyUpdate(Y.encodeStateAsUpdate(epoch.doc as never), 'remote');
		expect(v9Reloaded.block('c1')?.type).toBe('code');
		expect(v9Reloaded.textOf('c1')).toBe('const x = 1;\nexport default x;');
		expect(v9Reloaded.block('c1')?.data.language).toBe('typescript');

		// Restore (`restoreTo`) keeps code block & text intact
		const roomJson = roomDoc.toJSON();
		const target = createDocument({
			value: { children: [{ id: 'p0', type: 'paragraph', content: [{ text: 'before' }] }] },
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		target.doc.transact(() => crdt.doc.restoreTo(target.doc, target.facade, roomJson));
		const v9Restored = createCrdtBackend();
		v9Restored.applyUpdate(target.encode(), 'remote');
		expect(v9Restored.block('c1')?.type).toBe('code');
		expect(v9Restored.textOf('c1')).toBe('const x = 1;\nexport default x;');

		v9Restored.destroy();
		v9Reloaded.destroy();
		target.destroy();
		roomDoc.destroy();
		editor.destroy();
	});

	it('P1-1: preserves placement order across 60 added unlabelled rows (no base-36 id swap on re-seed)', () => {
		const v8SeedDoc = createDocument({
			value: {
				children: [
					{
						...tableBlock({
							cells: [['H1', 'H2']],
							widths: [140, 160]
						}),
						id: 'T1'
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});
		const backend = createCrdtBackend();
		backend.applyUpdate(v8SeedDoc.encode(), 'remote');
		const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });

		const expectedRows: string[][] = [['H1', 'H2']];
		// Explicit unlabelled row whose block ids sort opposite to placement order ('c10' < 'cz'):
		// without placement-rank tie-breaking (`LAST_CELL + rank`), `bySlot` swaps them on re-seed.
		backend.commit([
			{
				op: 'insert',
				parent: 'T1',
				index: 1,
				blocks: [
					{
						id: 'r-rev',
						type: 'tableRow',
						children: [
							{ id: 'cz', type: 'tableCell', runs: [{ text: 'FIRST' }] },
							{ id: 'c10', type: 'tableCell', runs: [{ text: 'SECOND' }] }
						]
					}
				]
			}
		]);
		expectedRows.push(['FIRST', 'SECOND']);
		for (let i = 1; i <= 60; i++) {
			const rowId = addTableRow(editor, 'T1')!;
			const cells = editor.doc.children(rowId);
			editor.transact((tx) => {
				tx.splice(cells[0]!, 0, 0, `L${i}`);
				tx.splice(cells[1]!, 0, 0, `R${i}`);
			});
			expectedRows.push([`L${i}`, `R${i}`]);
		}

		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		const rowsAfter = findByType(epoch.facade.toJSON(), 'tableRow').map((r) =>
			(r.children ?? []).map((c) =>
				(c.content ?? []).map((t) => ('text' in t ? t.text : '')).join('')
			)
		);
		expect(rowsAfter).toEqual(expectedRows);

		roomDoc.destroy();
		editor.destroy();
		v8SeedDoc.destroy();
	});

	it('P1-1/P1-2: fromMarkdown {id} table survives middle column insert, re-seed, and delete without scrambling or dropping columns', () => {
		const md = '| A | B |\n| --- | --- |\n| A2 | B2 |';
		const mdDoc = fromMarkdown(md);
		// Test both canonical v9 JsonDoc directly from fromMarkdown AND raw v8 {id} table from textToBlocks
		const variants = [
			() => {
				const backend = createCrdtBackend({ initial: mdDoc });
				return { backend, cleanup: () => {} };
			},
			() => {
				const seeded = createDocument({
					value: { children: textToBlocks(md) },
					actor: { id: 'seed' },
					semantics: defaultSemantics
				});
				const backend = createCrdtBackend();
				backend.applyUpdate(seeded.encode(), 'remote');
				return { backend, cleanup: () => seeded.destroy() };
			}
		];

		for (const init of variants) {
			const { backend, cleanup } = init();
			const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });
			const tableId = editor.doc
				.children(null)
				.find((id) => editor.doc.block(id)?.type === 'table')!;

			// Insert middle column at index 1 and fill cells
			const created = addTableColumn(editor, tableId, 1);
			expect(created).toHaveLength(2);
			editor.transact((tx) => {
				tx.splice(created[0]!, 0, 0, 'N1');
				tx.splice(created[1]!, 0, 0, 'N2');
			});
			// Add a third row
			const row3 = addTableRow(editor, tableId)!;
			const r3Cells = editor.doc.children(row3);
			editor.transact((tx) => {
				tx.splice(r3Cells[0]!, 0, 0, 'A3');
				tx.splice(r3Cells[1]!, 0, 0, 'N3');
				tx.splice(r3Cells[2]!, 0, 0, 'B3');
			});

			// Re-seed 1: middle column must stay at index 1 across all rows
			const room1 = loadDocument(backend.encodeState(), {
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			room1.sync();
			const { document: epoch1 } = cutDocument(asReplica(room1), makeSeed);
			expect(collectTexts(epoch1.facade.toJSON())).toEqual([
				'A',
				'N1',
				'B',
				'A2',
				'N2',
				'B2',
				'A3',
				'N3',
				'B3'
			]);

			// Reload v9 client from epoch1, delete middle column (index 1), then re-seed 2: column B must NOT vanish
			const backend2 = createCrdtBackend();
			backend2.applyUpdate(Y.encodeStateAsUpdate(epoch1.doc as never), 'remote');
			const editor2 = createEditor({
				backend: backend2,
				plugins: [richTextPlugin(), tablePlugin()]
			});
			const t2 = editor2.doc.children(null).find((id) => editor2.doc.block(id)?.type === 'table')!;
			expect(deleteTableColumn(editor2, t2, 1)).toBe(true);

			const room2 = loadDocument(backend2.encodeState(), {
				actor: { id: 'room' },
				semantics: defaultSemantics
			});
			room2.sync();
			const { document: epoch2 } = cutDocument(asReplica(room2), makeSeed);
			expect(collectTexts(epoch2.facade.toJSON())).toEqual(['A', 'B', 'A2', 'B2', 'A3', 'B3']);

			room2.destroy();
			editor2.destroy();
			room1.destroy();
			editor.destroy();
			cleanup();
		}
	});

	it('P1-1/P1-2: v8 reordered {id} columns + v9 moveTableColumn/deleteTableColumn preserves surviving cells across re-seed', () => {
		// Simulate a v8 table where column order in data.columns is ['c2', 'c1'] while cells sit in [c1, c2] placement order
		const v8SeedDoc = createDocument({
			value: {
				children: [
					{
						id: 'T1',
						type: 'table',
						data: {
							columns: [
								{ id: 'c2', width: 160 },
								{ id: 'c1', width: 140 }
							]
						},
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'a1',
										type: 'tableCell',
										data: { column: 'c1' },
										content: [{ text: 'A1' }]
									},
									{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'B1' }] }
								]
							},
							{
								id: 'r2',
								type: 'tableRow',
								children: [
									{
										id: 'a2',
										type: 'tableCell',
										data: { column: 'c1' },
										content: [{ text: 'A2' }]
									},
									{ id: 'b2', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'B2' }] }
								]
							}
						]
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});
		const backend = createCrdtBackend();
		backend.applyUpdate(v8SeedDoc.encode(), 'remote');
		const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });

		// With defaultSemantics active on v9 CrdtBackend, columns [c2, c1] display in column-id order (B, A).
		// Deleting column 0 deletes c2 (B1/B2); surviving column A1/A2 and the table must agree on client & re-seed!
		expect(editor.doc.children('r1').map((id) => editor.doc.textOf(id))).toEqual(['B1', 'A1']);
		expect(deleteTableColumn(editor, 'T1', 0)).toBe(true);
		expect(editor.doc.children('r1').map((id) => editor.doc.textOf(id))).toEqual(['A1']);
		expect(editor.doc.children('r2').map((id) => editor.doc.textOf(id))).toEqual(['A2']);
		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		expect(findByType(epoch.facade.toJSON(), 'table')).toHaveLength(1);
		expect(collectTexts(epoch.facade.toJSON())).toEqual(['A1', 'A2']);

		// Also verify moveTableColumn on a fresh {id} table with an added row keeps all rows aligned after re-seed
		const v8MoveDoc = createDocument({
			value: {
				children: [
					{
						...tableBlock({
							cells: [
								['A1', 'B1'],
								['A2', 'B2']
							],
							widths: [140, 160]
						}),
						id: 'T2'
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});
		const bMove = createCrdtBackend();
		bMove.applyUpdate(v8MoveDoc.encode(), 'remote');
		const edMove = createEditor({ backend: bMove, plugins: [richTextPlugin(), tablePlugin()] });
		const r3 = addTableRow(edMove, 'T2')!;
		const r3c = edMove.doc.children(r3);
		edMove.transact((tx) => {
			tx.splice(r3c[0]!, 0, 0, 'A3');
			tx.splice(r3c[1]!, 0, 0, 'B3');
		});
		expect(moveTableColumn(edMove, 'T2', 0, 2)).toBe(true);

		const roomMove = loadDocument(bMove.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomMove.sync();
		const { document: epochMove } = cutDocument(asReplica(roomMove), makeSeed);
		expect(collectTexts(epochMove.facade.toJSON())).toEqual(['B1', 'A1', 'B2', 'A2', 'B3', 'A3']);

		roomMove.destroy();
		edMove.destroy();
		v8MoveDoc.destroy();
		roomDoc.destroy();
		editor.destroy();
		v8SeedDoc.destroy();
	});

	it('preserves a pre-stored mixed [{id},{id},120] table with unlabelled middle cells in placement order across re-seed', () => {
		// Directly exercises `columnIds` mixed-array fallback (`!ids.every(Boolean)`):
		// reverting `every` -> `some` would move unlabelled middle cell M1/M2 to the end.
		const mixedDoc = createDocument({
			value: {
				children: [
					{
						id: 'TM',
						type: 'table',
						data: { columns: [{ id: 'c1', width: 140 }, { id: 'c2', width: 160 }, 120] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'a1',
										type: 'tableCell',
										data: { column: 'c1' },
										content: [{ text: 'A1' }]
									},
									{ id: 'm1', type: 'tableCell', content: [{ text: 'M1' }] },
									{ id: 'b1', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'B1' }] }
								]
							},
							{
								id: 'r2',
								type: 'tableRow',
								children: [
									{
										id: 'a2',
										type: 'tableCell',
										data: { column: 'c1' },
										content: [{ text: 'A2' }]
									},
									{ id: 'm2', type: 'tableCell', content: [{ text: 'M2' }] },
									{ id: 'b2', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'B2' }] }
								]
							}
						]
					}
				]
			},
			actor: { id: 'room' },
			semantics: defaultSemantics
		});

		expect(collectTexts(mixedDoc.toJSON())).toEqual(['A1', 'M1', 'B1', 'A2', 'M2', 'B2']);
		const { document: epoch } = cutDocument(asReplica(mixedDoc), makeSeed);
		expect(collectTexts(epoch.facade.toJSON())).toEqual(['A1', 'M1', 'B1', 'A2', 'M2', 'B2']);
		mixedDoc.destroy();
	});

	it('pads short data.columns before moveTableColumn/deleteTableColumn so a 1-col {id} table with wider rows never writes columns: []', () => {
		const v8OneCol = createDocument({
			value: {
				children: [
					{
						id: 'T1',
						type: 'table',
						data: { columns: [{ id: 'c1', width: 140 }] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{
										id: 'a1',
										type: 'tableCell',
										data: { column: 'c1' },
										content: [{ text: 'A1' }]
									},
									{ id: 'b1', type: 'tableCell', content: [{ text: 'B1' }] }
								]
							}
						]
					}
				]
			},
			actor: { id: 'seed' },
			semantics: defaultSemantics
		});
		const backend = createCrdtBackend();
		backend.applyUpdate(v8OneCol.encode(), 'remote');
		const editor = createEditor({ backend, plugins: [richTextPlugin(), tablePlugin()] });

		expect(moveTableColumn(editor, 'T1', 0, 2)).toBe(true);
		expect(deleteTableColumn(editor, 'T1', 0)).toBe(true);
		expect(editor.doc.block('T1')?.data.columns).toEqual([{ id: 'c1', width: 140 }]);

		const roomDoc = loadDocument(backend.encodeState(), {
			actor: { id: 'room' },
			semantics: defaultSemantics
		});
		roomDoc.sync();
		const { document: epoch } = cutDocument(asReplica(roomDoc), makeSeed);
		expect(findByType(epoch.facade.toJSON(), 'table')).toHaveLength(1);
		expect(collectTexts(epoch.facade.toJSON())).toEqual(['A1']);

		roomDoc.destroy();
		editor.destroy();
		v8OneCol.destroy();
	});
});
