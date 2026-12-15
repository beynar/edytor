// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createCrdtBackend } from '../../lib/collab-entry.js';
import {
	blocksSelection,
	caret,
	codePlugin,
	columnsPlugin,
	createBlockMenuController,
	createEditor,
	createLocalBackend,
	createSlashMenuController,
	createToolbarController,
	createView,
	insertText,
	moveBlocks,
	nestBlock,
	pasteDataTransfer,
	rangeSelection,
	richTextPlugin,
	setBlockData,
	tablePlugin
} from '../../lib/core-entry.js';
import { filePlugin } from '../../lib/plugins/media.js';
import { attachBlockDnd, dndPlugin } from '../../lib/plugins/dnd.js';
import {
	createFindController,
	findControllerOf,
	findMatches,
	findPlugin
} from '../../lib/plugins/find.js';
import { attachMarquee } from '../../lib/plugins/marquee.js';
import { createTocController, tocEntries, tocPlugin } from '../../lib/plugins/toc.js';
import { createOverlay } from '../../lib/view/overlay.js';

const backends = [
	['local', () => createLocalBackend()],
	['crdt', () => createCrdtBackend()]
] as const;

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
	({
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		x: left,
		y: top,
		toJSON: () => ({})
	}) as DOMRect;

const mockRect = (el: Element, r: DOMRect) => {
	el.getBoundingClientRect = () => r;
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

const modKey = () =>
	typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '')
		? { metaKey: true }
		: { ctrlKey: true };

const makeDragEvent = (
	type: string,
	init: { clientX?: number; clientY?: number; dataTransfer?: DataTransfer } = {}
): DragEvent => {
	const ev = new MouseEvent(type, {
		bubbles: true,
		cancelable: true,
		clientX: init.clientX ?? 0,
		clientY: init.clientY ?? 0
	}) as unknown as DragEvent;
	if (init.dataTransfer) {
		Object.defineProperty(ev, 'dataTransfer', { value: init.dataTransfer });
	}
	return ev;
};

const makeDataTransfer = (): DataTransfer => {
	const store = new Map<string, string>();
	return {
		effectAllowed: 'all',
		dropEffect: 'none',
		get types() {
			return [...store.keys()];
		},
		setData: (k: string, v: string) => {
			store.set(k, v);
		},
		getData: (k: string) => store.get(k) ?? ''
	} as unknown as DataTransfer;
};

describe('v9 overlay layer', () => {
	test('mounts aria-hidden pointer-events:none layer, reuses named sub-layers, computes relative rects, and ref-counts destroy', () => {
		const host = document.createElement('div');
		document.body.appendChild(host);
		cleanups.push(() => host.remove());
		mockRect(host, rect(50, 100, 400, 300));

		const ov1 = createOverlay(host);
		expect(ov1.root.getAttribute('aria-hidden')).toBe('true');
		expect(ov1.root.style.pointerEvents).toBe('none');
		expect(host.contains(ov1.root)).toBe(true);

		const findA = ov1.layer('find');
		const findB = ov1.layer('find');
		expect(findA).toBe(findB);
		expect(findA.getAttribute('data-edytor-overlay-layer')).toBe('find');

		expect(ov1.rectRelative(rect(70, 130, 80, 20))).toEqual({
			left: 20,
			top: 30,
			width: 80,
			height: 20
		});

		// Second handle on same host shares the single root
		const ov2 = createOverlay(host);
		expect(ov2.root).toBe(ov1.root);
		const dndLayer = ov2.layer('dnd');
		expect(ov2.root.querySelectorAll('[data-edytor-overlay-layer]')).toHaveLength(2);

		// Destroying ov1 removes only its own layer while keeping root alive for ov2
		ov1.destroy();
		ov1.destroy(); // idempotent
		expect(ov1.root.isConnected).toBe(true);
		expect(findA.isConnected).toBe(false);
		expect(dndLayer.isConnected).toBe(true);

		// Destroying last handle removes root
		ov2.destroy();
		expect(ov2.root.isConnected).toBe(false);
	});

	test('mounts as a sibling after [data-edytor] hosts so the renderer never clears it', () => {
		const wrapper = document.createElement('div');
		const host = document.createElement('div');
		wrapper.appendChild(host);
		document.body.appendChild(wrapper);
		cleanups.push(() => wrapper.remove());

		const editor = createEditor({
			plugins: [richTextPlugin()],
			initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }] }
		});
		const view = createView(editor, host);
		const ov = createOverlay(host);
		cleanups.push(() => {
			ov.destroy();
			view.destroy();
			editor.destroy();
		});

		expect(host.contains(ov.root)).toBe(false);
		expect(host.nextElementSibling).toBe(ov.root);
		expect(ov.root.getAttribute('aria-hidden')).toBe('true');
	});
});

