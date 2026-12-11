// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import {
	addTableColumn,
	addTableRow,
	announce,
	announcerPlugin,
	caret,
	codePlugin,
	createEditor,
	createLocalBackend,
	deleteTableColumn,
	deleteTableRow,
	inputRulesPlugin,
	insertTable,
	insertText,
	pluginKey,
	richTextPlugin,
	setBlockType,
	tablePlugin
} from '../../lib/core-entry.js';
import Edytor from '../../lib/svelte/Edytor.svelte';
import EdytorView from '../../lib/svelte/EdytorView.svelte';

describe('inputRulesPlugin', () => {
	test('replaces matched text on single-block insertion', () => {
		const editor = createEditor({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello -' }] }] },
			plugins: [
				inputRulesPlugin([
					{
						match: /--$/,
						handler: ({ tx, blockId, from, to }) => {
							tx.ops.splice(0, tx.ops.length, {
								op: 'splice',
								block: blockId,
								offset: from,
								del: to - from - 1,
								ins: '—'
							});
							tx.select(caret(blockId, from + 1));
						}
					}
				])
			]
		});

		editor.setSelection(caret('p1', 7));
		insertText(editor, '-');
		expect(editor.doc.textOf('p1')).toBe('hello —');
		expect(editor.selection).toEqual(caret('p1', 7));
		editor.destroy();
	});

	test('skips code blocks by default unless code is explicitly in blockTypes', () => {
		let defaultHits = 0;
		let codeHits = 0;
		const editor = createEditor({
			initial: {
				children: [
					{ id: 'c1', type: 'code', runs: [{ text: '-' }] },
					{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: '-' }] }
				]
			},
			plugins: [
				richTextPlugin(),
				codePlugin(),
				inputRulesPlugin([
					{
						match: /--$/,
						handler: () => {
							defaultHits++;
						}
					},
					{
						match: /->$/,
						blockTypes: ['code'],
						handler: ({ tx, blockId, from, to }) => {
							codeHits++;
							tx.ops.splice(0, tx.ops.length, {
								op: 'splice',
								block: blockId,
								offset: from,
								del: to - from - 1,
								ins: '→'
							});
						}
					}
				])
			]
		});

		editor.setSelection(caret('c1', 1));
		insertText(editor, '-');
		expect(defaultHits).toBe(0);
		expect(editor.doc.textOf('c1')).toBe('--');

		editor.setSelection(caret('h1', 1));
		insertText(editor, '-');
		expect(defaultHits).toBe(1);

		editor.setSelection(caret('c1', 2));
		insertText(editor, '>');
		expect(codeHits).toBe(1);
		expect(editor.doc.textOf('c1')).toBe('-→');
		editor.destroy();
	});

	test('continues to next rule when handler returns false and stops when handled', () => {
		const calls: string[] = [];
		const editor = createEditor({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'foo' }] }] },
			plugins: [
				inputRulesPlugin([
					{
						match: /foo!$/,
						handler: () => {
							calls.push('first-declined');
							return false;
						}
					},
					{
						match: /foo!$/,
						handler: ({ tx, blockId, from, to }) => {
							calls.push('second-handled');
							tx.ops.splice(0, tx.ops.length, {
								op: 'splice',
								block: blockId,
								offset: from,
								del: to - from - 1,
								ins: 'BAR'
							});
						}
					},
					{
						match: /foo!$/,
						handler: () => {
							calls.push('third-unreached');
						}
					}
				])
			]
		});

		editor.setSelection(caret('p1', 3));
		insertText(editor, '!');
		expect(calls).toEqual(['first-declined', 'second-handled']);
		expect(editor.doc.textOf('p1')).toBe('BAR');
		editor.destroy();
	});
});

describe('pluginKey', () => {
	test('supports get, set, update, delete, subscribe, and isolates multiple editors', () => {
		const key = pluginKey<number>('counter');
		expect(key.name).toBe('counter');

		const ed1 = createEditor();
		const ed2 = createEditor();

		expect(key.get(ed1)).toBeUndefined();
		expect(key.delete(ed1)).toBe(false);

		const seen1: (number | undefined)[] = [];
		const seen2: (number | undefined)[] = [];
		const off1 = key.subscribe(ed1, (v) => seen1.push(v));
		const off2 = key.subscribe(ed2, (v) => seen2.push(v));

		expect(key.set(ed1, 1)).toBe(1);
		expect(key.get(ed1)).toBe(1);
		expect(key.get(ed2)).toBeUndefined();

		expect(key.update(ed1, (prev) => (prev ?? 0) + 4)).toBe(5);
		expect(key.get(ed1)).toBe(5);
		expect(key.set(ed2, 10)).toBe(10);

		expect(key.delete(ed1)).toBe(true);
		expect(key.get(ed1)).toBeUndefined();
		expect(key.delete(ed1)).toBe(false);

		// Subscriber remains active after delete until explicitly unsubscribed
		key.set(ed1, 7);
		off1();
		key.set(ed1, 8);
		off2();

		expect(seen1).toEqual([1, 5, undefined, 7]);
		expect(seen2).toEqual([10]);

		ed1.destroy();
		ed2.destroy();
	});
});

