import { describe, expect, test } from 'vitest';
import {
	caret,
	createEditor,
	createLocalBackend,
	createView,
	insertText,
	rangeSelection,
	richTextPlugin,
	splitBlock
} from '../../lib/core-entry.js';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	createBlockHandlesController,
	createSlashMenuController,
	createToolbarController,
	type SlashItem
} from '../../lib/plugins/chrome.js';
import { codePlugin, setCodeLanguage } from '../../lib/plugins/code.js';
import {
	addLayoutColumn,
	columnsPlugin,
	dissolveColumns,
	insertColumns
} from '../../lib/plugins/columns.js';
import {
	MARKDOWN_SHORTCUT_ORIGIN,
	markdownShortcutsPlugin
} from '../../lib/plugins/markdownShortcuts.js';
import {
	addTableColumn,
	addTableRow,
	deleteTableColumn,
	deleteTableRow,
	insertTable,
	tablePlugin
} from '../../lib/plugins/table.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const dispatchKey = (
	host: HTMLElement,
	key: string,
	mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {}
) => {
	const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
	host.dispatchEvent(ev);
	return ev;
};

describe.each(backends)('v9 plugin ecosystem (%s backend)', (_name, makeBackend) => {
	describe('markdownShortcutsPlugin', () => {
		test('transforms all block prefixes on space and tags origin without recursion', () => {
			const origins: unknown[] = [];
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), codePlugin(), markdownShortcutsPlugin()]
			});
			editor.onChange((c) => origins.push(c.origin));

			const cases: [string, string, Record<string, unknown>?][] = [
				['#', 'heading', { level: 1 }],
				['##', 'heading', { level: 2 }],
				['###', 'heading', { level: 3 }],
				['>', 'quote'],
				['-', 'bullet'],
				['*', 'bullet'],
				['1.', 'ordered'],
				['```', 'code', { language: '' }]
			];

			for (const [prefix, expectedType, expectedData] of cases) {
				const id = editor.transact((tx) => {
					const [bid] = tx.insert(null, tx.doc.children(null).length, [{ type: 'paragraph' }]);
					tx.select(caret(bid!, 0));
					return bid!;
				})!;
				for (const ch of prefix) insertText(editor, ch);
				insertText(editor, ' ');

				const blk = editor.doc.block(id)!;
				expect(blk.type).toBe(expectedType);
				expect(editor.doc.textOf(id)).toBe('');
				if (expectedData) expect(blk.data).toMatchObject(expectedData);
				expect(origins.at(-1)).toBe(MARKDOWN_SHORTCUT_ORIGIN);
			}

			// Divider `--- ` creates divider and inserts an empty paragraph right after
			const divId = editor.transact((tx) => {
				const [bid] = tx.insert(null, tx.doc.children(null).length, [{ type: 'paragraph' }]);
				tx.select(caret(bid!, 0));
				return bid!;
			})!;
			insertText(editor, '---');
			insertText(editor, ' ');

			expect(editor.doc.block(divId)?.type).toBe('divider');
			expect(editor.doc.textOf(divId)).toBe('');
			const roots = editor.doc.children(null);
			const divPos = roots.indexOf(divId);
			const afterId = roots[divPos + 1]!;
			expect(afterId).toBeTruthy();
			expect(editor.doc.block(afterId)?.type).toBe('paragraph');
			expect(editor.selection).toEqual(caret(afterId, 0));

			// Fenced code with language on Enter (`splitBlock`)
			insertText(editor, '```ts');
			splitBlock(editor);
			expect(editor.doc.block(afterId)?.type).toBe('code');
			expect(editor.doc.block(afterId)?.data.language).toBe('ts');
			expect(editor.doc.textOf(afterId)).toBe('');

			// Divider on Enter (`---` + splitBlock)
			const divEnterId = editor.transact((tx) => {
				const [bid] = tx.insert(null, tx.doc.children(null).length, [{ type: 'paragraph' }]);
				tx.select(caret(bid!, 0));
				return bid!;
			})!;
			insertText(editor, '---');
			splitBlock(editor);
			expect(editor.doc.block(divEnterId)?.type).toBe('divider');
			const afterEnterId = editor.doc.children(null).at(-1)!;
			expect(afterEnterId).not.toBe(divEnterId);
			expect(editor.doc.block(afterEnterId)?.type).toBe('paragraph');
			expect(editor.selection).toEqual(caret(afterEnterId, 0));

			// Block prefix at start of existing text preserves trailing text
			insertText(editor, 'Title');
			editor.setSelection(caret(afterEnterId, 0));
			insertText(editor, '#');
			insertText(editor, ' ');
			expect(editor.doc.block(afterEnterId)?.type).toBe('heading');
			expect(editor.doc.block(afterEnterId)?.data.level).toBe(1);
			expect(editor.doc.textOf(afterEnterId)).toBe('Title');

			editor.destroy();
		});

		test('transforms inline markdown patterns on closing delimiter without corrupting bold vs italic', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), markdownShortcutsPlugin()]
			});

			const typeChars = (s: string) => {
				for (const ch of s) insertText(editor, ch);
			};

			typeChars('Hello **bold** and *italic* and `code` and ~~strike~~!');

			const id = editor.doc.order()[0]!;
			expect(editor.doc.textOf(id)).toBe('Hello bold and italic and code and strike!');
			expect(editor.doc.block(id)!.runs).toEqual([
				{ text: 'Hello ' },
				{ text: 'bold', marks: { bold: true } },
				{ text: ' and ' },
				{ text: 'italic', marks: { italic: true } },
				{ text: ' and ' },
				{ text: 'code', marks: { code: true } },
				{ text: ' and ' },
				{ text: 'strike', marks: { strike: true } },
				{ text: '!' }
			]);

			// Shortcuts do not trigger inside code blocks
			const codeId = editor.transact((tx) => {
				const [cid] = tx.insert(null, 1, [{ type: 'code' }]);
				tx.select(caret(cid!, 0));
				return cid!;
			})!;
			typeChars('**raw** `code`');
			expect(editor.doc.textOf(codeId)).toBe('**raw** `code`');
			expect(editor.doc.block(codeId)!.runs).toEqual([{ text: '**raw** `code`' }]);

			editor.destroy();
		});
	});

	describe('tablePlugin', () => {
		test('inserts table, mutates rows/columns, renders DOM tags, and navigates with Tab / Shift+Tab', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), tablePlugin()],
				initial: { children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'Intro' }] }] }
			});

			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);

			editor.setSelection(caret('p0', 5));
			const tableId = insertTable(editor, 2, 2)!;
			expect(tableId).toBeTruthy();

			const rows = () => editor.doc.children(tableId);
			expect(rows()).toHaveLength(2);
			expect(editor.doc.children(rows()[0]!)).toHaveLength(2);
			expect(editor.doc.children(rows()[1]!)).toHaveLength(2);

			// DOM descriptor attributes & roles
			expect(host.querySelector('[data-edytor-table]')).toBeTruthy();
			expect(host.querySelectorAll('[data-edytor-table-row]')).toHaveLength(2);
			expect(host.querySelectorAll('[data-edytor-table-cell]')).toHaveLength(4);
			expect(editor.roleOf('table')).toEqual({ container: true, table: true });
			expect(editor.roleOf('tableRow')).toEqual({ container: true });
			expect(editor.roleOf('tableCell')).toEqual({ island: true });

			// Caret starts at cell (0,0); Tab moves through all 4 cells, then adds a 3rd row!
			const c00 = editor.doc.children(rows()[0]!)[0]!;
			const c01 = editor.doc.children(rows()[0]!)[1]!;
			const c10 = editor.doc.children(rows()[1]!)[0]!;
			const c11 = editor.doc.children(rows()[1]!)[1]!;
			expect(editor.selection).toEqual(caret(c00, 0));

			insertText(editor, 'A1');
			dispatchKey(host, 'Tab');
			expect(editor.selection).toEqual(caret(c01, 0));

			dispatchKey(host, 'Tab');
			expect(editor.selection).toEqual(caret(c10, 0));

			dispatchKey(host, 'Tab');
			expect(editor.selection).toEqual(caret(c11, 0));

			// Tab on last cell appends a new row and places caret in its first cell
			dispatchKey(host, 'Tab');
			expect(rows()).toHaveLength(3);
			const c20 = editor.doc.children(rows()[2]!)[0]!;
			expect(editor.selection).toEqual(caret(c20, 0));

			// Shift+Tab moves back to previous cell (c11)
			dispatchKey(host, 'Tab', { shiftKey: true });
			expect(editor.selection).toEqual(caret(c11, 0));

			// Add column and row explicitly
			const addedCols = addTableColumn(editor, tableId, 1);
			expect(addedCols).toHaveLength(3);
			expect(editor.doc.children(rows()[0]!)).toHaveLength(3);

			const insertedRow = addTableRow(editor, tableId, 1)!;
			expect(rows()).toHaveLength(4);
			expect(rows()[1]).toBe(insertedRow);
			expect(editor.doc.children(insertedRow)).toHaveLength(3);

			// Delete row and column
			expect(deleteTableRow(editor, insertedRow)).toBe(true);
			expect(rows()).toHaveLength(3);

			expect(deleteTableColumn(editor, tableId, 1)).toBe(true);
			expect(editor.doc.children(rows()[0]!)).toHaveLength(2);
			expect(editor.doc.textOf(c00)).toBe('A1');

			// Enter inside a tableCell inserts a newline — NEVER splits or adds a cell!
			editor.setSelection(caret(c00, 2));
			const cellsBeforeEnter = editor.doc.children(rows()[0]!).length;
			dispatchKey(host, 'Enter');
			expect(editor.doc.children(rows()[0]!)).toHaveLength(cellsBeforeEnter);
			expect(editor.doc.textOf(c00)).toBe('A1\n');
			insertText(editor, 'Line 2');
			expect(editor.doc.textOf(c00)).toBe('A1\nLine 2');

			// Backspace at offset 0 of a tableCell NEVER converts or destroys the cell
			editor.setSelection(caret(c00, 0));
			dispatchKey(host, 'Backspace');
			expect(editor.doc.block(c00)?.type).toBe('tableCell');
			expect(editor.doc.children(rows()[0]!)).toHaveLength(cellsBeforeEnter);

			// Delete at end of a tableCell NEVER merges the next cell into it
			editor.setSelection(caret(c00, editor.doc.lengthOf(c00)));
			dispatchKey(host, 'Delete');
			expect(editor.doc.children(rows()[0]!)).toHaveLength(cellsBeforeEnter);

			// ArrowDown from last line of row 0 moves to row 1 same column
			const r1c0 = editor.doc.children(rows()[1]!)[0]!;
			dispatchKey(host, 'ArrowDown');
			expect(editor.selection).toEqual(caret(r1c0, 0));
			dispatchKey(host, 'ArrowUp');
			expect(editor.selection?.kind === 'range' && editor.selection.anchor.block).toBe(c00);

			// Deleting the final remaining column removes the table cleanly
			expect(deleteTableColumn(editor, tableId, 1)).toBe(true);
			expect(deleteTableColumn(editor, tableId, 0)).toBe(true);
			expect(editor.doc.block(tableId)).toBeUndefined();

			// Tab outside a table does not get consumed by tablePlugin
			editor.setSelection(caret('p0', 0));
			const outsideTab = dispatchKey(host, 'Tab');
			expect(outsideTab.defaultPrevented).toBe(false);

			view.destroy();
			host.remove();
			editor.destroy();
		});
	});

	describe('columnsPlugin', () => {
		test('inserts columns, adds a column, renders data-columns, and dissolves back to parent', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), columnsPlugin()],
				initial: {
					children: [
						{ id: 'before', type: 'paragraph', runs: [{ text: 'Before' }] },
						{ id: 'after', type: 'paragraph', runs: [{ text: 'After' }] }
					]
				}
			});

			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);

			editor.setSelection(caret('before', 6));
			const layoutId = insertColumns(editor, 2)!;
			expect(editor.doc.block(layoutId)?.type).toBe('columns');
			expect(editor.doc.block(layoutId)?.data.count).toBe(2);
			expect(editor.doc.children(layoutId)).toHaveLength(2);

			const layoutEl = host.querySelector('.v9-columns');
			expect(layoutEl?.getAttribute('data-columns')).toBe('2');
			expect(host.querySelectorAll('.v9-column')).toHaveLength(2);

			// Type into col 1 and col 2
			const [col1, col2] = editor.doc.children(layoutId);
			const p1 = editor.doc.children(col1!)[0]!;
			const p2 = editor.doc.children(col2!)[0]!;
			expect(editor.selection).toEqual(caret(p1, 0));
			insertText(editor, 'Left');
			editor.setSelection(caret(p2, 0));
			insertText(editor, 'Right');

			// Add 3rd column
			const col3 = addLayoutColumn(editor, layoutId)!;
			expect(editor.doc.children(layoutId)).toHaveLength(3);
			expect(editor.doc.block(layoutId)?.data.count).toBe(3);
			expect(layoutEl?.getAttribute('data-columns')).toBe('3');
			const p3 = editor.doc.children(col3)[0]!;
			insertText(editor, 'Third');

			// Dissolve columns: promotes p1, p2, p3 between `before` and `after`, removes wrappers
			expect(dissolveColumns(editor, layoutId)).toBe(true);
			expect(editor.doc.block(layoutId)).toBeUndefined();
			expect(editor.doc.block(col1!)).toBeUndefined();
			expect(editor.doc.children(null)).toEqual(['before', p1, p2, p3, 'after']);
			expect(editor.doc.children(null).map((id) => editor.doc.textOf(id))).toEqual([
				'Before',
				'Left',
				'Right',
				'Third',
				'After'
			]);

			view.destroy();
			host.remove();
			editor.destroy();
		});
	});

	describe('codePlugin', () => {
		test('renders data-language and handles Enter, Tab, Mod+Enter, and Backspace inside code', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), codePlugin()],
				initial: {
					children: [{ id: 'c1', type: 'code', data: { language: 'ts' }, runs: [] }]
				}
			});

			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);

			const pre = host.querySelector('pre');
			expect(pre?.getAttribute('data-language')).toBe('ts');
			expect(editor.roleOf('code')).toEqual({ island: true });

			setCodeLanguage(editor, 'c1', 'rust');
			expect(pre?.getAttribute('data-language')).toBe('rust');

			// Tab inserts two spaces, Enter inserts newline (stays in same block)
			editor.setSelection(caret('c1', 0));
			dispatchKey(host, 'Tab');
			insertText(editor, 'let x = 1;');
			dispatchKey(host, 'Enter');
			insertText(editor, 'let y = 2;');

			expect(editor.doc.order()).toEqual(['c1']);
			expect(editor.doc.textOf('c1')).toBe('  let x = 1;\n  let y = 2;');

			// Backspace at offset 0 of NON-empty code block preserves code block
			editor.setSelection(caret('c1', 0));
			dispatchKey(host, 'Backspace');
			expect(editor.doc.block('c1')?.type).toBe('code');

			// Mod+Enter exits code block into a new paragraph below
			const isMac =
				typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
			dispatchKey(host, 'Enter', isMac ? { metaKey: true } : { ctrlKey: true });
			const roots = editor.doc.children(null);
			expect(roots).toHaveLength(2);
			const nextPara = roots[1]!;
			expect(editor.doc.block(nextPara)?.type).toBe('paragraph');
			expect(editor.selection).toEqual(caret(nextPara, 0));

			// Empty code block + Backspace at offset 0 resets to paragraph
			const emptyCode = editor.transact((tx) => {
				const [id] = tx.insert(null, 2, [{ type: 'code', data: { language: 'py' } }]);
				tx.select(caret(id!, 0));
				return id!;
			})!;
			dispatchKey(host, 'Backspace');
			expect(editor.doc.block(emptyCode)?.type).toBe('paragraph');

			view.destroy();
			host.remove();
			editor.destroy();
		});

		test('auto-pairs brackets/quotes, steps over closers, deletes empty pairs, and auto-indents on Enter', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), codePlugin()],
				initial: {
					children: [{ id: 'c1', type: 'code', data: { language: 'ts' }, runs: [] }]
				}
			});
			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);

			// Auto-pair (), [], {}, "", '', `` with caret inside
			editor.setSelection(caret('c1', 0));
			insertText(editor, 'fn');
			insertText(editor, '(');
			expect(editor.doc.textOf('c1')).toBe('fn()');
			expect(editor.selection).toEqual(caret('c1', 3));

			// Step-over closer ')' does not duplicate
			insertText(editor, ')');
			expect(editor.doc.textOf('c1')).toBe('fn()');
			expect(editor.selection).toEqual(caret('c1', 4));

			// Auto-pair '{' + Enter splits into 3 lines with extra indent
			insertText(editor, ' ');
			insertText(editor, '{');
			expect(editor.doc.textOf('c1')).toBe('fn() {}');
			expect(editor.selection).toEqual(caret('c1', 6));
			dispatchKey(host, 'Enter');
			expect(editor.doc.textOf('c1')).toBe('fn() {\n  \n}');
			expect(editor.selection).toEqual(caret('c1', 9));

			// Inside indented block: Enter after '[' + ']' splits with nested indent
			insertText(editor, 'const a = ');
			insertText(editor, '[');
			expect(editor.doc.textOf('c1')).toBe('fn() {\n  const a = []\n}');
			dispatchKey(host, 'Enter');
			expect(editor.doc.textOf('c1')).toBe('fn() {\n  const a = [\n    \n  ]\n}');

			// Quotes auto-pair at boundary, step over on close, and stay single inside words (don't)
			insertText(editor, '"');
			expect(editor.doc.textOf('c1')).toBe('fn() {\n  const a = [\n    ""\n  ]\n}');
			insertText(editor, 'don');
			insertText(editor, "'");
			insertText(editor, 't');
			insertText(editor, '"');
			expect(editor.doc.textOf('c1')).toBe('fn() {\n  const a = [\n    "don\'t"\n  ]\n}');

			// Backspace between empty pair deletes both characters
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'));
				tx.select(caret('c1', 0));
			});
			insertText(editor, '(');
			expect(editor.doc.textOf('c1')).toBe('()');
			dispatchKey(host, 'Backspace');
			expect(editor.doc.textOf('c1')).toBe('');
			expect(editor.selection).toEqual(caret('c1', 0));

			// Backticks auto-pair & step over, and opening '(' right before a word does not auto-pair
			insertText(editor, '`');
			expect(editor.doc.textOf('c1')).toBe('``');
			insertText(editor, '`');
			expect(editor.selection).toEqual(caret('c1', 2));
			editor.transact((tx) => {
				tx.splice('c1', 0, 2, 'bar');
				tx.select(caret('c1', 0));
			});
			insertText(editor, '(');
			expect(editor.doc.textOf('c1')).toBe('(bar');

			// Enter after ':' indents +2 (Python-style) and preserves indent on next line
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), '  if ok:');
				tx.select(caret('c1', 8));
			});
			dispatchKey(host, 'Enter');
			insertText(editor, 'pass');
			dispatchKey(host, 'Enter');
			expect(editor.doc.textOf('c1')).toBe('  if ok:\n    pass\n    ');

			// Double-space period substitution (macOS/iOS) turns into two spaces instead of '. '
			const pre = host.querySelector('pre');
			expect(pre?.getAttribute('spellcheck')).toBe('false');
			expect(pre?.getAttribute('autocorrect')).toBe('off');
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), 'foo ');
				tx.select(rangeSelection({ block: 'c1', offset: 3 }, { block: 'c1', offset: 4 }));
			});
			insertText(editor, '. ');
			expect(editor.doc.textOf('c1')).toBe('foo  ');
			expect(editor.selection).toEqual(caret('c1', 5));

			// Single-op replacement, split delete+insert, and dom-adopt '.' before ' ' all stay spaces
			editor.transact((tx) => {
				tx.splice('c1', 4, 1, '.\u00a0');
				tx.select(caret('c1', 6));
			});
			expect(editor.doc.textOf('c1')).toBe('foo   ');
			editor.transact((tx) => {
				tx.splice('c1', 5, 1);
				tx.select(caret('c1', 5));
			});
			insertText(editor, '. ');
			expect(editor.doc.textOf('c1')).toBe('foo    ');
			editor.transact((tx) => {
				tx.splice('c1', 6, 0, '.');
				tx.select(caret('c1', 7));
			}, 'dom-adopt');
			expect(editor.doc.textOf('c1')).toBe('foo     ');
			// iOS Safari split sequence: Tx A replaces trailing ' ' with '.', Tx B inserts ' '
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), 'foo ');
				tx.select(rangeSelection({ block: 'c1', offset: 3 }, { block: 'c1', offset: 4 }));
			});
			insertText(editor, '.');
			insertText(editor, ' ');
			expect(editor.doc.textOf('c1')).toBe('foo  ');
			expect(editor.selection).toEqual(caret('c1', 5));
			// Whole-word replacement ('foo ' -> 'foo. ')
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), 'foo ');
				tx.select(rangeSelection({ block: 'c1', offset: 0 }, { block: 'c1', offset: 4 }));
			});
			insertText(editor, 'foo. ');
			expect(editor.doc.textOf('c1')).toBe('foo  ');
			expect(editor.selection).toEqual(caret('c1', 5));

			// Smart Home / Cmd+ArrowLeft jumps to indentation first, then line start on 2nd press (and Shift extends)
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), 'fn() {\n    const x = 1;\n}');
				tx.select(caret('c1', 18));
			});
			dispatchKey(host, 'Home');
			expect(editor.selection).toEqual(caret('c1', 11));
			dispatchKey(host, 'Home');
			expect(editor.selection).toEqual(caret('c1', 7));
			dispatchKey(host, 'Home');
			expect(editor.selection).toEqual(caret('c1', 11));
			// Shift+Home extends to indent first, then line start
			editor.setSelection(caret('c1', 16));
			dispatchKey(host, 'Home', { shiftKey: true });
			expect(editor.selection).toEqual(
				rangeSelection({ block: 'c1', offset: 16 }, { block: 'c1', offset: 11 })
			);
			dispatchKey(host, 'Home', { shiftKey: true });
			expect(editor.selection).toEqual(
				rangeSelection({ block: 'c1', offset: 16 }, { block: 'c1', offset: 7 })
			);
			// From inside leading spaces (offset 9), Home moves left to line start (7), never right
			editor.setSelection(caret('c1', 9));
			dispatchKey(host, 'Home');
			expect(editor.selection).toEqual(caret('c1', 7));

			// Double-Enter at unindented end still exits into a paragraph
			editor.transact((tx) => {
				tx.splice('c1', 0, tx.doc.lengthOf('c1'), 'x = 1');
				tx.select(caret('c1', 5));
			});
			dispatchKey(host, 'Enter');
			dispatchKey(host, 'Enter');
			expect(editor.doc.children(null)).toHaveLength(2);
			expect(editor.doc.textOf('c1')).toBe('x = 1');

			view.destroy();
			host.remove();
			editor.destroy();
		});
	});

	describe('chrome headless controllers', () => {
		test('createToolbarController tracks visibility, marks, blockType, and executes actions', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] }]
				}
			});

			const toolbar = createToolbarController(editor);
			const snapshots: boolean[] = [];
			toolbar.subscribe((s) => snapshots.push(s.visible));

			// Collapsed caret -> hidden
			editor.setSelection(caret('p1', 2));
			expect(toolbar.visible).toBe(false);
			expect(toolbar.collapsed).toBe(true);
			expect(toolbar.blockType).toBe('paragraph');

			// Expanded selection -> visible
			editor.setSelection(rangeSelection({ block: 'p1', offset: 6 }, { block: 'p1', offset: 11 }));
			expect(toolbar.visible).toBe(true);
			expect(toolbar.collapsed).toBe(false);
			expect(snapshots.at(-1)).toBe(true);

			// Toggle bold mark and verify toolbar reflects active mark
			expect(toolbar.toggleMark('bold')).toBe(true);
			expect(toolbar.marks.bold).toBe(true);

			// Change block type via toolbar
			expect(toolbar.setBlockType('heading', { level: 2 })).toBe(true);
			expect(toolbar.blockType).toBe('heading');
			expect(editor.doc.block('p1')?.data.level).toBe(2);

			// Readonly hides toolbar
			editor.readonly = true;
			expect(toolbar.visible).toBe(false);

			toolbar.destroy();
			editor.destroy();
		});

		test('createSlashMenuController opens on `/`, filters, navigates via keys, and runs chosen item', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), tablePlugin()],
				initial: {
					children: [{ id: 'p1', type: 'paragraph', runs: [] }]
				}
			});

			const host = document.createElement('div');
			document.body.appendChild(host);
			const view = createView(editor, host);

			const ran: string[] = [];
			const items: SlashItem[] = [
				{
					id: 'heading1',
					label: 'Heading 1',
					keywords: ['h1', 'title'],
					run: (ed, bid) => {
						ran.push(`h1:${bid}`);
						ed.transact((tx) => tx.patch(bid, { type: 'heading', data: { level: 1 } }));
					}
				},
				{
					id: 'quote',
					label: 'Quote',
					keywords: ['blockquote'],
					run: (ed, bid) => {
						ran.push(`quote:${bid}`);
						ed.transact((tx) => tx.patch(bid, { type: 'quote' }));
					}
				},
				{
					id: 'table',
					label: 'Table',
					keywords: ['grid'],
					run: (ed, bid) => {
						ran.push(`table:${bid}`);
						insertTable(ed, 2, 2);
					}
				}
			];

			const beforeArrowDown = editor.keymap.get('arrowdown')?.length ?? 0;
			const slash = createSlashMenuController(editor, items);

			// Mid-word `/` does NOT open slash menu
			editor.setSelection(caret('p1', 0));
			insertText(editor, 'http://');
			expect(slash.open).toBe(false);

			// `/` after whitespace opens slash menu
			insertText(editor, ' /');
			expect(slash.open).toBe(true);
			expect(slash.query).toBe('');
			expect(slash.items).toHaveLength(3);
			expect(slash.selectedIndex).toBe(0);

			// ArrowDown / ArrowUp cycle selection with wrap-around
			dispatchKey(host, 'ArrowDown');
			expect(slash.selectedIndex).toBe(1);
			slash.move(2); // wraps from 1 -> 0 across 3 items
			expect(slash.selectedIndex).toBe(0);
			dispatchKey(host, 'ArrowUp'); // wraps from 0 -> 2
			expect(slash.selectedIndex).toBe(2);
			dispatchKey(host, 'ArrowDown'); // wraps from 2 -> 0
			expect(slash.selectedIndex).toBe(0);

			// Escape closes without removing text
			dispatchKey(host, 'Escape');
			expect(slash.open).toBe(false);
			expect(editor.doc.textOf('p1')).toBe('http:// /');

			// Fresh paragraph: type `/qu` -> filters to Quote, Enter chooses it and deletes `/qu`
			const p2 = editor.transact((tx) => {
				const [id] = tx.insert(null, 1, [{ type: 'paragraph' }]);
				tx.select(caret(id!, 0));
				return id!;
			})!;
			insertText(editor, '/');
			insertText(editor, 'qu');
			expect(slash.open).toBe(true);
			expect(slash.query).toBe('qu');
			expect(slash.items.map((i) => i.id)).toEqual(['quote']);

			dispatchKey(host, 'Enter');
			expect(slash.open).toBe(false);
			expect(ran).toEqual([`quote:${p2}`]);
			expect(editor.doc.block(p2)?.type).toBe('quote');
			expect(editor.doc.textOf(p2)).toBe('');

			// Typing whitespace closes an open slash menu
			insertText(editor, '/ta');
			expect(slash.open).toBe(true);
			insertText(editor, ' ');
			expect(slash.open).toBe(false);

			slash.destroy();
			expect(editor.keymap.get('arrowdown')?.length ?? 0).toBe(beforeArrowDown);
			view.destroy();
			host.remove();
			editor.destroy();
		});

		test('createBlockHandlesController tracks hovered/active block and runs move/duplicate/turnInto/remove', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{ id: 'b1', type: 'paragraph', runs: [{ text: 'One' }] },
						{ id: 'b2', type: 'paragraph', runs: [{ text: 'Two' }] },
						{ id: 'b3', type: 'paragraph', runs: [{ text: 'Three' }] }
					]
				}
			});

			const handles = createBlockHandlesController(editor);
			editor.setSelection(caret('b1', 0));
			expect(handles.blockId).toBe('b1');
			expect(handles.state.canMoveUp).toBe(false);
			expect(handles.state.canMoveDown).toBe(true);

			// Hover overrides active block
			handles.hover('b2');
			expect(handles.blockId).toBe('b2');

			// Move down: ['b1', 'b2', 'b3'] -> ['b1', 'b3', 'b2']
			expect(handles.moveDown()).toBe(true);
			expect(editor.doc.children(null)).toEqual(['b1', 'b3', 'b2']);

			// Move up: ['b1', 'b3', 'b2'] -> ['b1', 'b2', 'b3']
			expect(handles.moveUp()).toBe(true);
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3']);

			// Turn into heading
			expect(handles.turnInto('heading', { level: 2 })).toBe(true);
			expect(editor.doc.block('b2')?.type).toBe('heading');
			expect(editor.doc.block('b2')?.data.level).toBe(2);

			// Duplicate
			const dup = handles.duplicate()!;
			expect(dup).toBeTruthy();
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', dup, 'b3']);
			expect(editor.doc.textOf(dup)).toBe('Two');

			// Remove hovered block
			handles.hover(dup);
			expect(handles.remove()).toBe(true);
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3']);

			handles.destroy();
			editor.destroy();
		});
	});
});
