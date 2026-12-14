import { describe, expect, test, vi } from 'vitest';
import {
	addTableColumn,
	addTableRow,
	blocksSelection,
	caret,
	cellRect,
	codePlugin,
	createEditor,
	createLocalBackend,
	createView,
	deleteBackward,
	deleteForward,
	deleteTableColumn,
	insertAtom,
	insertTable,
	insertText,
	markdownShortcutsPlugin,
	mentionPlugin,
	moveTableColumn,
	parseHtmlToBlocks,
	pasteDataTransfer,
	pointToDom,
	rangeSelection,
	readDomText,
	richTextPlugin,
	serializeSelection,
	setBlockType,
	setMark,
	setTableColumnWidths,
	splitBlock,
	tableColumns,
	tablePlugin,
	toggleMark
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import { moveBlocksStep } from '../../lib/commands/blocks.js';
import { stepGrapheme, stepWord } from '../../lib/commands/text.js';
import { textDiff } from '../../lib/core/local.js';
import { unhangRange } from '../../lib/core/selection.js';
import { normalizeTable } from '../../lib/plugins/table.js';
import { getTriggerController } from '../../lib/plugins/triggers.js';
import type { AtomDef, Editor, JsonDoc } from '../../lib/core/types.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const makeDt = (plain = '', html = ''): DataTransfer => {
	const store = new Map<string, string>();
	if (plain) store.set('text/plain', plain);
	if (html) store.set('text/html', html);
	return {
		types: [...store.keys()],
		files: [] as unknown as FileList,
		getData: (k: string) => store.get(k) ?? '',
		setData: (k: string, v: string) => {
			store.set(k, v);
		}
	} as unknown as DataTransfer;
};

const dispatchKey = (
	host: HTMLElement,
	key: string,
	mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}
) => {
	const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
	host.dispatchEvent(ev);
	return ev;
};

const makeEditor = (
	makeBackend: () => ReturnType<typeof createLocalBackend>,
	initial?: JsonDoc
): Editor =>
	createEditor({
		backend: makeBackend(),
		plugins: [
			richTextPlugin(),
			codePlugin(),
			tablePlugin(),
			markdownShortcutsPlugin(),
			mentionPlugin({
				search: (q) =>
					[{ id: '1', label: 'Alice' }].filter((x) =>
						x.label.toLowerCase().includes(q.toLowerCase())
					)
			})
		],
		initial
	});

