import { describe, expect, it } from 'vitest';
import { createEditor } from '../../lib/core/editor.js';
import { blocksSelection, caret, rangeSelection } from '../../lib/core/selection.js';
import {
	equationPlugin,
	insertEquation,
	insertInlineEquation
} from '../../lib/plugins/equation.js';
import { mediaPlugin } from '../../lib/plugins/media.js';
import { richTextPlugin } from '../../lib/plugins/richText.js';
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

	it('Mod+Alt+0..9 converts block types including macOS Option+Digit key codes', () => {
		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Item' }] }] }
		});
		const host = document.createElement('div');
		document.body.appendChild(host);
		const view = createView(editor, host);
		try {
			editor.setSelection(caret('p1', 0));
			const expected: Array<[string, string, string]> = [
				['4', '¢', 'todo'],
				['5', '∞', 'bullet'],
				['6', '§', 'ordered'],
				['7', '¶', 'toggle'],
				['8', '•', 'code'],
				['9', 'ª', 'quote'],
				['0', 'º', 'paragraph']
			];
			for (const [digit, macKey, type] of expected) {
				fireKey(host, macKey, { ctrlKey: true, altKey: true, code: `Digit${digit}` });
				expect(editor.doc.block('p1')?.type).toBe(type);
			}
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