describe('announcerPlugin', () => {
	test('mounts polite status live region, announces block type, table, undo/redo, custom announce, and cleans up on destroy', () => {
		const container = document.createElement('div');
		document.body.appendChild(container);

		const editor = createEditor({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }] },
			plugins: [richTextPlugin(), tablePlugin(), announcerPlugin({ container })]
		});

		const live = container.querySelector('[role="status"]') as HTMLElement | null;
		expect(live).not.toBeNull();
		expect(live?.getAttribute('aria-live')).toBe('polite');
		expect(live?.getAttribute('aria-atomic')).toBe('true');

		setBlockType(editor, 'p1', 'heading');
		expect(live?.textContent).toBe('Converted to heading');

		editor.undo();
		expect(live?.textContent).toBe('Undone');

		editor.redo();
		expect(live?.textContent).toBe('Redone');

		editor.setSelection(caret('p1', 5));
		const tableId = insertTable(editor, 2, 2)!;
		const rowId = addTableRow(editor, tableId)!;
		expect(live?.textContent).toBe('Table row added');

		addTableColumn(editor, tableId);
		expect(live?.textContent).toBe('Table column added');

		deleteTableColumn(editor, tableId, 0);
		expect(live?.textContent).toBe('Table column deleted');

		deleteTableRow(editor, rowId);
		expect(live?.textContent).toBe('Table row deleted');

		announce(editor, 'Custom status');
		expect(live?.textContent).toBe('Custom status');

		// Repeated identical announcement stays intact
		announce(editor, 'Custom status');
		expect(live?.textContent).toBe('Custom status');

		editor.destroy();
		expect(container.querySelector('[role="status"]')).toBeNull();
		container.remove();
	});

	test('supports custom labels', () => {
		const container = document.createElement('div');
		document.body.appendChild(container);

		const editor = createEditor({
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hi' }] }] },
			plugins: [
				richTextPlugin(),
				announcerPlugin({
					container,
					labels: {
						blockTypeChanged: (t) => `Bloc: ${t}`,
						undo: 'Annulé',
						redo: 'Rétabli'
					}
				})
			]
		});

		const live = container.querySelector('[role="status"]')!;
		setBlockType(editor, 'p1', 'quote');
		expect(live.textContent).toBe('Bloc: quote');

		editor.undo();
		expect(live.textContent).toBe('Annulé');

		editor.redo();
		expect(live.textContent).toBe('Rétabli');

		editor.destroy();
		container.remove();
	});
});

describe('explicit ARIA props on Svelte components', () => {
	test('forwards id, aria-labelledby, and aria-describedby on <Edytor> and <EdytorView>', () => {
		const t1 = document.createElement('div');
		document.body.appendChild(t1);
		const app1 = mount(Edytor, {
			target: t1,
			props: {
				id: 'edytor-main',
				'aria-label': 'Notes',
				'aria-labelledby': 'notes-heading',
				'aria-describedby': 'notes-help'
			}
		});
		flushSync();

		const host1 = t1.querySelector('[data-edytor]') as HTMLElement | null;
		expect(host1?.id).toBe('edytor-main');
		expect(host1?.getAttribute('aria-label')).toBe('Notes');
		expect(host1?.getAttribute('aria-labelledby')).toBe('notes-heading');
		expect(host1?.getAttribute('aria-describedby')).toBe('notes-help');

		void unmount(app1);
		t1.remove();

		const t2 = document.createElement('div');
		document.body.appendChild(t2);
		const backend = createLocalBackend();
		const app2 = mount(EdytorView, {
			target: t2,
			props: {
				backend,
				id: 'edytor-view',
				'aria-labelledby': 'view-heading',
				'aria-describedby': 'view-help'
			}
		});
		flushSync();

		const host2 = t2.querySelector('[data-edytor]') as HTMLElement | null;
		expect(host2?.id).toBe('edytor-view');
		expect(host2?.getAttribute('aria-labelledby')).toBe('view-heading');
		expect(host2?.getAttribute('aria-describedby')).toBe('view-help');

		void unmount(app2);
		backend.destroy();
		t2.remove();
	});
});
