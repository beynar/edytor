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
	insertTable,
	setTableColumnWidths,
	tablePlugin
} from '../../../lib/plugins/table.js';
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
});
