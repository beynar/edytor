import { describe, expect, it } from 'vitest';
import { pasteDataTransfer } from '../../lib/commands/clipboard.js';
import { parseHtmlToBlocks } from '../../lib/commands/html.js';
import { deleteBackward, insertText, splitBlock } from '../../lib/commands/text.js';
import { createEditor } from '../../lib/core/editor.js';
import { blocksSelection, caret, rangeSelection } from '../../lib/core/selection.js';
import { createBlockMenuController } from '../../lib/plugins/chrome.js';
import { codePlugin } from '../../lib/plugins/code.js';
import { columnsPlugin } from '../../lib/plugins/columns.js';
import {
	equationPlugin,
	insertEquation,
	insertInlineEquation
} from '../../lib/plugins/equation.js';
import { markdownShortcutsPlugin } from '../../lib/plugins/markdownShortcuts.js';
import {
	insertImage,
	insertUploadedFiles,
	isMediaUploading,
	mediaPlugin,
	mediaUploaderOf
} from '../../lib/plugins/media.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
import { insertTable, tablePlugin } from '../../lib/plugins/table.js';
import { tocPlugin } from '../../lib/plugins/toc.js';
import { createView } from '../../lib/view/view.js';
import { defaultSlashItems } from '../../../registry/edytor/chrome/plugins.js';

const fireKey = (
	host: HTMLElement,
	key: string,
	mods: {
		metaKey?: boolean;
		ctrlKey?: boolean;
		shiftKey?: boolean;
		altKey?: boolean;
		code?: string;
	} = {}
) => {
	const ev = new KeyboardEvent('keydown', {
		key,
		code: mods.code ?? '',
		metaKey: Boolean(mods.metaKey),
		ctrlKey: Boolean(mods.ctrlKey),
		shiftKey: Boolean(mods.shiftKey),
		altKey: Boolean(mods.altKey),
		bubbles: true,
		cancelable: true
	});
	host.dispatchEvent(ev);
	return ev;
};

