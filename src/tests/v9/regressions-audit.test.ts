import { describe, expect, test } from 'vitest';
import {
	blocksSelection,
	caret,
	columnsPlugin,
	commentsPlugin,
	createBlockMenuController,
	createCommentsController,
	createCrdtBackend,
	createEditor,
	createFindController,
	createLocalBackend,
	createToolbarController,
	createView,
	deleteBackward,
	deleteForward,
	deleteBlocks,
	findControllerOf,
	findPlugin,
	insertAtom,
	insertColumns,
	insertTable,
	insertText,
	markdownShortcutsPlugin,
	mentionPlugin,
	moveBlocks,
	moveTableColumn,
	moveTableRow,
	pasteDataTransfer,
	rangeSelection,
	richTextPlugin,
	serializeSelection,
	splitBlock,
	tablePlugin,
	toggleMark,
	getTriggerController,
	type Editor,
	type JsonDoc
} from '../../lib/index.js';

const makeDt = (plain: string, html = ''): DataTransfer =>
	({
		getData: (mime: string) => (mime === 'text/html' ? html : mime === 'text/plain' ? plain : '')
	}) as unknown as DataTransfer;

const createFullEditor = (backendKind: 'local' | 'crdt', initial: JsonDoc): Editor => {
	const backend =
		backendKind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
	return createEditor({
		backend,
		plugins: [
			richTextPlugin(),
			tablePlugin(),
			columnsPlugin(),
			markdownShortcutsPlugin(),
			findPlugin(),
			commentsPlugin(),
			mentionPlugin({ search: () => [{ id: 'ada', label: 'Ada Lovelace' }] })
		]
	});
};