describe.each(backends)('ProseMirror & Slate parity (%s backend)', (backendName, makeBackend) => {
	test('unhangRange & hanging multi-block formatting/deletion/copy do not leak into trailing block', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'First' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second' }] }
			]
		});
		const raw = { start: { block: 'p1', offset: 0 }, end: { block: 'p2', offset: 0 } };
		expect(unhangRange(ed.doc, raw)).toEqual({
			start: { block: 'p1', offset: 0 },
			end: { block: 'p1', offset: 5 }
		});

		// Bold over hanging range formats p1 only, not p2
		ed.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p2', offset: 0 }));
		toggleMark(ed, 'bold');
		expect(ed.doc.block('p1')?.runs).toEqual([{ text: 'First', marks: { bold: true } }]);
		expect(ed.doc.block('p2')?.runs).toEqual([{ text: 'Second' }]);

		// Serialize hanging range copies only p1
		const copied = serializeSelection(ed)!;
		expect(copied.plain).toBe('First');
		ed.destroy();
	});

	test('history coalescing breaks on cursor jump, mixed insert/delete, and format/patch ops', () => {
		const ed = makeEditor(makeBackend, {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: '' }] }]
		});
		ed.setSelection(caret('p1', 0));
		insertText(ed, 'a');
		insertText(ed, 'b');
		insertText(ed, 'c');
		// Format in the middle should NOT coalesce with typing
		ed.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 3 }));
		toggleMark(ed, 'bold');
		expect(ed.doc.block('p1')?.runs).toEqual([{ text: 'abc', marks: { bold: true } }]);

		// 1st undo removes ONLY the bold format, preserving 'abc'
		ed.undo();
		expect(ed.doc.textOf('p1')).toBe('abc');
		expect(ed.doc.block('p1')?.runs).toEqual([{ text: 'abc' }]);

		// 2nd undo removes 'abc'
		ed.undo();
		expect(ed.doc.textOf('p1')).toBe('');

		// Cursor jump breaks coalescing
		ed.setSelection(caret('p1', 0));
		insertText(ed, 'xy');
		ed.setSelection(caret('p1', 0));
		insertText(ed, 'z');
		expect(ed.doc.textOf('p1')).toBe('zxy');
		ed.undo();
		expect(ed.doc.textOf('p1')).toBe('xy');
		ed.destroy();
	});

	test('sanitizeSel prevents range caret inside container or non-captioned void', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'd1', type: 'divider' },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }
			]
		});
		ed.setSelection(caret('d1', 0));
		expect(ed.selection).toEqual(caret('p1', 0));

		const tblId = insertTable(ed, 1, 1)!;
		ed.setSelection(caret(tblId, 0));
		expect(ed.selection?.kind === 'range' && ed.selection.anchor.block !== tblId).toBe(true);
		ed.destroy();
	});

	test('deleteRangeInTx inside table NEVER destroys tableCell blocks', () => {
		const ed = makeEditor(makeBackend, {
			children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'Before' }] }]
		});
		ed.setSelection(caret('p0', 6));
		const tblId = insertTable(ed, 2, 2)!;
		const [r0, r1] = ed.doc.children(tblId);
		const [c00, c01] = ed.doc.children(r0!);
		const [c10, c11] = ed.doc.children(r1!);
		ed.setSelection(caret(c00!, 0));
		insertText(ed, 'A');
		ed.setSelection(caret(c01!, 0));
		insertText(ed, 'B');
		ed.setSelection(caret(c10!, 0));
		insertText(ed, 'C');
		ed.setSelection(caret(c11!, 0));
		insertText(ed, 'D');

		// Cross-cell range delete clears contents but preserves all 4 cells and 2 rows
		ed.setSelection(rangeSelection({ block: c00!, offset: 0 }, { block: c11!, offset: 1 }));
		deleteBackward(ed);
		expect(ed.doc.children(tblId)).toEqual([r0, r1]);
		expect(ed.doc.children(r0!)).toEqual([c00, c01]);
		expect(ed.doc.children(r1!)).toEqual([c10, c11]);
		expect(ed.doc.textOf(c00!)).toBe('');
		expect(ed.doc.textOf(c01!)).toBe('');
		expect(ed.doc.textOf(c10!)).toBe('');
		expect(ed.doc.textOf(c11!)).toBe('');
		ed.destroy();
	});

	test('del.range.flat.head-empty: deleting from empty paragraph into heading preserves heading type', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [] },
				{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'Title' }] }
			]
		});
		ed.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'h1', offset: 2 }));
		deleteBackward(ed);
		expect(ed.doc.order()).toEqual(['h1']);
		expect(ed.doc.block('h1')?.type).toBe('heading');
		expect(ed.doc.block('h1')?.data.level).toBe(2);
		expect(ed.doc.textOf('h1')).toBe('tle');
		ed.destroy();
	});

	test('toggleMark works on blocksSelection (skipping code), mixed ranges, and ranges starting with inline atoms', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ atom: true, id: 'a1', type: 'mention', data: { id: '1', label: 'Alice' } },
						{ text: ' hello' }
					]
				},
				{ id: 'c1', type: 'code', runs: [{ text: 'const x = 1;' }] }
			]
		});

		// Selection starting with inline atom: toggle bold on then off cleanly
		ed.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 7 }));
		toggleMark(ed, 'bold');
		expect(ed.doc.marksAt({ block: 'p1', offset: 3 }).bold).toBe(true);
		toggleMark(ed, 'bold');
		expect(ed.doc.marksAt({ block: 'p1', offset: 3 }).bold).toBeUndefined();

		// blocksSelection formats p1 and skips code block c1
		ed.setSelection(blocksSelection(['p1', 'c1']));
		toggleMark(ed, 'italic');
		expect(ed.doc.marksAt({ block: 'p1', offset: 3 }).italic).toBe(true);
		expect(ed.doc.block('c1')?.runs).toEqual([{ text: 'const x = 1;' }]);
		ed.destroy();
	});

	test('splitBlock at offset 0 of heading, checked todo, and parent-with-children preserves type/data/children', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Title' }] },
				{ id: 't1', type: 'todo', data: { checked: true }, runs: [{ text: 'Done task' }] },
				{
					id: 'b1',
					type: 'bullet',
					runs: [{ text: 'Parent' }],
					children: [{ id: 'b1c', type: 'bullet', runs: [{ text: 'Child' }] }]
				}
			]
		});

		// Split at start of h1 inserts paragraph BEFORE h1, keeping h1 intact
		ed.setSelection(caret('h1', 0));
		splitBlock(ed);
		expect(ed.doc.block('h1')?.type).toBe('heading');
		expect(ed.doc.textOf('h1')).toBe('Title');
		expect(ed.doc.children(null)[0]).not.toBe('h1');
		expect(ed.doc.block(ed.doc.children(null)[0]!)?.type).toBe('paragraph');

		// Split at start of checked todo keeps checked: true on original todo
		ed.setSelection(caret('t1', 0));
		splitBlock(ed);
		expect(ed.doc.block('t1')?.data.checked).toBe(true);

		// Split at start of parent bullet keeps child attached to b1
		ed.setSelection(caret('b1', 0));
		splitBlock(ed);
		expect(ed.doc.children('b1')).toEqual(['b1c']);
		ed.destroy();
	});

	test('deleteBackward/Forward line & block units, adjacent void selection, and empty paragraph before code/heading', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'line1\nline2' }] },
				{ id: 'p2', type: 'paragraph', runs: [] },
				{ id: 'c1', type: 'code', runs: [{ text: 'let a = 1;' }] },
				{ id: 'd1', type: 'divider' },
				{ id: 'p3', type: 'paragraph', runs: [{ text: 'after' }] }
			]
		});

		// deleteBackward('line') deletes to start of current soft line
		ed.setSelection(caret('p1', 11));
		deleteBackward(ed, 'line');
		expect(ed.doc.textOf('p1')).toBe('line1\n');

		// deleteForward('line') deletes to end of current soft line
		ed.setSelection(caret('p1', 0));
		deleteForward(ed, 'line');
		expect(ed.doc.textOf('p1')).toBe('\n');

		// Delete on empty paragraph before code removes empty paragraph and lands in code
		ed.setSelection(caret('p2', 0));
		deleteForward(ed);
		expect(ed.doc.block('p2')).toBeUndefined();
		expect(ed.selection).toEqual(caret('c1', 0));

		// Backspace at start of p3 after divider removes divider cleanly
		ed.setSelection(caret('p3', 0));
		deleteBackward(ed);
		expect(ed.doc.block('d1')).toBeUndefined();
		expect(ed.selection).toEqual(caret('p3', 0));
		ed.destroy();
	});

	test('setBlockType resets old data and strips marks + promotes children when converting to code', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{
					id: 'h1',
					type: 'heading',
					data: { level: 2 },
					runs: [{ text: 'Bold', marks: { bold: true } }],
					children: [{ id: 'c1', type: 'paragraph', runs: [{ text: 'Child' }] }]
				}
			]
		});
		setBlockType(ed, 'h1', 'code');
		expect(ed.doc.block('h1')?.type).toBe('code');
		expect(ed.doc.block('h1')?.data.level).toBeUndefined();
		expect(ed.doc.block('h1')?.runs).toEqual([{ text: 'Bold' }]);
		expect(ed.doc.children('h1')).toEqual([]);
		expect(ed.doc.children(null)).toEqual(['h1', 'c1']);
		ed.destroy();
	});

	test('moveBlocksStep downward with non-contiguous blocks preserves unselected intermediates', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'a', type: 'paragraph', runs: [{ text: 'A' }] },
				{ id: 'b', type: 'paragraph', runs: [{ text: 'B' }] },
				{ id: 'c', type: 'paragraph', runs: [{ text: 'C' }] },
				{ id: 'd', type: 'paragraph', runs: [{ text: 'D' }] }
			]
		});
		expect(moveBlocksStep(ed, ['a', 'c'], 1)).toBe(true);
		// Both 'a' and 'c' move down 1 slot without dragging 'b'
		expect(ed.doc.children(null)).toEqual(['b', 'a', 'd', 'c']);
		expect(moveBlocksStep(ed, ['a', 'c'], -1)).toBe(true);
		expect(ed.doc.children(null)).toEqual(['a', 'b', 'c', 'd']);
		ed.destroy();
	});

	test('HTML paste: Google Docs wrapper, CSS marks, <br>, <hr>, <img>, bare <tr>, and table-into-table paste', () => {
		const parsed = parseHtmlToBlocks(
			'<b id="docs-internal-guid-123" style="font-weight:normal"><p><span style="font-weight:700;font-style:italic;text-decoration:underline line-through">Styled</span><br>Next</p><hr><img src="https://example.com/pic.png" alt="Pic"></b>'
		);
		expect(parsed.map((b) => b.type)).toEqual(['paragraph', 'divider', 'image']);
		expect(parsed[0]?.runs).toEqual([
			{ text: 'Styled', marks: { bold: true, italic: true, underline: true, strike: true } },
			{ text: '\nNext' }
		]);
		expect(parsed[2]?.data).toMatchObject({ src: 'https://example.com/pic.png', alt: 'Pic' });

		// Bare <tr> fragment wraps into a table
		const bareTable = parseHtmlToBlocks('<tr><td>X</td><td>Y</td></tr>');
		expect(bareTable[0]?.type).toBe('table');
		expect(bareTable[0]?.children?.[0]?.children?.length).toBe(2);

		// Paste HTML table into existing 2x2 table at (1, 1) auto-grows to 3x3!
		const ed = makeEditor(makeBackend, {
			children: [{ id: 'p0', type: 'paragraph', runs: [] }]
		});
		ed.setSelection(caret('p0', 0));
		const tblId = insertTable(ed, 2, 2)!;
		const r1 = ed.doc.children(tblId)[1]!;
		const c11 = ed.doc.children(r1)[1]!;
		ed.setSelection(caret(c11, 0));

		pasteDataTransfer(
			ed,
			makeDt(
				'1\t2\n3\t4',
				'<table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>'
			)
		);
		const rows = ed.doc.children(tblId);
		expect(rows).toHaveLength(3);
		expect(ed.doc.children(rows[0]!)).toHaveLength(3);
		expect(ed.doc.textOf(ed.doc.children(rows[1]!)[1]!)).toBe('1');
		expect(ed.doc.textOf(ed.doc.children(rows[1]!)[2]!)).toBe('2');
		expect(ed.doc.textOf(ed.doc.children(rows[2]!)[1]!)).toBe('3');
		expect(ed.doc.textOf(ed.doc.children(rows[2]!)[2]!)).toBe('4');

		// Serializing multi-cell table selection produces HTML <table> and TSV plain text
		ed.setSelection(
			rangeSelection(
				{ block: ed.doc.children(rows[1]!)[0]!, offset: 0 },
				{ block: ed.doc.children(rows[2]!)[2]!, offset: 1 }
			)
		);
		const out = serializeSelection(ed)!;
		expect(out.plain).toBe('\t1\t2\n\t3\t4');
		expect(out.html).toContain('<table>');
		expect(out.html).toContain('<td>1</td>');
		ed.destroy();
	});

	test('tablePlugin syncs data.columns, repositions caret on deleteTableColumn, normalizes ragged tables, and Shift+ArrowDown extends by column', () => {
		const ed = makeEditor(makeBackend, {
			children: [{ id: 'p0', type: 'paragraph', runs: [] }]
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);

		ed.setSelection(caret('p0', 0));
		const tblId = insertTable(ed, 2, 3)!;
		setTableColumnWidths(ed, tblId, [100, 200, 300]);

		addTableColumn(ed, tblId, 1);
		expect(tableColumns(ed.doc, tblId).map((c) => c.width)).toEqual([100, undefined, 200, 300]);

		moveTableColumn(ed, tblId, 0, 4);
		expect(tableColumns(ed.doc, tblId).map((c) => c.width)).toEqual([undefined, 200, 300, 100]);

		// Place caret in column 1 and delete column 1 -> caret lands in surviving adjacent cell of same row
		const r0 = ed.doc.children(tblId)[0]!;
		const r0CellsBefore = ed.doc.children(r0);
		ed.setSelection(caret(r0CellsBefore[1]!, 0));
		deleteTableColumn(ed, tblId, 1);
		expect(tableColumns(ed.doc, tblId).map((c) => c.width)).toEqual([undefined, 300, 100]);
		expect(ed.selection).toEqual(caret(r0CellsBefore[2]!, 0));

		// Shift+ArrowDown extends selection to rectangular multi-cell selection in same column
		const r1 = ed.doc.children(tblId)[1]!;
		const r1Col1 = ed.doc.children(r1)[1]!;
		dispatchKey(host, 'ArrowDown', { shiftKey: true });
		expect(ed.selection).toEqual(blocksSelection([r0CellsBefore[2]!, r1Col1]));
		expect(cellRect(ed)).toEqual({
			tableId: tblId,
			r0: 0,
			r1: 1,
			c0: 1,
			c1: 1,
			cellIds: [r0CellsBefore[2]!, r1Col1]
		});

		// Ragged table normalization pads missing cells (manual normalizeTable with auto-normalize disabled)
		const edManual = createEditor({
			backend: makeBackend(),
			plugins: [richTextPlugin(), tablePlugin({ normalize: false })],
			initial: { children: [{ id: 'p0', type: 'paragraph', runs: [] }] }
		});
		edManual.setSelection(caret('p0', 0));
		const manualTblId = insertTable(edManual, 2, 3)!;
		const raggedRow = addTableRow(edManual, manualTblId)!;
		edManual.transact((tx) => tx.remove([tx.doc.children(raggedRow)[0]!], false));
		expect(edManual.doc.children(raggedRow)).toHaveLength(2);
		expect(normalizeTable(edManual, manualTblId)).toBe(true);
		expect(edManual.doc.children(raggedRow)).toHaveLength(3);
		edManual.destroy();

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('richTextPlugin multi-block Tab/Shift+Tab is 1 atomic undo step; markdownShortcuts skips inline code & accepts 2. ; code Shift+Tab outdents; trigger works after atom', () => {
		const ed = makeEditor(makeBackend, {
			children: [
				{ id: 'b1', type: 'bullet', runs: [{ text: 'One' }] },
				{ id: 'b2', type: 'bullet', runs: [{ text: 'Two' }] },
				{ id: 'b3', type: 'bullet', runs: [{ text: 'Three' }] }
			]
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);

		ed.setSelection(rangeSelection({ block: 'b2', offset: 0 }, { block: 'b3', offset: 5 }));
		dispatchKey(host, 'Tab');
		expect(ed.doc.children('b1')).toEqual(['b2', 'b3']);
		// Single undo reverts BOTH b2 and b3!
		ed.undo();
		expect(ed.doc.children('b1')).toEqual([]);
		expect(ed.doc.children(null)).toEqual(['b1', 'b2', 'b3']);

		// Ordered list shortcut accepts any number `2. `
		const pNum = ed.transact((tx) => {
			const [id] = tx.insert(null, 3, [{ type: 'paragraph' }]);
			tx.select(caret(id!, 0));
			return id!;
		})!;
		for (const ch of '2. ') insertText(ed, ch);
		expect(ed.doc.block(pNum)?.type).toBe('ordered');

		// Inline markdown shortcuts do NOT fire inside inline code mark
		const pCode = ed.transact((tx) => {
			const [id] = tx.insert(null, 4, [{ type: 'paragraph' }]);
			tx.select(caret(id!, 0));
			return id!;
		})!;
		setMark(ed, 'code', true);
		for (const ch of '**raw**') insertText(ed, ch);
		expect(ed.doc.textOf(pCode)).toBe('**raw**');
		expect(ed.doc.marksAt({ block: pCode, offset: 3 }).bold).toBeUndefined();

		// Code block Shift+Tab outdents multi-line selection
		const codeId = ed.transact((tx) => {
			const [id] = tx.insert(null, 5, [{ type: 'code', runs: [{ text: '  line1\n  line2' }] }]);
			tx.select(rangeSelection({ block: id!, offset: 2 }, { block: id!, offset: 15 }));
			return id!;
		})!;
		dispatchKey(host, 'Tab', { shiftKey: true });
		expect(ed.doc.textOf(codeId)).toBe('line1\nline2');

		// Trigger `@` activates right after an inline atom (\uFFFC)
		const pTrig = ed.transact((tx) => {
			const [id] = tx.insert(null, 6, [{ type: 'paragraph' }]);
			tx.select(caret(id!, 0));
			return id!;
		})!;
		insertAtom(ed, { type: 'mention', data: { id: '1', label: 'Alice' } });
		insertText(ed, '@Al');
		const ctrl = getTriggerController(ed, '@');
		expect(ctrl?.open).toBe(true);
		expect(ctrl?.query).toBe('Al');
		expect(ed.doc.textOf(pTrig)).toBe('\uFFFC@Al');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	if (backendName === 'local') {
		test('local backend: historyLimit caps undo stack & textDiff preserves surrogate pairs & stepWord handles apostrophes', () => {
			expect(textDiff('a😀b', 'a😎b')).toMatchObject({ prefix: 1, del: 2, ins: '😎' });
			expect(stepWord("don't stop", 0, 1)).toBe(5);
			expect(stepWord("don't stop", 5, -1)).toBe(0);
			expect(stepGrapheme('😀x', 1, 1)).toBe(2);

			const ed = createEditor({
				backend: createLocalBackend({ historyLimit: 2 }),
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
			});
			for (let i = 1; i <= 4; i++) {
				ed.backend.stopCapturing();
				ed.setSelection(caret('p1', ed.doc.lengthOf('p1')));
				insertText(ed, String(i));
			}
			expect(ed.doc.textOf('p1')).toBe('1234');
			ed.undo();
			ed.undo();
			expect(ed.doc.textOf('p1')).toBe('12');
			expect(ed.backend.canUndo()).toBe(false);
			ed.destroy();
		});
	}
});

describe('ProseMirror & Slate parity — DOM, View, IME & Pointer', () => {
	test('readDomText reads typed text inside caret-anchor, skips controls & MarkIsland chrome; pointToDom clamps trailing <br>', () => {
		const el = document.createElement('p');
		el.innerHTML =
			'Hi<span data-edytor-caret-anchor="true">\u200Babc</span>' +
			'<span data-edytor-control="">CTRL</span>' +
			'<span data-edytor-mark="note"><span class="badge">99</span><span data-edytor-mark-slot="">!</span></span><br>';
		expect(readDomText(el)).toBe('Hiabc!');

		const p = pointToDom(() => el, { block: 'b1', offset: 6 }, true);
		expect(p?.node).toBe(el);
		// Clamped before trailing <br>
		expect(p?.offset).toBe(el.childNodes.length - 1);
	});

	test('AtomDef.mount updates in place without remounting DOM when atom data changes', () => {
		const mountSpy = vi.fn();
		const updateSpy = vi.fn();
		const badgeAtom: AtomDef = {
			tag: 'span',
			mount: (host, { atom }) => {
				mountSpy();
				host.textContent = String(atom.data?.label ?? '');
				return {
					update: (next) => {
						updateSpy(next.data?.label);
						host.textContent = String(next.data?.label ?? '');
					}
				};
			}
		};
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [() => ({ atoms: { badge: badgeAtom } })],
			initial: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [{ atom: true, id: 'at1', type: 'badge', data: { label: 'v1' } }]
					}
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		const domAtomBefore = host.querySelector('[data-edytor-atom="at1"]');
		expect(mountSpy).toHaveBeenCalledTimes(1);

		// Replace atom with same id & type, updated data
		ed.transact((tx) => {
			tx.splice('p1', 0, 1, { id: 'at1', type: 'badge', data: { label: 'v2' } });
		});
		const domAtomAfter = host.querySelector('[data-edytor-atom="at1"]');
		expect(domAtomAfter).toBe(domAtomBefore);
		expect(domAtomAfter?.textContent).toBe('v2');
		expect(mountSpy).toHaveBeenCalledTimes(1);
		expect(updateSpy).toHaveBeenCalledWith('v2');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('view lifecycle: translate="no" set & cleaned on destroy; blur commits active IME; compositionend adopts Android backspace deletion', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		expect(host.getAttribute('translate')).toBe('no');

		// 1. Blur during IME commits in-flight DOM text
		ed.setSelection(caret('p1', 5));
		host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
		const contentEl = view.renderer.contentOf('p1')!;
		contentEl.firstChild!.textContent = 'hello世界';
		host.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
		expect(ed.doc.textOf('p1')).toBe('hello世界');

		// 2. Android Gboard backspace-entire-word during composition (compositionend data='') adopts deletion
		ed.setSelection(caret('p1', 7));
		host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
		view.renderer.contentOf('p1')!.firstChild!.textContent = 'hello';
		host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
		expect(ed.doc.textOf('p1')).toBe('hello');

		// 3. Non-cancelable Android insertParagraph & deleteContentBackward at boundary
		ed.setSelection(caret('p1', 2));
		host.dispatchEvent(
			new InputEvent('beforeinput', {
				inputType: 'insertParagraph',
				bubbles: true,
				cancelable: false
			})
		);
		host.dispatchEvent(new InputEvent('input', { inputType: 'insertParagraph', bubbles: true }));
		expect(ed.doc.order()).toHaveLength(2);
		expect(ed.doc.textOf('p1')).toBe('he');
		expect(ed.doc.textOf(ed.doc.order()[1]!)).toBe('llo');

		// 4. Destroy removes attributes added by createView
		view.destroy();
		expect(host.hasAttribute('translate')).toBe(false);
		expect(host.hasAttribute('data-edytor')).toBe(false);
		expect(host.hasAttribute('contenteditable')).toBe(false);
		host.remove();
		ed.destroy();
	});

	test('Shift+Click on inline atom preserves extended selection across mousedown + click', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin(), mentionPlugin({ search: () => [] })],
			initial: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [
							{ text: 'Hi ' },
							{ atom: true, id: 'm1', type: 'mention', data: { id: '1', label: 'Ada' } }
						]
					}
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(caret('p1', 0));
		const atomEl = host.querySelector<HTMLElement>('[data-edytor-atom="m1"]')!;
		atomEl.dispatchEvent(
			new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, shiftKey: true })
		);
		atomEl.dispatchEvent(
			new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, shiftKey: true })
		);
		expect(ed.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 4 })
		);
		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('external text/HTML drop on host pastes into document', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello ' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(caret('p1', 6));

		const dt = makeDt('dropped', '<strong>dropped</strong>');
		const dropEv = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
		Object.defineProperty(dropEv, 'dataTransfer', { value: dt });
		host.dispatchEvent(dropEv);
		expect(dropEv.defaultPrevented).toBe(true);
		expect(ed.doc.textOf('p1')).toContain('dropped');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('IME insertFromComposition commits event data over stale pre-commit DOM text and replaces autocomplete target range (pm#1551, slate#6355)', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hel' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(caret('p1', 3));
		const textNode = host.querySelector('[data-edytor-content]')!.firstChild as Text;

		// Case 1: Gboard autocomplete targetRange [0..3] ("hel") → "hello"
		host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
		const biComp = new InputEvent('beforeinput', {
			bubbles: true,
			cancelable: false,
			inputType: 'insertCompositionText',
			data: 'hel'
		});
		Object.defineProperty(biComp, 'getTargetRanges', {
			value: () => [
				{ startContainer: textNode, startOffset: 0, endContainer: textNode, endOffset: 3 }
			]
		});
		host.dispatchEvent(biComp);
		textNode.data = 'hel_pre'; // stale intermediate DOM before commit
		host.dispatchEvent(
			new InputEvent('beforeinput', {
				bubbles: true,
				cancelable: true,
				inputType: 'insertFromComposition',
				data: 'hello'
			})
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'hello' }));
		expect(ed.doc.textOf('p1')).toBe('hello');

		// Case 2: CJK pinyin "ni" in DOM when cancelable insertFromComposition commits "你"
		ed.setSelection(caret('p1', 5));
		const tn2 = host.querySelector('[data-edytor-content]')!.firstChild as Text;
		host.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
		tn2.data = 'helloni';
		host.dispatchEvent(
			new InputEvent('beforeinput', {
				bubbles: true,
				cancelable: true,
				inputType: 'insertFromComposition',
				data: '你'
			})
		);
		host.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }));
		expect(ed.doc.textOf('p1')).toBe('hello你');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('range delete starting at first cell of table through trailing paragraph removes the whole table (pm#1540)', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin(), tablePlugin()],
			initial: {
				children: [
					{
						id: 't1',
						type: 'table',
						data: { columns: ['col1', 'col2'] },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c1', type: 'tableCell', data: { column: 'col1' }, runs: [{ text: 'A' }] },
									{ id: 'c2', type: 'tableCell', data: { column: 'col2' }, runs: [{ text: 'B' }] }
								]
							}
						]
					},
					{ id: 'p2', type: 'paragraph', runs: [{ text: 'after' }] }
				]
			}
		});
		// Starting at c2@0 (partial table) keeps table, clears c2, truncates p2
		ed.setSelection(rangeSelection({ block: 'c2', offset: 0 }, { block: 'p2', offset: 2 }));
		deleteBackward(ed);
		expect(ed.doc.block('t1')).toBeDefined();
		expect(ed.doc.textOf('c1')).toBe('A');
		expect(ed.doc.textOf('c2')).toBe('');
		expect(ed.doc.textOf('p2')).toBe('ter');

		// Undo, then select from c1@0 (entire table) through p2@3 → table is completely removed
		ed.undo();
		ed.setSelection(rangeSelection({ block: 'c1', offset: 0 }, { block: 'p2', offset: 3 }));
		deleteBackward(ed);
		expect(ed.doc.block('t1')).toBeUndefined();
		expect(ed.doc.children(null)).toEqual(['p2']);
		expect(ed.doc.textOf('p2')).toBe('er');
		expect(ed.selection).toEqual(caret('p2', 0));
		ed.destroy();
	});

	test('Google Docs HTML paste with <br> between paragraphs does not insert extra newline runs (pm#1511)', () => {
		const blocks = parseHtmlToBlocks(
			'<b id="docs-internal-guid-1" style="font-weight:normal"><p>one</p><br><p>two</p><br class="Apple-interchange-newline"></b>'
		);
		expect(blocks).toEqual([
			{ type: 'paragraph', runs: [{ text: 'one' }] },
			{ type: 'paragraph', runs: [] },
			{ type: 'paragraph', runs: [{ text: 'two' }] }
		]);
	});

	test('readonly editor clears stale range selection when DOM selection becomes empty (pm#1563)', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin()],
			readonly: true,
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 }));
		window.getSelection()?.removeAllRanges();
		document.dispatchEvent(new Event('selectionchange'));
		expect(ed.selection).toBeNull();

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('input(historyUndo) inside an inline atom <input> does not undo editor document (slate#6360/#6391)', () => {
		const inputAtom: AtomDef = {
			tag: 'span',
			mount(el) {
				const inp = document.createElement('input');
				el.appendChild(inp);
			}
		};
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin(), () => ({ atoms: { field: inputAtom } })],
			initial: {
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [{ text: 'A' }, { atom: true, id: 'a1', type: 'field', data: {} }]
					}
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(caret('p1', 1));
		insertText(ed, 'B');
		expect(ed.doc.textOf('p1')).toBe('AB\uFFFC');

		const inp = host.querySelector('input')!;
		inp.focus();
		inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }));
		expect(ed.doc.textOf('p1')).toBe('AB\uFFFC');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('copy adopts a freshly dragged expanded DOM range even if previous editor selection was blocks (slate#6364)', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);
		ed.setSelection(blocksSelection(['p1']));
		const tn = host.querySelector('[data-edytor-content]')!.firstChild as Text;
		const domSel = window.getSelection()!;
		domSel.setBaseAndExtent(tn, 0, tn, 5);

		const store: Record<string, string> = {};
		const ev = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(ev, 'clipboardData', {
			value: { setData: (k: string, v: string) => (store[k] = v) }
		});
		host.dispatchEvent(ev);
		expect(store['text/plain']).toBe('Hello');

		view.destroy();
		host.remove();
		ed.destroy();
	});

	test('Mod+D inside a table cell or on a selected table duplicates the table below and selects it', () => {
		const ed = createEditor({
			backend: createLocalBackend(),
			plugins: [richTextPlugin(), tablePlugin()],
			initial: {
				children: [
					{ id: 'p0', type: 'paragraph', runs: [{ text: 'Before' }] },
					{
						id: 't1',
						type: 'table',
						data: { headerRow: true },
						children: [
							{
								id: 'r1',
								type: 'tableRow',
								children: [
									{ id: 'c1', type: 'tableCell', runs: [{ text: 'A' }] },
									{ id: 'c2', type: 'tableCell', runs: [{ text: 'B' }] }
								]
							}
						]
					}
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(ed, host);

		// 1. Caret inside a table cell → Mod+D duplicates the whole table right below it
		ed.setSelection(caret('c1', 1));
		const ev1 = new KeyboardEvent('keydown', {
			key: 'd',
			metaKey: true,
			ctrlKey: true,
			bubbles: true,
			cancelable: true
		});
		host.dispatchEvent(ev1);
		expect(ev1.defaultPrevented).toBe(true);
		const top1 = ed.doc.children(null);
		expect(top1).toHaveLength(3);
		const dup1 = top1[2]!;
		expect(ed.doc.block(dup1)?.type).toBe('table');
		expect(ed.doc.block(dup1)?.data.headerRow).toBe(true);
		expect(ed.selection).toEqual(blocksSelection([dup1]));

		// 2. Pressing Mod+D again while the duplicated table is selected duplicates it again
		const ev2 = new KeyboardEvent('keydown', {
			key: 'd',
			metaKey: true,
			ctrlKey: true,
			bubbles: true,
			cancelable: true
		});
		host.dispatchEvent(ev2);
		expect(ed.doc.children(null)).toHaveLength(4);
		expect(ed.selection).toEqual(blocksSelection([ed.doc.children(null)[3]!]));

		view.destroy();
		host.remove();
		ed.destroy();
	});
});