describe('Notion parity — Lot 1: shortcuts & equations', () => {
	it('Mod+D duplicates single and multi-block selections; Mod+Shift+ArrowUp/Down reorders blocks', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', runs: [{ text: 'First' }] },
					{ id: 'b', type: 'paragraph', runs: [{ text: 'Second' }] },
					{ id: 'c', type: 'paragraph', runs: [{ text: 'Third' }] }
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		try {
			editor.setSelection(caret('b', 2));
			fireKey(host, 'd', { ctrlKey: true });
			expect(editor.doc.children(null).length).toBe(4);
			const dupId = editor.doc.children(null)[2]!;
			expect(editor.doc.textOf(dupId)).toBe('Second');

			// Move duplicated block up then down via Mod+Shift+ArrowUp / ArrowDown
			editor.setSelection(caret(dupId, 0));
			fireKey(host, 'ArrowUp', { ctrlKey: true, shiftKey: true });
			expect(editor.doc.children(null)[1]).toBe(dupId);

			fireKey(host, 'ArrowDown', { ctrlKey: true, shiftKey: true });
			expect(editor.doc.children(null)[2]).toBe(dupId);

			// Multi-block selection: duplicate & move down
			editor.setSelection(blocksSelection(['a', 'b']));
			fireKey(host, 'd', { ctrlKey: true });
			expect(editor.doc.children(null).length).toBe(6);
			expect(editor.selection?.kind).toBe('blocks');
			expect(editor.selection?.kind === 'blocks' ? editor.selection.ids.length : 0).toBe(2);
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});

	it('Mod+Alt+0..9 converts block types, clears metadata on Mod+Alt+0, and ignores Windows AltGr characters', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Item' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		try {
			editor.setSelection(caret('p1', 0));
			const expected: Array<[string, string]> = [
				['4', 'todo'],
				['5', 'bullet'],
				['6', 'ordered'],
				['7', 'toggle'],
				['8', 'code'],
				['9', 'quote'],
				['0', 'paragraph']
			];
			for (const [digit, type] of expected) {
				fireKey(host, digit, { ctrlKey: true, altKey: true, code: `Digit${digit}` });
				expect(editor.doc.block('p1')?.type).toBe(type);
			}
			// Mod+Alt+0 clears leftover block metadata (checked/icon/tone/open/language)
			editor.transact((tx) => {
				tx.patch('p1', { type: 'callout', data: { icon: '🚀', tone: 'blue' } });
			});
			fireKey(host, '0', { ctrlKey: true, altKey: true, code: 'Digit0' });
			expect(editor.doc.block('p1')?.type).toBe('paragraph');
			expect(editor.doc.block('p1')?.data.icon).toBeUndefined();
			expect(editor.doc.block('p1')?.data.tone).toBeUndefined();

			// Windows AltGr (ctrlKey + altKey with symbol key like '{' on Digit7 or '@' on Digit0)
			// must NEVER hijack typing to convert blocks
			editor.transact((tx) => {
				tx.patch('p1', { type: 'heading', data: { level: 2 } });
			});
			const altGrEv = fireKey(host, '@', { ctrlKey: true, altKey: true, code: 'Digit0' });
			expect(altGrEv.defaultPrevented).toBe(false);
			expect(editor.doc.block('p1')?.type).toBe('heading');
			const braceEv = fireKey(host, '{', { ctrlKey: true, altKey: true, code: 'Digit7' });
			expect(braceEv.defaultPrevented).toBe(false);
			expect(editor.doc.block('p1')?.type).toBe('heading');
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});

	it('Mod+/ dispatches edytor:open-block-menu with the active block id', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		let openedBlockId: string | null = null;
		host.addEventListener('edytor:open-block-menu', (ev) => {
			openedBlockId = (ev as CustomEvent<{ blockId?: string }>).detail?.blockId ?? null;
		});
		try {
			editor.setSelection(caret('p1', 2));
			fireKey(host, '/', { ctrlKey: true });
			expect(openedBlockId).toBe('p1');
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});

	it('renders clickable placeholders for empty block & inline equations, handles Enter & Mod+Shift+E', () => {
		const editor = createEditor({
			plugins: [richTextPlugin(), equationPlugin({ katex: false })],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'x^2 + y^2' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		const events: Array<{ blockId?: string; atomId?: string }> = [];
		let preventOpen = true;
		host.addEventListener('edytor:open-equation', (ev) => {
			events.push((ev as CustomEvent<{ blockId?: string; atomId?: string }>).detail);
			if (preventOpen) ev.preventDefault();
		});
		try {
			// Empty block equation placeholder
			const eqId = insertEquation(editor, '')!;
			const ph = host.querySelector(
				`[data-edytor-block="${eqId}"] [data-edytor-equation-placeholder]`
			);
			expect(ph?.textContent).toContain('Add a TeX equation');

			// Enter on selected block equation dispatches edytor:open-equation & does NOT add paragraph when handled
			editor.setSelection(blocksSelection([eqId]));
			const countBefore = editor.doc.children(null).length;
			fireKey(host, 'Enter');
			expect(events.at(-1)?.blockId).toBe(eqId);
			expect(editor.doc.children(null).length).toBe(countBefore);

			// Headless fallback (unhandled event): Enter inserts a paragraph below
			preventOpen = false;
			fireKey(host, 'Enter');
			expect(editor.doc.children(null).length).toBe(countBefore + 1);
			preventOpen = true;

			// Mod+Shift+E wraps selected text into inline equation and opens editor
			editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 9 }));
			fireKey(host, 'E', { ctrlKey: true, shiftKey: true });
			const lastEv = events.at(-1);
			expect(lastEv?.blockId).toBe('p1');
			expect(lastEv?.atomId).toBeTruthy();
			const inlineEl = host.querySelector('[data-edytor-inline-equation]');
			expect(inlineEl?.getAttribute('data-tex')).toBe('x^2 + y^2');

			// Empty inline equation renders placeholder
			insertInlineEquation(editor, '');
			const inlinePh = host.querySelector(
				'[data-edytor-inline-equation][data-tex=""] [data-edytor-equation-placeholder]'
			);
			expect(inlinePh?.textContent).toBe('New equation');
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});

	it('defaultSlashItems includes inlineEquation and never places a text caret inside a void block', () => {
		const items = defaultSlashItems();
		const eqItem = items.find((i) => i.id === 'equation');
		const inlineEqItem = items.find((i) => i.id === 'inlineEquation');
		const imgItem = items.find((i) => i.id === 'image');
		const divItem = items.find((i) => i.id === 'divider');
		expect(eqItem).toBeTruthy();
		expect(inlineEqItem).toBeTruthy();

		const editor = createEditor({
			plugins: [richTextPlugin(), equationPlugin({ katex: false }), mediaPlugin(), tocPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Non empty' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		try {
			editor.setSelection(caret('p1', 9));
			imgItem!.run(editor, 'p1');
			expect(editor.selection?.kind).toBe('blocks');
			const imgId = editor.selection?.kind === 'blocks' ? editor.selection.ids[0] : '';
			expect(editor.doc.block(imgId ?? '')?.type).toBe('image');

			editor.setSelection(caret('p1', 9));
			divItem!.run(editor, 'p1');
			expect(editor.selection?.kind).toBe('range');
			const afterDivId = editor.selection?.kind === 'range' ? editor.selection.focus.block : '';
			expect(editor.doc.block(afterDivId)?.type).toBe('paragraph');

			// Block equation from slash inserts empty tex (not hardcoded E = mc^2)
			editor.setSelection(caret(afterDivId, 0));
			eqItem!.run(editor, afterDivId);
			expect(editor.doc.block(afterDivId)?.type).toBe('equation');
			expect(editor.doc.block(afterDivId)?.data.tex).toBe('');
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});
});

describe('Notion parity — Lot 2: BlockMenu & multi-block actions', () => {
	it('disables Color on non-colorable blocks (table, divider, image, equation, code, columns, toc)', () => {
		const editor = createEditor({
			plugins: [
				richTextPlugin(),
				codePlugin(),
				tablePlugin(),
				columnsPlugin(),
				equationPlugin({ katex: false }),
				mediaPlugin(),
				tocPlugin()
			],
			initial: {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [{ text: 'Text' }] },
					{ id: 'd1', type: 'divider' },
					{ id: 'i1', type: 'image', data: { src: 'https://example.com/a.png' } },
					{ id: 'e1', type: 'equation', data: { tex: 'x' } },
					{ id: 'c1', type: 'code', runs: [{ text: 'const x = 1;' }] },
					{ id: 't1', type: 'toc' }
				]
			}
		});
		const tblId = insertTable(editor, 2, 2)!;
		const menu = createBlockMenuController(editor);
		try {
			menu.open('p1');
			expect(menu.items().find((i) => i.id === 'color')?.disabled).toBe(false);
			menu.close('escape');

			for (const id of ['d1', 'i1', 'e1', 'c1', 't1', tblId]) {
				menu.open(id);
				expect(menu.items().find((i) => i.id === 'color')?.disabled, `block ${id}`).toBe(true);
				menu.close('escape');
			}
		} finally {
			menu.destroy();
			editor.destroy();
		}
	});

	it('applies turnInto, color, duplicate, move, and delete to multi-block selections', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', runs: [{ text: 'A' }] },
					{ id: 'b', type: 'paragraph', runs: [{ text: 'B' }] },
					{ id: 'c', type: 'paragraph', runs: [{ text: 'C' }] }
				]
			}
		});
		const menu = createBlockMenuController(editor);
		try {
			editor.setSelection(blocksSelection(['a', 'b']));
			menu.open('a');
			expect(menu.activate('color:blue')).toBe(true);
			expect(editor.doc.block('a')?.data.color).toBe('blue');
			expect(editor.doc.block('b')?.data.color).toBe('blue');
			expect(editor.doc.block('c')?.data.color).toBeUndefined();

			editor.setSelection(blocksSelection(['a', 'b']));
			menu.open('b');
			expect(menu.activate('turnInto:bullet')).toBe(true);
			expect(editor.doc.block('a')?.type).toBe('bullet');
			expect(editor.doc.block('b')?.type).toBe('bullet');

			editor.setSelection(blocksSelection(['a', 'b']));
			menu.open('a');
			expect(menu.activate('moveDown')).toBe(true);
			expect(editor.doc.children(null)).toEqual(['c', 'a', 'b']);

			editor.setSelection(blocksSelection(['a', 'b']));
			menu.open('a');
			expect(menu.activate('duplicate')).toBe(true);
			expect(editor.doc.children(null).length).toBe(5);

			const dups = editor.doc.children(null).slice(3);
			editor.setSelection(blocksSelection(dups));
			menu.open(dups[0]!);
			expect(menu.activate('delete')).toBe(true);
			expect(editor.doc.children(null)).toEqual(['c', 'a', 'b']);
		} finally {
			menu.destroy();
			editor.destroy();
		}
	});

	it('exposes Change icon on callout in BlockMenu and dispatches edytor:callout-icon', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: {
				children: [{ id: 'co1', type: 'callout', data: { icon: '💡' }, runs: [{ text: 'Note' }] }]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		const menu = createBlockMenuController(editor);
		let pickerBlockId: string | null = null;
		host.addEventListener('edytor:callout-icon', (ev) => {
			pickerBlockId = (ev as CustomEvent<{ blockId?: string }>).detail?.blockId ?? null;
		});
		try {
			menu.open('co1');
			const iconItem = menu.items().find((i) => i.id === 'callout.icon');
			expect(iconItem?.label).toBe('Change icon');
			expect(menu.activate('callout.icon')).toBe(true);
			expect(pickerBlockId).toBe('co1');
		} finally {
			menu.destroy();
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});
});