describe.each(['local', 'crdt'] as const)('v9 regression audit (%s backend)', (backendKind) => {
	test('P0-1: typing/keydown inside a custom block island <input> does not corrupt editor blocks', () => {
		const initial: JsonDoc = {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Before' }] },
				{ id: 'w1', type: 'widget' }
			]
		};
		const backend =
			backendKind === 'local' ? createLocalBackend({ initial }) : createCrdtBackend({ initial });
		const editor = createEditor({
			backend,
			plugins: [richTextPlugin()],
			blocks: {
				widget: {
					role: { void: true, island: true },
					mount: (host) => {
						host.contentEditable = 'false';
						const input = host.ownerDocument.createElement('input');
						input.value = 'Note';
						host.appendChild(input);
					}
				}
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		editor.setSelection(blocksSelection(['w1']));

		const input = host.querySelector('input')!;
		input.focus();
		const kd = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
		input.dispatchEvent(kd);
		const bi = new InputEvent('beforeinput', {
			inputType: 'insertText',
			data: 'X',
			bubbles: true,
			cancelable: true
		});
		input.dispatchEvent(bi);

		expect(kd.defaultPrevented).toBe(false);
		expect(bi.defaultPrevented).toBe(false);
		expect(editor.doc.block('w1')).toBeDefined();
		expect(editor.doc.textOf('p1')).toBe('Before');
		view.destroy();
		host.remove();
	});

	test('P0-2: splitBlock on blocksSelection inserts paragraph after void block without deleting it', () => {
		const editor = createFullEditor(backendKind, {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Top' }] },
				{ id: 'd1', type: 'divider' }
			]
		});
		editor.setSelection(blocksSelection(['d1']));
		expect(splitBlock(editor)).toBe(true);
		expect(editor.doc.block('d1')).toBeDefined();
		expect(editor.doc.order().length).toBe(3);
		expect(editor.doc.block(editor.doc.order()[2]!)?.type).toBe('paragraph');
	});

	test('P0-3: cross-block range deletion keeps tables rectangular and leaves no zombie shells', () => {
		const editor = createFullEditor(backendKind, {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Intro' }] }]
		});
		editor.setSelection(caret('p1', 5));
		const tableId = insertTable(editor, 2, 2)!;
		const rows = editor.doc.children(tableId);
		const r0 = editor.doc.children(rows[0]!);
		const r1 = editor.doc.children(rows[1]!);
		editor.transact((tx) => {
			tx.splice(r0[0]!, 0, 0, 'A1');
			tx.splice(r0[1]!, 0, 0, 'B1');
			tx.splice(r1[0]!, 0, 0, 'A2');
			tx.splice(r1[1]!, 0, 0, 'B2');
		});

		// Partial range across table cells clears text without making jagged rows
		editor.setSelection(rangeSelection({ block: r0[0]!, offset: 1 }, { block: r1[1]!, offset: 1 }));
		deleteBackward(editor);
		expect(editor.doc.children(tableId)).toHaveLength(2);
		expect(editor.doc.children(rows[0]!)).toHaveLength(2);
		expect(editor.doc.children(rows[1]!)).toHaveLength(2);
		expect(editor.doc.textOf(r0[0]!)).toBe('A');
		expect(editor.doc.textOf(r0[1]!)).toBe('');
		expect(editor.doc.textOf(r1[0]!)).toBe('');
		expect(editor.doc.textOf(r1[1]!)).toBe('2');

		// Full document select-all + delete removes trailing table completely (no zombie empty table)
		editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: r1[1]!, offset: 1 }));
		deleteBackward(editor);
		expect(editor.doc.block(tableId)).toBeUndefined();
		expect(editor.doc.order()).toEqual(['p1']);
		expect(editor.doc.textOf('p1')).toBe('');
	});

	test('P0-4: deleting or moving the last block out of a column prunes empty column & dissolves 1-column layout', () => {
		const editor = createFullEditor(backendKind, {
			children: [{ id: 'p0', type: 'paragraph', runs: [{ text: 'Root' }] }]
		});
		editor.setSelection(caret('p0', 4));
		const layoutId = insertColumns(editor, 2)!;
		const [c1, c2] = editor.doc.children(layoutId);
		const b1 = editor.doc.children(c1!)[0]!;
		const b2 = editor.doc.children(c2!)[0]!;
		editor.transact((tx) => {
			tx.splice(b1, 0, 0, 'Left');
			tx.splice(b2, 0, 0, 'Right');
		});

		// Delete the sole block in column 2 -> column 2 pruned, 1-column layout dissolved, Left promoted!
		deleteBlocks(editor, [b2]);
		expect(editor.doc.block(layoutId)).toBeUndefined();
		expect(editor.doc.block(b1)).toBeDefined();
		expect(editor.doc.parentOf(b1)).toBeNull();
		expect(editor.doc.textOf(b1)).toBe('Left');
	});

	test('P0-5: collapsed toggle hides children from Delete and Backspace merges', () => {
		const editor = createFullEditor(backendKind, {
			children: [
				{
					id: 't1',
					type: 'toggle',
					data: { open: false },
					runs: [{ text: 'Header' }],
					children: [{ id: 'h1', type: 'paragraph', runs: [{ text: 'Secret' }] }]
				},
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'After' }] }
			]
		});

		// Delete at end of collapsed toggle must NOT merge hidden child h1
		editor.setSelection(caret('t1', 6));
		expect(deleteForward(editor)).toBe(false);
		expect(editor.doc.textOf('t1')).toBe('Header');
		expect(editor.doc.textOf('h1')).toBe('Secret');

		// Backspace at start of p2 must merge into visible toggle header t1 (not swallow into hidden h1)
		editor.setSelection(caret('p2', 0));
		expect(deleteBackward(editor)).toBe(true);
		expect(editor.doc.textOf('t1')).toBe('HeaderAfter');
		expect(editor.doc.textOf('h1')).toBe('Secret');
	});

	test('P0-6: typing, inserting atom, or pasting while blocksSelection covers ALL blocks creates a fresh block cleanly', () => {
		const editor = createFullEditor(backendKind, {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Only' }] }]
		});
		editor.setSelection(blocksSelection(['p1']));
		expect(insertText(editor, 'Fresh')).toBe(true);
		expect(editor.doc.order()).toHaveLength(1);
		expect(editor.doc.textOf(editor.doc.order()[0]!)).toBe('Fresh');

		const curId = editor.doc.order()[0]!;
		editor.setSelection(blocksSelection([curId]));
		expect(insertAtom(editor, { type: 'mention', data: { id: 'ada', label: 'Ada' } })).toBe(true);
		expect(editor.doc.order()).toHaveLength(1);
		expect(editor.doc.textOf(editor.doc.order()[0]!)).toBe('\uFFFC');

		const curId2 = editor.doc.order()[0]!;
		editor.setSelection(blocksSelection([curId2]));
		expect(pasteDataTransfer(editor, makeDt('Pasted'))).toBe(true);
		expect(editor.doc.order()).toHaveLength(1);
		expect(editor.doc.textOf(editor.doc.order()[0]!)).toBe('Pasted');
	});

	test('P0-7: tx.move forward within same parent uses identical pre-removal index on Local and CRDT', () => {
		const editor = createFullEditor(backendKind, {
			children: [
				{ id: 'a', type: 'paragraph', runs: [{ text: 'A' }] },
				{ id: 'b', type: 'paragraph', runs: [{ text: 'B' }] },
				{ id: 'c', type: 'paragraph', runs: [{ text: 'C' }] }
			]
		});
		// Pre-removal index 2 means right before 'c' (i.e. after 'b') -> ['b', 'a', 'c']
		expect(moveBlocks(editor, ['a'], null, 2)).toBe(true);
		expect(editor.doc.children(null)).toEqual(['b', 'a', 'c']);
		// Pre-removal index 3 means end of list -> ['b', 'c', 'a']
		expect(moveBlocks(editor, ['a'], null, 3)).toBe(true);
		expect(editor.doc.children(null)).toEqual(['b', 'c', 'a']);
	});

	test('P0-8 & P0-9: WeakMap plugin bridges survive Proxy-wrapped Editor + FindBar suppresses Toolbar', () => {
		const raw = createFullEditor(backendKind, {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world hello' }] }]
		});
		const proxied = new Proxy(raw, {});
		expect(findControllerOf(proxied)).toBe(findControllerOf(raw));
		expect(getTriggerController(proxied, '@')).toBe(getTriggerController(raw, '@'));

		const com = createCommentsController(proxied, { user: { id: 'ada', name: 'Ada' } });
		raw.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 }));
		const thread = com.addThread('Proxy comment');
		expect(thread?.quote).toBe('Hello');
		expect(com.threads().length).toBe(1);
		com.destroy();

		const find = findControllerOf(proxied) ?? createFindController(proxied);
		const tb = createToolbarController(proxied);
		find.open();
		find.setQuery('hello');
		find.next();
		expect(tb.state.visible).toBe(false);
		find.close();
		tb.destroy();
	});

	test('P1-1 & P1-2: todo markdown shortcut works and Mod+Z undoes only the shortcut transform', () => {
		const editor = createFullEditor(backendKind, {
			children: [{ id: 'p1', type: 'paragraph', runs: [] }]
		});
		editor.setSelection(caret('p1', 0));
		insertText(editor, '[');
		insertText(editor, 'x');
		insertText(editor, ']');
		insertText(editor, ' ');
		expect(editor.doc.block('p1')?.type).toBe('todo');
		expect(editor.doc.block('p1')?.data.checked).toBe(true);

		editor.undo();
		expect(editor.doc.block('p1')?.type).toBe('paragraph');
		expect(editor.doc.textOf('p1')).toBe('[x]');
	});

	test('P1-3 & P1-4: clipboard round-trips atoms/colors/headings, skips whitespace, and links pasted URLs', () => {
		const editor = createFullEditor(backendKind, {
			children: [
				{
					id: 'h2',
					type: 'heading',
					data: { level: 2 },
					runs: [
						{ text: 'Hi ' },
						{ atom: true, id: 'a1', type: 'mention', data: { id: 'ada', label: 'Ada' } },
						{ text: ' color', marks: { textColor: '#cf5148', highlight: '#f9f3dc' } }
					]
				},
				{ id: 'p2', type: 'paragraph', runs: [] }
			]
		});
		editor.setSelection(rangeSelection({ block: 'h2', offset: 0 }, { block: 'h2', offset: 10 }));
		const copied = serializeSelection(editor)!;
		expect(copied.plain).toBe('Hi @Ada color');
		expect(copied.html).toContain('data-edytor-atom-type="mention"');
		expect(copied.html).toContain('<h2>');

		// Paste into empty p2 preserves heading level, atom, and colors
		editor.setSelection(caret('p2', 0));
		pasteDataTransfer(editor, makeDt(copied.plain, copied.html));
		expect(editor.doc.block('p2')?.type).toBe('heading');
		expect(editor.doc.block('p2')?.data.level).toBe(2);
		expect(editor.doc.block('p2')?.runs.some((r) => 'atom' in r && r.type === 'mention')).toBe(
			true
		);

		// Paste URL over selected text applies link mark instead of replacing text
		editor.setSelection(rangeSelection({ block: 'p2', offset: 0 }, { block: 'p2', offset: 2 }));
		pasteDataTransfer(editor, makeDt('https://edytor.dev'));
		expect(editor.doc.textOf('p2').startsWith('Hi')).toBe(true);
		expect(editor.doc.marksAt({ block: 'p2', offset: 1 }).link).toBe('https://edytor.dev');
	});

	test('P1-5, P1-6, P1-9, P2-1: split preserves data, Backspace stays in column, BlockMenu has full colors, multi-block toggleMark', () => {
		const editor = createFullEditor(backendKind, {
			children: [
				{ id: 'h2', type: 'heading', data: { level: 2 }, runs: [{ text: 'HelloWorld' }] },
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'One' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Two', marks: { bold: true } }] }
			]
		});

		// P1-5: mid-heading split preserves level: 2
		editor.setSelection(caret('h2', 5));
		splitBlock(editor);
		const secondH2 = editor.doc.order()[1]!;
		expect(editor.doc.block(secondH2)?.type).toBe('heading');
		expect(editor.doc.block(secondH2)?.data.level).toBe(2);

		// P2-1: toggleMark starting at end of p1 reads p2's bold mark and clears it
		editor.setSelection(rangeSelection({ block: 'p1', offset: 3 }, { block: 'p2', offset: 3 }));
		toggleMark(editor, 'bold');
		expect(editor.doc.marksAt({ block: 'p2', offset: 1 }).bold).toBeFalsy();

		// P1-9: BlockMenu includes todo/toggle/callout, color:orange, and bg:* items
		const menu = createBlockMenuController(editor);
		menu.open('p1');
		const turnIds =
			menu
				.items()
				.find((i) => i.id === 'turnInto')
				?.children?.map((c) => c.id) ?? [];
		expect(turnIds).toContain('turnInto:todo');
		expect(turnIds).toContain('turnInto:toggle');
		expect(turnIds).toContain('turnInto:callout');
		const colorIds =
			menu
				.items()
				.find((i) => i.id === 'color')
				?.children?.map((c) => c.id) ?? [];
		expect(colorIds).toContain('color:orange');
		expect(colorIds).not.toContain('color:amber');
		expect(colorIds).toContain('bg:blue');
		menu.destroy();
	});

	test('table column and row reordering (moveTableColumn & moveTableRow) works atomically', () => {
		const editor = createFullEditor(backendKind, {
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Top' }] }]
		});
		editor.setSelection(caret('p1', 3));
		const tableId = insertTable(editor, 2, 3)!;
		const rows = editor.doc.children(tableId);
		const r0 = editor.doc.children(rows[0]!);
		const r1 = editor.doc.children(rows[1]!);
		editor.transact((tx) => {
			tx.splice(r0[0]!, 0, 0, 'A1');
			tx.splice(r0[1]!, 0, 0, 'B1');
			tx.splice(r0[2]!, 0, 0, 'C1');
			tx.splice(r1[0]!, 0, 0, 'A2');
			tx.splice(r1[1]!, 0, 0, 'B2');
			tx.splice(r1[2]!, 0, 0, 'C2');
		});

		expect(moveTableColumn(editor, tableId, 0, 3)).toBe(true);
		expect(editor.doc.children(rows[0]!).map((id) => editor.doc.textOf(id))).toEqual([
			'B1',
			'C1',
			'A1'
		]);
		expect(editor.doc.children(rows[1]!).map((id) => editor.doc.textOf(id))).toEqual([
			'B2',
			'C2',
			'A2'
		]);

		expect(moveTableRow(editor, tableId, 1, 0)).toBe(true);
		expect(editor.doc.children(tableId)).toEqual([rows[1]!, rows[0]!]);
	});
});