describe.each(backends)('v9 UX plugins (%s backend)', (_name, makeBackend) => {
	describe('findPlugin & createFindController', () => {
		test('findMatches supports caseSensitive, wholeWord, regex, and safely handles invalid/zero-length regex', () => {
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{ id: 'b1', type: 'paragraph', runs: [{ text: 'Cat catches a cat in catalog' }] },
						{ id: 'b2', type: 'paragraph', runs: [{ text: 'Order #123 and #456' }] }
					]
				}
			});
			cleanups.push(() => editor.destroy());

			// Default: case-insensitive substring
			expect(findMatches(editor.doc, 'cat')).toEqual([
				{ block: 'b1', start: 0, end: 3, text: 'Cat' },
				{ block: 'b1', start: 4, end: 7, text: 'cat' },
				{ block: 'b1', start: 14, end: 17, text: 'cat' },
				{ block: 'b1', start: 21, end: 24, text: 'cat' }
			]);

			// Case-sensitive
			expect(findMatches(editor.doc, 'Cat', { caseSensitive: true })).toEqual([
				{ block: 'b1', start: 0, end: 3, text: 'Cat' }
			]);

			// Whole word
			expect(findMatches(editor.doc, 'cat', { wholeWord: true })).toEqual([
				{ block: 'b1', start: 0, end: 3, text: 'Cat' },
				{ block: 'b1', start: 14, end: 17, text: 'cat' }
			]);

			// Regex
			expect(findMatches(editor.doc, '#(\\d+)', { regex: true })).toEqual([
				{ block: 'b2', start: 6, end: 10, text: '#123' },
				{ block: 'b2', start: 15, end: 19, text: '#456' }
			]);

			// Invalid regex and zero-length regex never throw or hang
			expect(findMatches(editor.doc, '[unclosed', { regex: true })).toEqual([]);
			expect(findMatches(editor.doc, 'a*', { regex: true }).every((m) => m.text.length > 0)).toBe(
				true
			);
			expect(findMatches(editor.doc, '')).toEqual([]);
		});

		test('Mod+F opens controller, navigates next/prev, replaces preserving marks, replaceAll in one undo step, and mounts overlay highlights', () => {
			const wrapper = document.createElement('div');
			const host = document.createElement('div');
			wrapper.appendChild(host);
			document.body.appendChild(wrapper);
			cleanups.push(() => wrapper.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), findPlugin()],
				initial: {
					children: [
						{
							id: 'p1',
							type: 'paragraph',
							runs: [{ text: 'foo ' }, { text: 'FOO', marks: { bold: true } }, { text: ' bar' }]
						},
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'foo and foo' }] }
					]
				}
			});
			const view = createView(editor, host);
			cleanups.push(() => {
				view.destroy();
				editor.destroy();
			});

			const ctrl = findControllerOf(editor)!;
			expect(ctrl).toBeTruthy();
			expect(ctrl.state().open).toBe(false);

			// Mod+F opens controller
			const ev = dispatchKey(host, 'f', modKey());
			expect(ev.defaultPrevented).toBe(true);
			expect(ctrl.state().open).toBe(true);

			const states: number[] = [];
			const offSub = ctrl.subscribe((s) => states.push(s.matches.length));
			const unmountHighlights = ctrl.mountHighlights(host, view.renderer.contentOf);

			ctrl.setQuery('foo');
			expect(ctrl.state().matches).toHaveLength(4);
			expect(ctrl.state().activeIndex).toBe(0);
			expect(states.at(-1)).toBe(4);

			// Inline decoration highlights render all 4 matches with active marker on index 0
			const uniqueMatchIndices = (root: ParentNode) =>
				new Set(
					[...root.querySelectorAll('[data-edytor-find-match]')].map((el) =>
						el.getAttribute('data-edytor-find-index')
					)
				).size;
			expect(uniqueMatchIndices(host)).toBe(4);
			expect(host.querySelectorAll('[data-edytor-find-active="true"]')).toHaveLength(1);
			expect(
				host
					.querySelector('[data-edytor-find-active="true"]')
					?.getAttribute('data-edytor-find-index')
			).toBe('0');

			// next() advances and selects match 1 ("FOO" in p1)
			const m1 = ctrl.next()!;
			expect(m1).toEqual({ block: 'p1', start: 4, end: 7, text: 'FOO' });
			expect(editor.selection).toEqual(
				rangeSelection({ block: 'p1', offset: 4 }, { block: 'p1', offset: 7 })
			);
			expect(
				host
					.querySelector('[data-edytor-find-active="true"]')
					?.getAttribute('data-edytor-find-index')
			).toBe('1');

			// prev() wraps cleanly back to 0 -> 3
			ctrl.prev();
			expect(ctrl.state().activeIndex).toBe(0);
			ctrl.prev();
			expect(ctrl.state().activeIndex).toBe(3);

			// Jump to bold "FOO" (index 1) and replace preserving bold mark
			ctrl.next(); // 0
			ctrl.next(); // 1 ("FOO")
			expect(ctrl.replace('QUX')).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('foo QUX bar');
			expect(editor.doc.block('p1')!.runs).toEqual([
				{ text: 'foo ' },
				{ text: 'QUX', marks: { bold: true } },
				{ text: ' bar' }
			]);
			expect(ctrl.state().matches).toHaveLength(3);

			// replaceAll replaces remaining 3 occurrences in one transaction
			editor.backend.stopCapturing();
			expect(ctrl.replaceAll('baz')).toBe(3);
			expect(editor.doc.textOf('p1')).toBe('baz QUX bar');
			expect(editor.doc.textOf('p2')).toBe('baz and baz');
			expect(ctrl.state().matches).toHaveLength(0);

			// Undo reverts the entire replaceAll cleanly
			expect(editor.undo()).toBe(true);
			expect(editor.doc.textOf('p1')).toBe('foo QUX bar');
			expect(editor.doc.textOf('p2')).toBe('foo and foo');
			expect(ctrl.state().matches).toHaveLength(3);

			// Regex capture-group replaceAll
			ctrl.setQuery('(foo)', { regex: true });
			expect(ctrl.replaceAll('[$1]')).toBe(3);
			expect(editor.doc.textOf('p2')).toBe('[foo] and [foo]');

			// Escape closes find and clears highlights
			const esc = dispatchKey(host, 'Escape');
			expect(esc.defaultPrevented).toBe(true);
			expect(ctrl.state().open).toBe(false);
			expect(host.querySelectorAll('[data-edytor-find-match]')).toHaveLength(0);

			unmountHighlights();
			offSub();
		});

		test('standalone createFindController records invalid regex error and cleans up on destroy', () => {
			const editor = createEditor({
				backend: makeBackend(),
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'abc' }] }] }
			});
			cleanups.push(() => editor.destroy());

			const ctrl = createFindController(editor);
			expect(findControllerOf(editor)).toBe(ctrl);
			ctrl.setQuery('([bad', { regex: true });
			expect(ctrl.state().error).toBeTruthy();
			expect(ctrl.state().matches).toEqual([]);

			ctrl.destroy();
			expect(findControllerOf(editor)).toBeUndefined();
		});
	});

	describe('tocPlugin & createTocController', () => {
		test('tracks live heading changes, ignores unrelated paragraph edits, jumps to headings, and renders void toc block', () => {
			const host = document.createElement('div');
			document.body.appendChild(host);
			cleanups.push(() => host.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), tocPlugin()],
				initial: {
					children: [
						{ id: 'toc1', type: 'toc' },
						{ id: 'h1', type: 'heading', data: { level: 1 }, runs: [{ text: 'Intro' }] },
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'Body' }] },
						{ id: 'h2', type: 'heading', data: { level: 2 }, runs: [{ text: 'Details' }] }
					]
				}
			});
			const view = createView(editor, host);
			const ctrl = createTocController(editor);
			cleanups.push(() => {
				ctrl.destroy();
				view.destroy();
				editor.destroy();
			});

			expect(editor.roleOf('toc')).toEqual({ void: true });
			expect(tocEntries(editor.doc)).toEqual([
				{ id: 'h1', level: 1, text: 'Intro' },
				{ id: 'h2', level: 2, text: 'Details' }
			]);
			expect(ctrl.entries()).toEqual([
				{ id: 'h1', level: 1, text: 'Intro' },
				{ id: 'h2', level: 2, text: 'Details' }
			]);

			const notifications: number[] = [];
			ctrl.subscribe((list) => notifications.push(list.length));

			// Rendered TOC block has live links
			const tocBlock = host.querySelector('[data-edytor-block="toc1"]') as HTMLElement;
			expect(tocBlock.contentEditable).toBe('false');
			expect(
				[...tocBlock.querySelectorAll('[data-edytor-toc-link]')].map((el) => el.textContent)
			).toEqual(['Intro', 'Details']);

			// Unrelated paragraph edit does NOT trigger TOC subscriber
			editor.setSelection(caret('p1', 4));
			insertText(editor, ' text');
			expect(notifications).toHaveLength(0);

			// Editing heading text updates TOC controller and rendered TOC links live
			editor.setSelection(caret('h1', 5));
			insertText(editor, 'duction');
			expect(ctrl.entries()[0]?.text).toBe('Introduction');
			expect(notifications).toHaveLength(1);
			expect(tocBlock.querySelector('[data-edytor-toc-link="h1"]')?.textContent).toBe(
				'Introduction'
			);

			// Changing heading level updates entry
			setBlockData(editor, 'h2', { level: 3 });
			expect(ctrl.entries()[1]?.level).toBe(3);
			expect(
				tocBlock.querySelector('[data-edytor-toc-link="h2"]')?.getAttribute('data-level')
			).toBe('3');

			// Turning paragraph into heading adds it in display order
			editor.transact((tx) => tx.patch('p1', { type: 'heading', data: { level: 2 } }));
			expect(ctrl.entries().map((e) => e.id)).toEqual(['h1', 'p1', 'h2']);
			expect(tocBlock.querySelectorAll('[data-edytor-toc-link]')).toHaveLength(3);

			// Clicking a TOC link jumps selection to that heading (not selecting the void toc block)
			const h2Link = tocBlock.querySelector('[data-edytor-toc-link="h2"]') as HTMLAnchorElement;
			h2Link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
			h2Link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
			expect(editor.selection).toEqual(caret('h2', 0));

			// jumpTo returns false for unknown ids
			expect(ctrl.jumpTo('nonexistent')).toBe(false);
		});
	});

	describe('attachMarquee', () => {
		test('rubber-band drag from outside block text draws [data-edytor-marquee] and selects intersecting blocks', () => {
			const container = document.createElement('div');
			const host = document.createElement('div');
			container.appendChild(host);
			document.body.appendChild(container);
			cleanups.push(() => container.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin()],
				initial: {
					children: [
						{ id: 'b1', type: 'paragraph', runs: [{ text: 'First' }] },
						{ id: 'b2', type: 'paragraph', runs: [{ text: 'Second' }] },
						{ id: 'b3', type: 'paragraph', runs: [{ text: 'Third' }] },
						{ id: 'b4', type: 'paragraph', runs: [{ text: 'Fourth' }] }
					]
				}
			});
			const view = createView(editor, host);
			const marquee = attachMarquee(editor, host, { container });
			cleanups.push(() => {
				marquee.destroy();
				view.destroy();
				editor.destroy();
			});

			mockRect(host, rect(20, 0, 400, 200));
			mockRect(host.querySelector('[data-edytor-block="b1"]')!, rect(20, 10, 300, 30));
			mockRect(host.querySelector('[data-edytor-block="b2"]')!, rect(20, 50, 300, 30));
			mockRect(host.querySelector('[data-edytor-block="b3"]')!, rect(20, 90, 300, 30));
			mockRect(host.querySelector('[data-edytor-block="b4"]')!, rect(20, 130, 300, 30));

			// Drag starting inside block text does NOT trigger marquee
			const b1Content = host.querySelector('[data-edytor-block="b1"] [data-edytor-content]')!;
			b1Content.dispatchEvent(
				new MouseEvent('pointerdown', {
					bubbles: true,
					cancelable: true,
					button: 0,
					clientX: 30,
					clientY: 20
				})
			);
			document.dispatchEvent(
				new MouseEvent('pointermove', {
					bubbles: true,
					cancelable: true,
					clientX: 100,
					clientY: 100
				})
			);
			expect(container.querySelector('[data-edytor-marquee]')).toBeNull();
			document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));

			// Drag starting on container margin across b2 & b3 selects them via blocksSelection
			container.dispatchEvent(
				new MouseEvent('pointerdown', {
					bubbles: true,
					cancelable: true,
					button: 0,
					clientX: 5,
					clientY: 45
				})
			);
			document.dispatchEvent(
				new MouseEvent('pointermove', {
					bubbles: true,
					cancelable: true,
					clientX: 150,
					clientY: 110
				})
			);

			const box = container.querySelector('[data-edytor-marquee]') as HTMLElement;
			expect(box).toBeTruthy();
			expect(editor.selection).toEqual(blocksSelection(['b2', 'b3']));

			// Dragging upward from bottom-right to top-left across b1..b3 works identically
			document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
			expect(container.querySelector('[data-edytor-marquee]')).toBeNull();
			expect(editor.selection).toEqual(blocksSelection(['b2', 'b3']));

			// Trailing click after drag does not wipe out selection
			host.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
			expect(editor.selection).toEqual(blocksSelection(['b2', 'b3']));
		});

		test('marquee over columns, nested children, closed toggles, and tables follows sel.marquee.blocks', () => {
			const container = document.createElement('div');
			const host = document.createElement('div');
			container.appendChild(host);
			document.body.appendChild(container);
			cleanups.push(() => container.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), columnsPlugin(), tablePlugin()],
				initial: {
					children: [
						{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [{ text: 'Columns' }] },
						{
							id: 'lay',
							type: 'columns',
							data: { count: 2 },
							children: [
								{
									id: 'col1',
									type: 'column',
									children: [
										{ id: 'c1p', type: 'paragraph', runs: [{ text: 'Left para' }] },
										{
											id: 'c1b',
											type: 'bullet',
											runs: [{ text: 'Bullet' }],
											children: [{ id: 'c1nb', type: 'bullet', runs: [{ text: 'Nested' }] }]
										}
									]
								},
								{
									id: 'col2',
									type: 'column',
									children: [{ id: 'c2p', type: 'paragraph', runs: [{ text: 'Right para' }] }]
								}
							]
						},
						{
							id: 'tog',
							type: 'toggle',
							data: { open: false },
							runs: [{ text: 'Closed toggle' }],
							children: [{ id: 'thid', type: 'paragraph', runs: [{ text: 'Hidden' }] }]
						},
						{
							id: 'tbl',
							type: 'table',
							data: { columns: ['a'] },
							children: [
								{
									id: 'tr1',
									type: 'tableRow',
									children: [{ id: 'tc1', type: 'tableCell', runs: [{ text: 'Cell' }] }]
								}
							]
						}
					]
				}
			});
			const view = createView(editor, host);
			const marquee = attachMarquee(editor, host, { container });
			cleanups.push(() => {
				marquee.destroy();
				view.destroy();
				editor.destroy();
			});

			const el = (id: string) => host.querySelector<HTMLElement>(`[data-edytor-block="${id}"]`)!;
			mockRect(host, rect(20, 0, 600, 400));
			mockRect(el('h1'), rect(20, 10, 500, 30));
			mockRect(el('lay'), rect(20, 50, 500, 120));
			mockRect(el('col1'), rect(20, 50, 220, 120));
			mockRect(el('c1p'), rect(20, 50, 220, 30));
			mockRect(el('c1b'), rect(20, 90, 220, 70));
			mockRect(el('c1b').querySelector(':scope > [data-edytor-children]')!, rect(40, 125, 200, 35));
			mockRect(el('c1nb'), rect(40, 125, 200, 30));
			mockRect(el('col2'), rect(280, 50, 220, 40));
			mockRect(el('c2p'), rect(280, 50, 220, 30));
			mockRect(el('tog'), rect(20, 180, 500, 30));
			mockRect(el('tbl'), rect(20, 220, 500, 60));
			mockRect(el('tr1'), rect(20, 220, 500, 60));
			mockRect(el('tc1'), rect(20, 220, 500, 60));

			const dragRect = (x1: number, y1: number, x2: number, y2: number) => {
				container.dispatchEvent(
					new MouseEvent('pointerdown', {
						bubbles: true,
						cancelable: true,
						button: 0,
						clientX: x1,
						clientY: y1
					})
				);
				document.dispatchEvent(
					new MouseEvent('pointermove', {
						bubbles: true,
						cancelable: true,
						clientX: x2,
						clientY: y2
					})
				);
				document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
			};

			// 1. Marquee across heading + column 1 selects heading and column 1's blocks — NEVER `lay`, `col1`, or untouched `col2`
			dragRect(5, 15, 150, 150);
			expect(editor.selection).toEqual(blocksSelection(['h1', 'c1p', 'c1b', 'c1nb']));

			// 2. Marquee hitting ONLY the nested bullet row selects only `c1nb`, not its parent `c1b`
			dragRect(5, 130, 150, 150);
			expect(editor.selection).toEqual(blocksSelection(['c1nb']));

			// 3. Marquee across closed toggle + table selects toggle (without hidden body) and table as one unit (no row/cell)
			dragRect(5, 185, 150, 250);
			expect(editor.selection).toEqual(blocksSelection(['tog', 'tbl']));
		});
	});

	describe('attachBlockDnd & dndPlugin', () => {
		const mountDrop = (top: number) => {
			const host = document.body.appendChild(document.createElement('div'));
			const upload = vi.fn(() => new Promise<string>(() => {}));
			const ids = ['A', 'B', 'C'];
			const editor = createEditor({
				backend: makeBackend(),
				initial: { children: ids.map((id) => ({ id, type: 'paragraph', runs: [{ text: id }] })) },
				plugins: [richTextPlugin(), filePlugin({ upload })]
			});
			const view = createView(editor, host);
			const dnd = attachBlockDnd(editor, host);
			mockRect(host, rect(0, top, 400, 60));
			for (const id of ids)
				view.renderer.blockOf(id)!.getBoundingClientRect = () =>
					rect(0, top + editor.doc.indexOf(id) * 20, 400, 20);
			cleanups.push(() => {
				dnd.destroy();
				view.destroy();
				editor.destroy();
				host.remove();
			});
			return { host, editor, view, upload };
		};
		test('a file dropped near another editor belongs to its target only', () => {
			const upper = mountDrop(0),
				lower = mountDrop(70);
			const transfer = makeDataTransfer();
			transfer.setData('Files', '');
			Object.defineProperty(transfer, 'files', {
				value: [new File(['test'], 'file.txt', { type: 'text/plain' })]
			});
			for (const type of ['dragover', 'drop'])
				upper.view.renderer
					.blockOf('B')!
					.dispatchEvent(makeDragEvent(type, { clientX: 8, clientY: 38, dataTransfer: transfer }));
			expect(upper.upload).toHaveBeenCalledTimes(1);
			expect(lower.upload).not.toHaveBeenCalled();
			expect(lower.editor.doc.children(null)).toEqual(['A', 'B', 'C']);
		});
		test('two fast pointer drops keep separate history steps on body', () => {
			const { host, editor, view } = mountDrop(0);
			const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
			cleanups.push(() => clock.mockRestore());
			const handle = host.appendChild(document.createElement('button'));
			handle.setAttribute('data-edytor-drag-handle', 'A');
			for (const id of ['B', 'C']) {
				host.append(handle);
				handle.dispatchEvent(
					new PointerEvent('pointerdown', {
						bubbles: true,
						clientX: 2,
						clientY: 5 + 20 * editor.doc.indexOf('A')
					})
				);
				for (const type of ['pointermove', 'pointerup'])
					view.renderer.blockOf(id)!.dispatchEvent(
						new PointerEvent(type, {
							bubbles: true,
							clientX: 8,
							clientY: 18 + 20 * editor.doc.indexOf(id)
						})
					);
			}
			expect(editor.doc.children(null)).toEqual(['B', 'C', 'A']);
			expect(dispatchKey(document.body, 'z', modKey()).defaultPrevented).toBe(true);
			expect(editor.doc.children(null)).toEqual(['B', 'A', 'C']);
			expect(dispatchKey(document.body, 'z', modKey()).defaultPrevented).toBe(true);
			expect(editor.doc.children(null)).toEqual(['A', 'B', 'C']);
		});
		test.each(['inside', 'outside', 'legacy', 'wrapper', 'legacy-wrapper'])(
			'%s handle moves and undoes only in its own editor when block IDs overlap',
			(placement) => {
				const inside = placement === 'inside' || placement === 'wrapper';
				const mount = (ids: string[], top: number) => {
					const wrapper = document.body.appendChild(document.createElement('div'));
					const shell = wrapper.appendChild(document.createElement('div'));
					const host = shell.appendChild(document.createElement('div'));
					const editor = createEditor({
						backend: makeBackend(),
						initial: {
							children: ids.map((id) => ({ id, type: 'paragraph', runs: [{ text: id }] }))
						}
					});
					const view = createView(editor, host);
					const root = placement.endsWith('wrapper') ? shell : host;
					const dnd = attachBlockDnd(editor, root);
					mockRect(root, rect(0, top, 400, 60));
					ids.forEach((id, i) =>
						mockRect(view.renderer.blockOf(id)!, rect(0, top + i * 20, 400, 20))
					);
					cleanups.push(() => {
						dnd.destroy();
						view.destroy();
						editor.destroy();
						wrapper.remove();
					});
					return { wrapper, host, editor, view, dnd };
				};
				const lower = mount(['X', 'A', 'B'], 70);
				const upper = mount(['A', 'B', 'X'], 0);
				const handle = (inside ? upper.host : upper.wrapper).appendChild(
					document.createElement('button')
				);
				handle.setAttribute('data-edytor-drag-handle', 'A');
				if (placement === 'outside')
					handle.setAttribute(
						'data-edytor-drag-owner',
						upper.host.getAttribute('data-edytor-dnd')!
					);
				// Explicit ownership survives a portal into another editor.
				if (placement === 'outside') lower.host.append(handle);
				const dt = makeDataTransfer();
				handle.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: dt }));
				expect(upper.view.renderer.blockOf('A')!.hasAttribute('data-edytor-dragging')).toBe(true);
				expect(lower.view.renderer.blockOf('A')!.hasAttribute('data-edytor-dragging')).toBe(false);
				handle.dispatchEvent(makeDragEvent('dragend'));
				const target = upper.view.renderer.blockOf('B')!;
				handle.dispatchEvent(
					new PointerEvent('pointerdown', { bubbles: true, clientX: 2, clientY: 5 })
				);
				for (const type of ['pointermove', 'pointerup'])
					target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 8, clientY: 38 }));
				expect(upper.editor.doc.children(null)).toEqual(['B', 'A', 'X']);
				expect(lower.editor.doc.children(null)).toEqual(['X', 'A', 'B']);
				expect(dispatchKey(document.body, 'z', modKey()).defaultPrevented).toBe(true);
				expect(upper.editor.doc.children(null)).toEqual(['A', 'B', 'X']);
				expect(lower.editor.backend.canUndo()).toBe(false);
				if (inside) upper.host.append(handle);
				const transfer = makeDataTransfer();
				handle.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: transfer }));
				for (const type of ['dragover', 'drop'])
					target.dispatchEvent(
						makeDragEvent(type, { clientX: 8, clientY: 38, dataTransfer: transfer })
					);
				handle.dispatchEvent(makeDragEvent('dragend'));
				expect(upper.editor.doc.children(null)).toEqual(['B', 'A', 'X']);
				expect(dispatchKey(document.body, 'z', modKey()).defaultPrevented).toBe(true);
				expect(upper.editor.doc.children(null)).toEqual(['A', 'B', 'X']);
				if (placement === 'legacy') {
					upper.editor.transact((tx) => tx.remove(['A']));
					handle.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: makeDataTransfer() }));
					expect(lower.view.renderer.blockOf('A')!.hasAttribute('data-edytor-dragging')).toBe(
						false
					);
				}
				upper.dnd.destroy();
				if (inside) upper.host.append(handle);
				handle.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: makeDataTransfer() }));
				expect(lower.view.renderer.blockOf('A')!.hasAttribute('data-edytor-dragging')).toBe(false);
			}
		);
		test('native HTML5 drag-and-drop computes before/after/inside targets, renders [data-edytor-drop-line], and commits moveBlocks', () => {
			const wrapper = document.createElement('div');
			const host = document.createElement('div');
			wrapper.appendChild(host);
			document.body.appendChild(wrapper);
			cleanups.push(() => wrapper.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), dndPlugin()],
				initial: {
					children: [
						{ id: 'b1', type: 'paragraph', runs: [{ text: 'One' }] },
						{ id: 'b2', type: 'paragraph', runs: [{ text: 'Two' }] },
						{ id: 'b3', type: 'paragraph', runs: [{ text: 'Three' }] },
						{ id: 'd1', type: 'divider' }
					]
				}
			});
			const view = createView(editor, host);
			const dnd = attachBlockDnd(editor, host);
			cleanups.push(() => {
				dnd.destroy();
				view.destroy();
				editor.destroy();
			});

			const el1 = host.querySelector('[data-edytor-block="b1"]') as HTMLElement;
			const el2 = host.querySelector('[data-edytor-block="b2"]') as HTMLElement;
			const el3 = host.querySelector('[data-edytor-block="b3"]') as HTMLElement;
			const elD = host.querySelector('[data-edytor-block="d1"]') as HTMLElement;

			mockRect(host, rect(0, 0, 400, 200));
			mockRect(el1, rect(0, 0, 400, 40));
			mockRect(el2, rect(0, 40, 400, 40));
			mockRect(el3, rect(0, 80, 400, 40));
			mockRect(elD, rect(0, 120, 400, 20));

			// 1. Drag b1 via drag handle to AFTER b3 (clientY = 115 -> bottom 25% of b3)
			const handle = document.createElement('span');
			handle.setAttribute('data-edytor-drag-handle', 'b1');
			el1.appendChild(handle);

			const dt = makeDataTransfer();
			handle.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: dt }));
			expect(el1.getAttribute('data-edytor-dragging')).toBe('true');

			const overAfter = makeDragEvent('dragover', { clientY: 115, dataTransfer: dt });
			el3.dispatchEvent(overAfter);
			expect(overAfter.defaultPrevented).toBe(true);
			const line = wrapper.querySelector('[data-edytor-drop-line]') as HTMLElement;
			expect(line).toBeTruthy();
			expect(line.getAttribute('data-edytor-drop-line')).toBe('after');
			expect(line.getAttribute('data-edytor-drop-target')).toBe('b3');

			el3.dispatchEvent(makeDragEvent('drop', { clientY: 115, dataTransfer: dt }));
			expect(wrapper.querySelector('[data-edytor-drop-line]')).toBeNull();
			expect(editor.doc.children(null)).toEqual(['b2', 'b3', 'b1', 'd1']);

			// 2. Drag b1 (draggable block) BEFORE b2 (clientY = 45 -> top 25% of b2)
			el1.draggable = true;
			const dt2 = makeDataTransfer();
			el1.dispatchEvent(makeDragEvent('dragstart', { dataTransfer: dt2 }));
			el2.dispatchEvent(makeDragEvent('dragover', { clientY: 45, dataTransfer: dt2 }));
			expect(
				wrapper.querySelector('[data-edytor-drop-line]')?.getAttribute('data-edytor-drop-line')
			).toBe('before');
			el2.dispatchEvent(makeDragEvent('drop', { clientY: 45, dataTransfer: dt2 }));
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3', 'd1']);

			// 3. Void block only accepts before/after, never inside
			dnd.startDrag('b1');
			elD.dispatchEvent(makeDragEvent('dragover', { clientY: 129 })); // midpoint of 120..140
			expect(
				wrapper.querySelector('[data-edytor-drop-line]')?.getAttribute('data-edytor-drop-line')
			).toBe('before');
			document.dispatchEvent(makeDragEvent('dragend'));

			// 4. Imperative startDrag + drop INSIDE b2 (clientY = 60 -> middle 50% of 40..80)
			dnd.startDrag('b3');
			el2.dispatchEvent(makeDragEvent('dragover', { clientY: 60 }));
			expect(
				wrapper.querySelector('[data-edytor-drop-line]')?.getAttribute('data-edytor-drop-line')
			).toBe('inside');
			el2.dispatchEvent(makeDragEvent('drop', { clientY: 60 }));
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'd1']);
			expect(editor.doc.children('b2')).toEqual(['b3']);

			// 5. Dropping parent b2 inside its own child b3 is refused (no cycle)
			dnd.startDrag('b2');
			const cycleOver = makeDragEvent('dragover', { clientY: 100 });
			el3.dispatchEvent(cycleOver);
			expect(cycleOver.defaultPrevented).toBe(false);
			expect(wrapper.querySelector('[data-edytor-drop-line]')).toBeNull();
			el3.dispatchEvent(makeDragEvent('drop', { clientY: 100 }));
			expect(editor.doc.children('b2')).toEqual(['b3']);
		});

		test('Control+Option indents a Mac block selection and Option navigates', () => {
			const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
			cleanups.push(() => platform.mockRestore());
			const host = document.createElement('div');
			document.body.appendChild(host);
			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), dndPlugin()],
				initial: {
					children: ['a', 'b'].map((id) => ({ id, type: 'paragraph', runs: [{ text: id }] }))
				}
			});
			const view = createView(editor, host);
			cleanups.push(() => {
				view.destroy();
				editor.destroy();
				host.remove();
			});
			const chord = { altKey: true, ctrlKey: true };
			editor.setSelection(blocksSelection(['b']));
			dispatchKey(host, 'ArrowRight', chord);
			expect(editor.doc.children('a')).toEqual(['b']);
			editor.setSelection(blocksSelection(['b']));
			dispatchKey(host, 'ArrowLeft', chord);
			expect(editor.doc.children(null)).toEqual(['a', 'b']);
			editor.setSelection(blocksSelection(['b']));
			dispatchKey(host, 'ArrowRight', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['a', 'b']);
			expect(editor.selection?.kind).toBe('range');
		});
		test('dndPlugin Alt+ArrowUp / Alt+ArrowDown moves single and multi-block selections cleanly', () => {
			const host = document.createElement('div');
			document.body.appendChild(host);
			cleanups.push(() => host.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), dndPlugin()],
				initial: {
					children: [
						{ id: 'b1', type: 'paragraph', runs: [{ text: 'One' }] },
						{ id: 'b2', type: 'paragraph', runs: [{ text: 'Two' }] },
						{ id: 'b3', type: 'paragraph', runs: [{ text: 'Three' }] }
					]
				}
			});
			const view = createView(editor, host);
			cleanups.push(() => {
				view.destroy();
				editor.destroy();
			});

			// Single block move down: b1 -> index 1
			editor.setSelection(caret('b1', 1));
			const down1 = dispatchKey(host, 'ArrowDown', { altKey: true });
			expect(down1.defaultPrevented).toBe(true);
			expect(editor.doc.children(null)).toEqual(['b2', 'b1', 'b3']);
			expect(editor.selection).toEqual(caret('b1', 1));

			// Move down again: b1 -> index 2
			dispatchKey(host, 'ArrowDown', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['b2', 'b3', 'b1']);

			// At bottom edge: Alt+ArrowDown is a no-op
			const edgeDown = dispatchKey(host, 'ArrowDown', { altKey: true });
			expect(edgeDown.defaultPrevented).toBe(false);
			expect(editor.doc.children(null)).toEqual(['b2', 'b3', 'b1']);

			// Move up back to top
			dispatchKey(host, 'ArrowUp', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['b2', 'b1', 'b3']);
			dispatchKey(host, 'ArrowUp', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3']);

			// Multi-block move down: [b1, b2] -> [b3, b1, b2]
			editor.setSelection(blocksSelection(['b1', 'b2']));
			dispatchKey(host, 'ArrowDown', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['b3', 'b1', 'b2']);

			// Multi-block move up: [b1, b2] -> [b1, b2, b3]
			dispatchKey(host, 'ArrowUp', { altKey: true });
			expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3']);
		});

		test('touch long-press selects block, vertical drag reorders without accidental nesting, and rightward drag nests', () => {
			vi.useFakeTimers();
			try {
				const wrapper = document.createElement('div');
				const host = document.createElement('div');
				wrapper.appendChild(host);
				document.body.appendChild(wrapper);
				cleanups.push(() => wrapper.remove());

				const editor = createEditor({
					backend: makeBackend(),
					plugins: [richTextPlugin(), dndPlugin()],
					initial: {
						children: [
							{ id: 'b1', type: 'paragraph', runs: [{ text: 'First' }] },
							{ id: 'b2', type: 'paragraph', runs: [{ text: 'Second' }] },
							{ id: 'b3', type: 'paragraph', runs: [{ text: 'Third' }] }
						]
					}
				});
				const view = createView(editor, host);
				const dnd = attachBlockDnd(editor, host);
				cleanups.push(() => {
					dnd.destroy();
					view.destroy();
					editor.destroy();
				});

				const el1 = view.renderer.blockOf('b1')!;
				const el2 = view.renderer.blockOf('b2')!;
				const el3 = view.renderer.blockOf('b3')!;
				host.getBoundingClientRect = () =>
					({
						top: 0,
						left: 0,
						right: 360,
						bottom: 180,
						width: 360,
						height: 180
					}) as DOMRect;
				el1.getBoundingClientRect = () =>
					({ top: 0, left: 16, right: 344, bottom: 50, width: 328, height: 50 }) as DOMRect;
				el2.getBoundingClientRect = () =>
					({ top: 60, left: 16, right: 344, bottom: 110, width: 328, height: 50 }) as DOMRect;
				el3.getBoundingClientRect = () =>
					({ top: 120, left: 16, right: 344, bottom: 170, width: 328, height: 50 }) as DOMRect;

				const touchEv = (type: string, x: number, y: number, count = 1) => {
					const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
					const touches = count ? [{ clientX: x, clientY: y }] : [];
					Object.defineProperty(ev, 'touches', { value: touches });
					return ev;
				};

				const phases: string[] = [];
				host.addEventListener('edytor:dnd', (ev) => {
					phases.push((ev as CustomEvent<{ phase: string }>).detail.phase);
				});

				// 1. Moving > 6px before 440ms cancels long-press (normal scroll).
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				document.dispatchEvent(touchEv('touchmove', 180, 45));
				vi.advanceTimersByTime(500);
				expect(phases).toEqual([]);
				expect(host.hasAttribute('data-edytor-dnd-active')).toBe(false);
				document.dispatchEvent(touchEv('touchend', 180, 45, 0));

				// 1b. Double-tap / double-tap-and-hold (<450ms) never triggers block DnD.
				vi.advanceTimersByTime(500);
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				document.dispatchEvent(touchEv('touchend', 180, 25, 0));
				vi.advanceTimersByTime(150);
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				vi.advanceTimersByTime(500);
				expect(phases).toEqual([]);
				document.dispatchEvent(touchEv('touchend', 180, 25, 0));

				// 1c. Expanded text selection prevents block DnD, while a focused collapsed caret still allows it.
				vi.advanceTimersByTime(500);
				editor.setSelection(rangeSelection({ block: 'b1', offset: 0 }, { block: 'b1', offset: 5 }));
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				vi.advanceTimersByTime(500);
				expect(phases).toEqual([]);
				document.dispatchEvent(touchEv('touchend', 180, 25, 0));

				// Expanding selection mid-hold (native word selection) cancels the pending long-press.
				editor.setSelection(caret('b1', 2));
				vi.advanceTimersByTime(500);
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				vi.advanceTimersByTime(200);
				editor.setSelection(rangeSelection({ block: 'b1', offset: 0 }, { block: 'b1', offset: 4 }));
				document.dispatchEvent(new Event('selectionchange'));
				vi.advanceTimersByTime(400);
				expect(phases).toEqual([]);
				document.dispatchEvent(touchEv('touchend', 180, 25, 0));

				// 2. Stationary long-press (440ms) with a focused collapsed caret selects the block, disarms contentEditable, and keeps selection on release.
				editor.setSelection(caret('b1', 2));
				host.tabIndex = 0;
				host.focus();
				expect(document.activeElement).toBe(host);
				vi.advanceTimersByTime(500);
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				vi.advanceTimersByTime(440);
				expect(editor.selection).toEqual(blocksSelection(['b1']));
				expect(host.getAttribute('data-edytor-dnd-active')).toBe('true');
				expect(host.contentEditable).toBe('false');
				expect(document.querySelector('[data-edytor-drag-preview="touch"]')).not.toBeNull();
				expect(phases).toEqual(['pickup']);

				document.dispatchEvent(touchEv('touchend', 180, 25, 0));
				expect(host.contentEditable).toBe('true');
				expect(editor.selection).toEqual(blocksSelection(['b1']));
				expect(editor.doc.children(null)).toEqual(['b1', 'b2', 'b3']);
				expect(phases).toEqual(['pickup', 'select']);

				// 3. Long-press + vertical drag down center of screen (x=180) reorders AFTER b3 (not nested!).
				phases.length = 0;
				vi.advanceTimersByTime(500);
				el1.dispatchEvent(touchEv('touchstart', 180, 25));
				vi.advanceTimersByTime(440);
				const moveEv = touchEv('touchmove', 180, 155);
				document.dispatchEvent(moveEv);
				expect(moveEv.defaultPrevented).toBe(true);
				document.dispatchEvent(touchEv('touchend', 180, 155, 0));
				expect(editor.doc.children(null)).toEqual(['b2', 'b3', 'b1']);
				expect(editor.doc.children('b3')).toEqual([]);
				expect(editor.selection).toEqual(blocksSelection(['b1']));
				expect(phases).toEqual(['pickup', 'target', 'drop']);

				// 4. Long-press + rightward drag (dx >= 44) nests inside the target block.
				phases.length = 0;
				vi.advanceTimersByTime(500);
				el2.getBoundingClientRect = () =>
					({ top: 0, left: 16, right: 344, bottom: 50, width: 328, height: 50 }) as DOMRect;
				el3.getBoundingClientRect = () =>
					({ top: 60, left: 16, right: 344, bottom: 110, width: 328, height: 50 }) as DOMRect;
				el1.getBoundingClientRect = () =>
					({ top: 120, left: 16, right: 344, bottom: 170, width: 328, height: 50 }) as DOMRect;
				el2.dispatchEvent(touchEv('touchstart', 120, 25));
				vi.advanceTimersByTime(440);
				document.dispatchEvent(touchEv('touchmove', 200, 95));
				document.dispatchEvent(touchEv('touchend', 200, 95, 0));
				expect(editor.doc.children('b3')).toEqual(['b2']);
				expect(phases).toEqual(['pickup', 'target', 'drop']);

				// 5. Inset-aware touch edge auto-scroll triggers above the bottom chrome (--edytor-kb-inset) and at the top edge.
				const prevH = window.innerHeight;
				const prevScrollBy = window.scrollBy;
				const prevRaf = window.requestAnimationFrame;
				const prevCancel = window.cancelAnimationFrame;
				const scrolled: number[] = [];
				let rafCb: FrameRequestCallback | null = null;
				const flushRaf = (ts: number) => rafCb?.(ts);
				Object.defineProperty(window, 'innerHeight', { value: 660, configurable: true });
				window.scrollBy = ((_x: number, y?: number) => {
					if (typeof y === 'number') scrolled.push(y);
				}) as unknown as typeof window.scrollBy;
				window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
					rafCb = cb;
					return 1;
				}) as typeof window.requestAnimationFrame;
				window.cancelAnimationFrame = () => {
					rafCb = null;
				};
				document.documentElement.style.setProperty('--edytor-kb-inset', '90px');
				try {
					vi.advanceTimersByTime(500);
					el3.dispatchEvent(touchEv('touchstart', 180, 300));
					vi.advanceTimersByTime(440);
					// Effective bottom = 660 - 90 = 570; 96px hot zone starts at 474 -> y=540 scrolls down!
					document.dispatchEvent(touchEv('touchmove', 180, 540));
					flushRaf(16);
					expect(scrolled.at(-1)).toBeGreaterThan(0);
					// Dragging to top edge (y=24 inside 96px top hot zone) scrolls up!
					document.dispatchEvent(touchEv('touchmove', 180, 24));
					flushRaf(32);
					expect(scrolled.at(-1)).toBeLessThan(0);
					document.dispatchEvent(touchEv('touchend', 180, 24, 0));
				} finally {
					document.documentElement.style.removeProperty('--edytor-kb-inset');
					Object.defineProperty(window, 'innerHeight', { value: prevH, configurable: true });
					window.scrollBy = prevScrollBy;
					window.requestAnimationFrame = prevRaf;
					window.cancelAnimationFrame = prevCancel;
				}

				// 6. If the long-pressed block is removed concurrently before the 440ms timer fires,
				// host.contentEditable must NOT get stuck at 'false'.
				vi.advanceTimersByTime(500);
				expect(host.contentEditable).toBe('true');
				el1.dispatchEvent(touchEv('touchstart', 180, 140));
				editor.transact((tx) => tx.remove(['b1']));
				vi.advanceTimersByTime(440);
				expect(host.contentEditable).toBe('true');
				document.dispatchEvent(touchEv('touchend', 180, 140, 0));

				// 7. If editor.readonly flips to true mid-drag, releasing the touch drag keeps contentEditable='false'.
				vi.advanceTimersByTime(500);
				el3.dispatchEvent(touchEv('touchstart', 180, 80));
				vi.advanceTimersByTime(440);
				editor.readonly = true;
				document.dispatchEvent(touchEv('touchend', 180, 80, 0));
				expect(host.contentEditable).toBe('false');
				editor.readonly = false;
			} finally {
				vi.useRealTimers();
			}
		});

		test('canPlace & island invariants block dropping/moving/pasting/converting blocks inside table, code, columns, and void blocks', () => {
			const wrapper = document.createElement('div');
			const host = document.createElement('div');
			wrapper.appendChild(host);
			document.body.appendChild(wrapper);
			cleanups.push(() => wrapper.remove());

			const editor = createEditor({
				backend: makeBackend(),
				plugins: [richTextPlugin(), codePlugin(), columnsPlugin(), tablePlugin(), dndPlugin()],
				initial: {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'Outside' }] },
						{
							id: 'tbl',
							type: 'table',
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
						},
						{
							id: 'code1',
							type: 'code',
							data: { language: 'js' },
							runs: [{ text: 'const x = 1;' }]
						},
						{
							id: 'cols1',
							type: 'columns',
							data: { count: 2 },
							children: [
								{
									id: 'colA',
									type: 'column',
									children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'L' }] }]
								},
								{
									id: 'colB',
									type: 'column',
									children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: 'R' }] }]
								}
							]
						},
						{ id: 'div1', type: 'divider' }
					]
				}
			});
			const view = createView(editor, host);
			const dnd = attachBlockDnd(editor, host);
			const slash = createSlashMenuController(editor, [
				{
					id: 'h1',
					label: 'Heading 1',
					run: (ed, id) => ed.transact((tx) => tx.patch(id, { type: 'heading' }))
				}
			]);
			const toolbar = createToolbarController(editor);
			const blockMenu = createBlockMenuController(editor);
			cleanups.push(() => {
				blockMenu.destroy();
				toolbar.destroy();
				slash.destroy();
				dnd.destroy();
				view.destroy();
				editor.destroy();
			});

			// 1. Structural canPlace checks
			expect(editor.canPlace(['p1'], 'tbl')).toBe(false);
			expect(editor.canPlace(['p1'], 'r1')).toBe(false);
			expect(editor.canPlace(['p1'], 'c1')).toBe(false);
			expect(editor.canPlace(['p1'], 'code1')).toBe(false);
			expect(editor.canPlace(['p1'], 'cols1')).toBe(false);
			expect(editor.canPlace(['p1'], 'div1')).toBe(false);
			expect(editor.canPlace(['p1'], 'colA')).toBe(true); // flow block fits in a column
			expect(editor.canPlace(['cols1'], 'colA')).toBe(false); // no nested columns!
			expect(editor.canPlace(['c1'], null)).toBe(false); // tableCell cannot leave tableRow
			expect(editor.canPlace(['r1'], null)).toBe(false); // tableRow cannot leave table
			expect(editor.canPlace(['colA'], null)).toBe(false); // column cannot leave columns

			// 2. moveBlocks & nestBlock refuse invalid structural placements
			expect(moveBlocks(editor, ['p1'], 'r1', 0)).toBe(false);
			expect(moveBlocks(editor, ['p1'], 'tbl', 0)).toBe(false);
			expect(moveBlocks(editor, ['p1'], 'c1', 0)).toBe(false);
			expect(moveBlocks(editor, ['p1'], 'code1', 0)).toBe(false);
			expect(nestBlock(editor, 'code1')).toBe(false); // cannot nest under table
			expect(editor.doc.children('r1')).toEqual(['c1', 'c2']);

			// 3. Dragging p1 directly over a tableCell climbs to the enclosing table (never adds solitary cell!)
			const tblEl = host.querySelector('[data-edytor-block="tbl"]') as HTMLElement;
			const c1El = host.querySelector('[data-edytor-block="c1"]') as HTMLElement;
			mockRect(host, rect(0, 0, 500, 400));
			mockRect(tblEl, rect(0, 40, 500, 80));
			mockRect(c1El, rect(0, 40, 250, 80));

			dnd.startDrag('p1');
			c1El.dispatchEvent(makeDragEvent('dragover', { clientY: 110 }));
			const line = wrapper.querySelector('[data-edytor-drop-line]') as HTMLElement;
			expect(line).toBeTruthy();
			expect(line.getAttribute('data-edytor-drop-target')).toBe('tbl');
			expect(line.getAttribute('data-edytor-drop-line')).toBe('after');
			c1El.dispatchEvent(makeDragEvent('drop', { clientY: 110 }));
			// Table cells untouched; p1 moved cleanly AFTER the table!
			expect(editor.doc.children('r1')).toEqual(['c1', 'c2']);
			expect(editor.doc.children(null).slice(0, 2)).toEqual(['tbl', 'p1']);

			// 4. Multi-line paste inside tableCell stays inside c1 with '\n' (no solitary cell!)
			editor.setSelection(caret('c1', 1));
			const pasteDt = makeDataTransfer();
			pasteDt.setData('text/plain', 'one\ntwo\nthree');
			expect(pasteDataTransfer(editor, pasteDt)).toBe(true);
			expect(editor.doc.children('r1')).toEqual(['c1', 'c2']);
			expect(editor.doc.textOf('c1')).toBe('Aone\ntwo\nthree');

			// 5. SlashMenu typing never opens inside tableCell; Toolbar.setBlockType refuses converting tableCell;
			// explicit openInsert from inside a tableCell climbs to the enclosing table and inserts after it.
			editor.setSelection(caret('c2', 1));
			insertText(editor, ' /');
			expect(slash.open).toBe(false);
			slash.openInsert?.('c2', 'after');
			expect(slash.open).toBe(true);
			expect(slash.choose()).toBe(true);
			const afterTbl = editor.doc.children(null);
			expect(afterTbl[afterTbl.indexOf('tbl') + 1]).toBeTruthy();
			editor.undo();
			editor.setSelection(rangeSelection({ block: 'c2', offset: 0 }, { block: 'c2', offset: 1 }));
			toolbar.setBlockType('heading', { level: 1 });
			expect(editor.doc.block('c2')?.type).toBe('tableCell');

			// 6. BlockMenu opened on tableCell climbs to table, disables Turn into, and exposes table actions & switches
			editor.setSelection(caret('c2', 0));
			expect(blockMenu.open('c2')).toBe(true);
			expect(blockMenu.blockId).toBe('tbl');
			expect(blockMenu.items().find((i) => i.id === 'turnInto')?.disabled).toBe(true);
			const tableItemIds = blockMenu
				.items()
				.filter((i) => i.id.startsWith('table.'))
				.map((i) => i.id);
			expect(tableItemIds).toEqual([
				'table.insert-row-above',
				'table.insert-row-below',
				'table.insert-column-left',
				'table.insert-column-right',
				'table.delete-row',
				'table.delete-column',
				'table.distribute-columns',
				'table.header-row',
				'table.header-column',
				'table.full-width'
			]);

			// Toggle switches keep the block menu open and update block data + DOM attributes live
			expect(blockMenu.items().find((i) => i.id === 'table.header-row')?.checked).toBe(false);
			expect(blockMenu.activate('table.header-row')).toBe(true);
			expect(blockMenu.isOpen).toBe(true);
			expect(editor.doc.block('tbl')?.data.headerRow).toBe(true);
			expect(blockMenu.items().find((i) => i.id === 'table.header-row')?.checked).toBe(true);
			expect(
				host
					.querySelector('[data-edytor-block="tbl"]')
					?.getAttribute('data-edytor-table-header-row')
			).toBe('true');

			expect(blockMenu.activate('table.header-column')).toBe(true);
			expect(blockMenu.isOpen).toBe(true);
			expect(editor.doc.block('tbl')?.data.headerColumn).toBe(true);
			expect(
				host
					.querySelector('[data-edytor-block="tbl"]')
					?.getAttribute('data-edytor-table-header-column')
			).toBe('true');

			expect(blockMenu.items().find((i) => i.id === 'table.full-width')?.checked).toBe(true);
			expect(blockMenu.activate('table.full-width')).toBe(true);
			expect(blockMenu.isOpen).toBe(true);
			expect(editor.doc.block('tbl')?.data.fullWidth).toBe(false);
			expect(
				host
					.querySelector('[data-edytor-block="tbl"]')
					?.getAttribute('data-edytor-table-full-width')
			).toBe('false');

			// Row/column actions act at the last active cell (c2 = row 0, col 1) and close the menu
			expect(blockMenu.activate('table.insert-row-below')).toBe(true);
			expect(blockMenu.isOpen).toBe(false);
			expect(editor.doc.children('tbl')).toHaveLength(2);

			// Distribute columns resets explicit widths while preserving column IDs
			editor.transact((tx) => tx.patch('tbl', { data: { columns: [180, 220] } }));
			expect(blockMenu.open('tbl')).toBe(true);
			expect(blockMenu.activate('table.distribute-columns')).toBe(true);
			expect(editor.doc.block('tbl')?.data.columns).toEqual([{ id: 'c1' }, { id: 'c2' }]);
		});
	});
});