const makeDt = (plain: string, html = ''): DataTransfer =>
	({
		files: [] as unknown as FileList,
		getData: (mime: string) => (mime === 'text/plain' ? plain : mime === 'text/html' ? html : '')
	}) as DataTransfer;

describe('Notion parity — Lot 3: editing, HTML tables, and markdown', () => {
	it('clears callout/toggle metadata on reset to paragraph and outdents nested paragraphs first', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: {
				children: [
					{
						id: 'co',
						type: 'callout',
						data: { icon: '🚀', tone: 'blue' },
						runs: [{ text: 'Title' }],
						children: [{ id: 'kid', type: 'paragraph', runs: [{ text: 'Body' }] }]
					},
					{
						id: 'tg',
						type: 'toggle',
						data: { open: true },
						runs: []
					}
				]
			}
		});
		try {
			// Backspace at offset 0 of paragraph inside callout outdents it instead of merging into callout title
			editor.setSelection(caret('kid', 0));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.parentOf('kid')).toBeNull();
			expect(editor.doc.textOf('co')).toBe('Title');
			expect(editor.doc.textOf('kid')).toBe('Body');

			// Backspace at offset 0 of callout resets to paragraph AND strips icon/tone
			editor.setSelection(caret('co', 0));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.block('co')?.type).toBe('paragraph');
			expect(editor.doc.block('co')?.data.icon).toBeUndefined();
			expect(editor.doc.block('co')?.data.tone).toBeUndefined();

			// Backspace at offset 0 of toggle resets to paragraph AND strips open
			editor.setSelection(caret('tg', 0));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.block('tg')?.type).toBe('paragraph');
			expect(editor.doc.block('tg')?.data.open).toBeUndefined();

			// Enter on empty callout strips icon/tone too
			editor.transact((tx) => {
				tx.patch('tg', { type: 'callout', data: { icon: '🔥', tone: 'red' } });
			});
			editor.setSelection(caret('tg', 0));
			expect(splitBlock(editor)).toBe(true);
			expect(editor.doc.block('tg')?.type).toBe('paragraph');
			expect(editor.doc.block('tg')?.data.icon).toBeUndefined();
			expect(editor.doc.block('tg')?.data.tone).toBeUndefined();
		} finally {
			editor.destroy();
		}
	});

	it('parses and pastes HTML <table> into real table blocks with headerRow and inline marks', () => {
		const html = `<table><thead><tr><th><b>Name</b></th><th><i>Role</i></th></tr></thead><tbody><tr><td>Alice</td><td><p>Dev</p><p><a href="https://edytor.dev">Site</a></p></td></tr><tr><td>Bob</td></tr></tbody></table>`;
		const specs = parseHtmlToBlocks(html);
		expect(specs).toHaveLength(1);
		expect(specs[0]?.type).toBe('table');
		expect(specs[0]?.data?.headerRow).toBe(true);
		expect(specs[0]?.children).toHaveLength(3);
		expect(specs[0]?.children?.[2]?.children).toHaveLength(2); // ragged row padded

		const editor = createEditor({
			plugins: [richTextPlugin(), tablePlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
		});
		try {
			editor.setSelection(caret('p1', 0));
			expect(pasteDataTransfer(editor, makeDt('Name\tRole', html))).toBe(true);
			const top = editor.doc.children(null);
			expect(top).toHaveLength(1);
			const tblId = top[0]!;
			expect(editor.doc.block(tblId)?.type).toBe('table');
			expect(editor.doc.block(tblId)?.data.headerRow).toBe(true);
			const rows = editor.doc.children(tblId);
			expect(rows).toHaveLength(3);
			const r0Cells = editor.doc.children(rows[0]!);
			expect(editor.doc.textOf(r0Cells[0]!)).toBe('Name');
			expect(editor.doc.block(r0Cells[0]!)?.runs[0]).toMatchObject({
				text: 'Name',
				marks: { bold: true }
			});
			const r1Cells = editor.doc.children(rows[1]!);
			expect(editor.doc.textOf(r1Cells[1]!)).toBe('Dev\nSite');
		} finally {
			editor.destroy();
		}

		// Graceful fallback when tablePlugin is not installed
		const plainEd = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [] }] }
		});
		try {
			plainEd.setSelection(caret('p1', 0));
			expect(pasteDataTransfer(plainEd, makeDt('Name\tRole', html))).toBe(true);
			expect(plainEd.doc.textOf('p1')).toContain('Alice');
		} finally {
			plainEd.destroy();
		}
	});

	it('supports _italic_, __bold__, and >> toggle without breaking snake_case or > quote', () => {
		const editor = createEditor({
			plugins: [richTextPlugin(), markdownShortcutsPlugin()],
			initial: {
				children: [
					{ id: 'p1', type: 'paragraph', runs: [] },
					{ id: 'p2', type: 'paragraph', runs: [] },
					{ id: 'p3', type: 'paragraph', runs: [] }
				]
			}
		});
		try {
			// Live typing: _italic_, __bold__, and snake_case untouched
			editor.setSelection(caret('p1', 0));
			for (const ch of 'foo_bar_baz _ital_ __bold__') insertText(editor, ch);
			const runs = editor.doc.block('p1')!.runs;
			expect(editor.doc.textOf('p1')).toBe('foo_bar_baz ital bold');
			expect(runs.find((r) => !('atom' in r) && r.text === 'ital')).toMatchObject({
				marks: { italic: true }
			});
			expect(runs.find((r) => !('atom' in r) && r.text === 'bold')).toMatchObject({
				marks: { bold: true }
			});

			// >> creates toggle, > keeps quote
			editor.setSelection(caret('p2', 0));
			for (const ch of '>> ') insertText(editor, ch);
			expect(editor.doc.block('p2')?.type).toBe('toggle');

			editor.setSelection(caret('p3', 0));
			for (const ch of '> ') insertText(editor, ch);
			expect(editor.doc.block('p3')?.type).toBe('quote');

			// Markdown paste with _italic_, __bold__, and snake_case
			editor.setSelection(caret('p1', editor.doc.lengthOf('p1')));
			expect(pasteDataTransfer(editor, makeDt(' my_var_name _em_ __strong__'))).toBe(true);
			expect(editor.doc.textOf('p1')).toContain('my_var_name em strong');

			// URLs with underscore path segments and Unicode words must not trigger italic
			editor.setSelection(caret('p1', editor.doc.lengthOf('p1')));
			expect(pasteDataTransfer(editor, makeDt(' https://x.com/_a_/b naïve_x_'))).toBe(true);
			expect(editor.doc.textOf('p1')).toContain('https://x.com/_a_/b naïve_x_');
		} finally {
			editor.destroy();
		}
	});

	it('merges middle children inside a callout/toggle on Backspace (only first child outdents)', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: {
				children: [
					{
						id: 'co',
						type: 'callout',
						data: { icon: '💡' },
						runs: [{ text: 'Title' }],
						children: [
							{ id: 'c1', type: 'paragraph', runs: [{ text: 'one' }] },
							{ id: 'c2', type: 'paragraph', runs: [{ text: 'two' }] },
							{ id: 'c3', type: 'paragraph', runs: [{ text: 'three' }] }
						]
					}
				]
			}
		});
		try {
			// Backspace at offset 0 of middle child merges into previous sibling inside the callout
			editor.setSelection(caret('c2', 0));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.children('co')).toEqual(['c1', 'c3']);
			expect(editor.doc.textOf('c1')).toBe('onetwo');
			expect(editor.doc.children('c1')).toEqual([]);

			// Backspace at offset 0 of first child outdents it out of the callout
			editor.setSelection(caret('c1', 0));
			expect(deleteBackward(editor)).toBe(true);
			expect(editor.doc.parentOf('c1')).toBeNull();
		} finally {
			editor.destroy();
		}
	});

	it('preserves colspan, rowspan, and nested table text when pasting HTML tables', () => {
		const html = `<table>
			<tr><td colspan="2">A</td><td>B</td></tr>
			<tr><td rowspan="2">P</td><td>Q</td><td>R</td></tr>
			<tr><td>S</td><td><table><tr><td>nested</td></tr></table></td></tr>
		</table>`;
		const specs = parseHtmlToBlocks(html);
		expect(specs).toHaveLength(1);
		const grid = specs[0]!.children!.map((row) =>
			row.children!.map((cell) =>
				(cell.runs ?? []).map((r) => ('atom' in r ? '' : r.text)).join('')
			)
		);
		expect(grid).toEqual([
			['A', '', 'B'],
			['P', 'Q', 'R'],
			['', 'S', 'nested']
		]);
		expect(specs[0]!.children![0]!.children![0]!.data).toEqual({ colspan: 2 });
		expect(specs[0]!.children![0]!.children![1]!.data).toBeUndefined();
		expect(specs[0]!.children![1]!.children![0]!.data).toEqual({ rowspan: 2 });
		expect(specs[0]!.children![2]!.children![0]!.data).toBeUndefined();
	});

	it('inserts void media after the end of a multi-block range, guards Mod+Shift+E in code, and tracks media uploads', async () => {
		let resolveUpload!: (url: string) => void;
		const uploadFn = () =>
			new Promise<string>((resolve) => {
				resolveUpload = resolve;
			});
		const editor = createEditor({
			plugins: [
				richTextPlugin(),
				codePlugin(),
				equationPlugin(),
				mediaPlugin({ upload: uploadFn })
			],
			initial: {
				children: [
					{ id: 'a', type: 'paragraph', runs: [{ text: 'Alpha' }] },
					{ id: 'b', type: 'paragraph', runs: [{ text: 'Beta' }] },
					{ id: 'c', type: 'paragraph', runs: [{ text: 'Gamma' }] },
					{ id: 'cd', type: 'code', data: { language: 'js' }, runs: [{ text: 'const x = 1;' }] }
				]
			}
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		try {
			// M2: insertImage with forward multi-block range lands after 'c', not between 'a' and 'b'
			editor.setSelection(rangeSelection({ block: 'a', offset: 1 }, { block: 'c', offset: 2 }));
			const imgId = insertImage(editor, 'https://example.com/pic.png');
			expect(imgId).toBeTruthy();
			const top = editor.doc.children(null);
			expect(top.slice(0, 4)).toEqual(['a', 'b', 'c', imgId]);

			// M3: Mod+Shift+E inside code block is ignored (no \uFFFC atom injected)
			editor.setSelection(caret('cd', 3));
			const ev = fireKey(host, 'E', { ctrlKey: true, shiftKey: true });
			expect(ev.defaultPrevented).toBe(false);
			expect(editor.doc.textOf('cd')).toBe('const x = 1;');

			// H3 & M4: mediaUploaderOf exposes the single registered uploader; isMediaUploading tracks in-flight upload
			expect(mediaUploaderOf(editor, 'image')).toBe(uploadFn);
			editor.setSelection(caret('a', 0));
			const file = new File(['abc'], 'photo.png', { type: 'image/png' });
			expect(insertUploadedFiles(editor, [file])).toBe(true);
			const uploadedId = editor.selection?.kind === 'blocks' ? editor.selection.ids[0] : undefined;
			expect(uploadedId).toBeTruthy();
			expect(isMediaUploading(editor, uploadedId!)).toBe(true);
			resolveUpload('https://example.com/uploaded.png');
			await Promise.resolve();
			await Promise.resolve();
			expect(isMediaUploading(editor, uploadedId!)).toBe(false);
			expect(editor.doc.block(uploadedId!)?.data.src).toBe('https://example.com/uploaded.png');
		} finally {
			view.destroy();
			host.remove();
			editor.destroy();
		}
	});
});
