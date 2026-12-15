// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	blocksSelection,
	caret,
	columnsPlugin,
	createEditor,
	createView,
	deleteBackward,
	rangeSelection,
	richTextPlugin,
	tablePlugin,
	type Editor,
	type JsonDoc,
	type MarkDef,
	type ViewHandle
} from '../../lib/core-entry.js';
import { moveTextRange } from '../../lib/commands/clipboard.js';
import { scrollCaretIntoView, targetRangeToPoints } from '../../lib/view/domSelection.js';
import { selectAll, stepHorizontal, stepVertical } from '../../lib/view/navigation.js';

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const mountView = (
	initial: JsonDoc,
	opts: { readonly?: boolean; marks?: Record<string, MarkDef> } = {}
): { editor: Editor; view: ViewHandle; host: HTMLDivElement } => {
	const host = document.createElement('div');
	document.body.appendChild(host);
	const editor = createEditor({
		initial,
		plugins: [richTextPlugin()],
		readonly: opts.readonly,
		marks: opts.marks,
		atoms: {
			mention: { tag: 'span' }
		}
	});
	const view = createView(editor, host);
	cleanups.push(() => {
		view.destroy();
		editor.destroy();
		host.remove();
	});
	return { editor, view, host };
};

const keyDown = (
	host: HTMLElement,
	key: string,
	init: Partial<KeyboardEventInit> = {}
): KeyboardEvent => {
	const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	host.dispatchEvent(e);
	return e;
};

const beforeInput = (
	host: HTMLElement,
	inputType: string,
	data: string | null = null,
	targetRange?: StaticRange
): InputEvent => {
	const e = new Event('beforeinput', { bubbles: true, cancelable: true }) as InputEvent;
	Object.defineProperty(e, 'inputType', { value: inputType });
	Object.defineProperty(e, 'data', { value: data });
	Object.defineProperty(e, 'getTargetRanges', {
		value: () => (targetRange ? [targetRange] : [])
	});
	host.dispatchEvent(e);
	return e;
};

describe('v9 browser view hardening', () => {
	test('horizontal navigation: graphemes, inline atoms, Shift+Arrow, Alt+Arrow word stepping', () => {
		const emoji = '👨‍👩‍👧‍👦'; // 11 UTF-16 code units
		const { editor, host } = mountView({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: `${emoji} hello ` },
						{ atom: true, id: 'a1', type: 'mention', data: { label: '@ada' } },
						{ text: ' world!' }
					]
				}
			]
		});

		editor.setSelection(caret('p1', 0));
		// Step over full ZWJ emoji grapheme in one press
		const e1 = keyDown(host, 'ArrowRight');
		expect(e1.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(caret('p1', emoji.length));

		// Step back over full ZWJ emoji grapheme
		keyDown(host, 'ArrowLeft');
		expect(editor.selection).toEqual(caret('p1', 0));

		// Alt+ArrowRight word stepping: skips emoji, then "hello", then atom, then "world", then "!"
		keyDown(host, 'ArrowRight', { altKey: true });
		expect(editor.selection).toEqual(caret('p1', emoji.length));
		keyDown(host, 'ArrowRight', { altKey: true });
		expect(editor.selection).toEqual(caret('p1', emoji.length + 6)); // after " hello"

		// Step right over length-1 inline atom '\uFFFC'
		const beforeAtom = emoji.length + 7; // right before '\uFFFC'
		editor.setSelection(caret('p1', beforeAtom));
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p1', beforeAtom + 1));
		keyDown(host, 'ArrowLeft');
		expect(editor.selection).toEqual(caret('p1', beforeAtom));

		// Shift+ArrowRight extends selection cleanly over atom
		keyDown(host, 'ArrowRight', { shiftKey: true });
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: beforeAtom }, { block: 'p1', offset: beforeAtom + 1 })
		);

		// Non-shift ArrowLeft collapses expanded range to start
		keyDown(host, 'ArrowLeft');
		expect(editor.selection).toEqual(caret('p1', beforeAtom));

		// Alt+ArrowLeft steps back by word
		keyDown(host, 'ArrowLeft', { altKey: true });
		expect(editor.selection).toEqual(caret('p1', emoji.length + 1)); // start of "hello"
	});

	test('RTL horizontal navigation swaps visual ArrowLeft / ArrowRight directions', () => {
		const { editor, host } = mountView({
			children: [{ id: 'rtl1', type: 'paragraph', runs: [{ text: 'مرحبا' }] }]
		});
		const blockEl = host.querySelector('[data-edytor-block="rtl1"]') as HTMLElement;
		blockEl.style.direction = 'rtl';

		editor.setSelection(caret('rtl1', 2));
		// In RTL, ArrowLeft advances logically forward (+1)
		expect(stepHorizontal(editor, host, -1, false)).toBe(true);
		expect(editor.selection).toEqual(caret('rtl1', 3));

		// In RTL, ArrowRight steps logically backward (-1)
		expect(stepHorizontal(editor, host, 1, false)).toBe(true);
		expect(editor.selection).toEqual(caret('rtl1', 2));
	});

	test('void block keyboard navigation (horizontal & vertical) and selection decorations', () => {
		const { editor, host } = mountView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'One' }] },
				{ id: 'd1', type: 'divider' },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Two' }] }
			]
		});
		const divEl = host.querySelector('[data-edytor-block="d1"]') as HTMLElement;

		// ArrowRight from end of p1 selects void divider as blocksSelection
		editor.setSelection(caret('p1', 3));
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(blocksSelection(['d1']));
		expect(divEl.getAttribute('data-edytor-selected')).toBe('true');
		expect(divEl.getAttribute('data-edytor-selected')).toBe('true');

		// ArrowRight from void divider lands at start of p2 and clears data-edytor-selected
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p2', 0));
		expect(divEl.hasAttribute('data-edytor-selected')).toBe(false);

		// Vertical ArrowUp at start of p2 selects void divider
		keyDown(host, 'ArrowUp');
		expect(editor.selection).toEqual(blocksSelection(['d1']));
		expect(divEl.getAttribute('data-edytor-selected')).toBe('true');

		// Vertical ArrowUp from void divider lands at end of p1
		keyDown(host, 'ArrowUp');
		expect(editor.selection).toEqual(caret('p1', 3));

		// Shift+ArrowRight from end of p1 skips void divider and extends range to p2:0
		keyDown(host, 'ArrowRight', { shiftKey: true });
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 3 }, { block: 'p2', offset: 0 })
		);

		// Vertical step in middle of block returns false so browser handles wrapped lines
		editor.setSelection(caret('p1', 1));
		expect(stepVertical(editor, 1, false)).toBe(false);
		expect(stepVertical(editor, -1, false)).toBe(false);
	});

	test('three-step Mod+A select-all ladder (text → block/table → all blocks), typing on block selection, and Escape', () => {
		const { editor, host } = mountView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'First' }] },
				{ id: 'd1', type: 'divider' },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second' }] }
			]
		});

		editor.setSelection(caret('p1', 2));
		// 1st Mod+A selects current block's full text
		const a1 = keyDown(host, 'a', { ctrlKey: true });
		expect(a1.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 })
		);

		// 2nd Mod+A promotes to block selection for the current block
		const a2 = keyDown(host, 'a', { ctrlKey: true });
		expect(a2.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(blocksSelection(['p1']));
		expect(
			host.querySelector('[data-edytor-block="p1"]')?.getAttribute('data-edytor-selected')
		).toBe('true');

		// 3rd Mod+A selects every block in the document
		const a3 = keyDown(host, 'a', { ctrlKey: true });
		expect(a3.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(blocksSelection(['p1', 'd1', 'p2']));

		// On an empty block, 1st Mod+A selects the block, 2nd Mod+A selects all blocks
		const { editor: ed2, host: host2 } = mountView({
			children: [
				{ id: 'e1', type: 'paragraph', runs: [] },
				{ id: 'e2', type: 'paragraph', runs: [{ text: 'Tail' }] }
			]
		});
		ed2.setSelection(caret('e1', 0));
		selectAll(ed2);
		expect(ed2.selection).toEqual(blocksSelection(['e1']));
		selectAll(ed2);
		expect(ed2.selection).toEqual(blocksSelection(['e1', 'e2']));

		// Typing a printable key while blocks are selected replaces them cleanly
		const typed = keyDown(host2, 'x');
		expect(typed.defaultPrevented).toBe(true);
		expect(ed2.doc.order().length).toBe(1);
		expect(ed2.doc.textOf(ed2.doc.order()[0]!)).toBe('x');

		// Inside a table nested in a toggle: cell text → table subtree → toggle subtree → all blocks
		const tblHost = document.createElement('div');
		document.body.appendChild(tblHost);
		const tblEd = createEditor({
			initial: {
				children: [
					{ id: 'tp', type: 'paragraph', runs: [{ text: 'Above' }] },
					{
						id: 'tg1',
						type: 'toggle',
						data: { open: true },
						runs: [{ text: 'Section' }],
						children: [
							{
								id: 'tbl1',
								type: 'table',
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
				]
			},
			plugins: [richTextPlugin(), tablePlugin()]
		});
		const tblView = createView(tblEd, tblHost);
		cleanups.push(() => {
			tblView.destroy();
			tblEd.destroy();
			tblHost.remove();
		});
		tblEd.setSelection(caret('tc1', 1));
		selectAll(tblEd);
		expect(tblEd.selection).toEqual(
			rangeSelection({ block: 'tc1', offset: 0 }, { block: 'tc1', offset: 4 })
		);
		selectAll(tblEd);
		expect(tblEd.selection).toEqual(blocksSelection(['tbl1', 'tr1', 'tc1']));
		// Escape from table block selection lands caret in first editable cell (not on table container)
		keyDown(tblHost, 'Escape');
		expect(tblEd.selection).toEqual(caret('tc1', 0));
		selectAll(tblEd);
		selectAll(tblEd);
		expect(tblEd.selection).toEqual(blocksSelection(['tbl1', 'tr1', 'tc1']));
		selectAll(tblEd);
		expect(tblEd.selection).toEqual(blocksSelection(['tg1', 'tbl1', 'tr1', 'tc1']));
		selectAll(tblEd);
		expect(tblEd.selection).toEqual(blocksSelection(['tp', 'tg1', 'tbl1', 'tr1', 'tc1']));

		// Deeply nested list + columns: climbs parent by parent up to root, then selects all blocks
		const nestHost = document.createElement('div');
		document.body.appendChild(nestHost);
		const nestEd = createEditor({
			initial: {
				children: [
					{
						id: 'b1',
						type: 'bullet',
						runs: [{ text: 'L1' }],
						children: [
							{
								id: 'b2',
								type: 'bullet',
								runs: [{ text: 'L2' }],
								children: [{ id: 'b3', type: 'bullet', runs: [{ text: 'L3' }] }]
							}
						]
					},
					{
						id: 'cols1',
						type: 'columns',
						data: { count: 2 },
						children: [
							{
								id: 'col1',
								type: 'column',
								children: [{ id: 'c1p', type: 'paragraph', runs: [{ text: 'Left' }] }]
							},
							{
								id: 'col2',
								type: 'column',
								children: [{ id: 'c2p', type: 'paragraph', runs: [{ text: 'Right' }] }]
							}
						]
					}
				]
			},
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		const nestView = createView(nestEd, nestHost);
		cleanups.push(() => {
			nestView.destroy();
			nestEd.destroy();
			nestHost.remove();
		});

		nestEd.setSelection(caret('b3', 1));
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(
			rangeSelection({ block: 'b3', offset: 0 }, { block: 'b3', offset: 2 })
		);
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(blocksSelection(['b3']));
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(blocksSelection(nestEd.doc.order()));

		// Inside a column: text → block → columns layout (skipping internal column wrapper) → all blocks
		nestEd.setSelection(caret('c1p', 1));
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(
			rangeSelection({ block: 'c1p', offset: 0 }, { block: 'c1p', offset: 4 })
		);
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(blocksSelection(['c1p']));
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(blocksSelection(['cols1', 'col1', 'c1p', 'col2', 'c2p']));
		selectAll(nestEd);
		expect(nestEd.selection).toEqual(blocksSelection(nestEd.doc.order()));

		// Deleting a parent block selection promotes unselected children (`del.blocks.promote`)
		nestEd.setSelection(blocksSelection(['b1']));
		deleteBackward(nestEd);
		expect(nestEd.doc.block('b1')).toBeUndefined();
		expect(nestEd.doc.block('b2')).toBeDefined();
		expect(nestEd.doc.parentOf('b2')).toBeNull();
		expect(nestEd.selection?.kind).toBe('range');
		if (nestEd.selection?.kind === 'range') {
			expect(nestEd.doc.block(nestEd.selection.anchor.block)).toBeDefined();
		}

		// Escape on void block selection collapses to caret in adjacent editable block
		editor.setSelection(blocksSelection(['d1']));
		keyDown(host, 'Escape');
		expect(editor.selection).toEqual(caret('p2', 0));

		// Escape on collapsed caret blurs host
		const blurSpy = vi.spyOn(host, 'blur');
		keyDown(host, 'Escape');
		expect(blurSpy).toHaveBeenCalledTimes(1);
	});

	test('pointer: void block click, triple-click, Shift+click, click below last block, and multi-block drag', () => {
		const { editor, host } = mountView({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'Alpha ' }, { text: 'Beta', marks: { bold: true } }]
				},
				{ id: 'd1', type: 'divider' },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Gamma' }] }
			]
		});

		const divEl = host.querySelector('[data-edytor-block="d1"]') as HTMLElement;
		const p1Content = host.querySelector(
			'[data-edytor-block="p1"] [data-edytor-content]'
		) as HTMLElement;
		const p1Bold = p1Content.querySelector('strong') as HTMLElement;
		const p2Content = host.querySelector(
			'[data-edytor-block="p2"] [data-edytor-content]'
		) as HTMLElement;

		// 1. Clicking a void block selects it and prevents default
		const voidClick = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
		divEl.dispatchEvent(voidClick);
		expect(voidClick.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(blocksSelection(['d1']));
		expect(divEl.getAttribute('data-edytor-selected')).toBe('true');

		// 2. Triple-click selects the entire clicked block
		const triple = new MouseEvent('mousedown', {
			bubbles: true,
			cancelable: true,
			button: 0,
			detail: 3
		});
		p1Content.dispatchEvent(triple);
		expect(triple.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 10 })
		);

		// 3. Shift+click extends current range selection to clicked point
		editor.setSelection(caret('p1', 1));
		const shiftClick = new MouseEvent('mousedown', {
			bubbles: true,
			cancelable: true,
			button: 0,
			shiftKey: true
		});
		p1Bold.dispatchEvent(shiftClick);
		expect(shiftClick.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 1 }, { block: 'p1', offset: 6 })
		);

		// 4. Clicking below the last block (on host) places caret at end of last block
		const belowClick = new MouseEvent('mousedown', {
			bubbles: true,
			cancelable: true,
			button: 0
		});
		host.dispatchEvent(belowClick);
		expect(belowClick.defaultPrevented).toBe(true);
		expect(editor.selection).toEqual(caret('p2', 5));

		// 5. Dragging across multiple blocks updates range selection on pointerup
		const p1Text = p1Content.firstChild as Text;
		const p2Text = p2Content.firstChild as Text;
		p1Content.dispatchEvent(
			new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
		);
		const domSel = document.getSelection()!;
		domSel.setBaseAndExtent(p1Text, 2, p2Text, 3);
		document.dispatchEvent(
			new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0 })
		);
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 2 }, { block: 'p2', offset: 3 })
		);

		// 6. Clicking an empty document materializes the first block
		const { editor: emptyEd, host: emptyHost } = mountView({ children: [] });
		expect(emptyEd.doc.order().length).toBe(0);
		const emptyPlaceholder = emptyHost.querySelector('[data-edytor-empty]') as HTMLElement;
		emptyPlaceholder.dispatchEvent(
			new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
		);
		expect(emptyEd.doc.order().length).toBe(1);
		expect(emptyEd.selection).toEqual(caret(emptyEd.doc.order()[0]!, 0));
	});

	test('beforeinput respects getTargetRanges() for autocorrect, swipe-delete, and insertText', () => {
		const { editor, host } = mountView({
			children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'I love teh editor' }] }]
		});
		const p1Content = host.querySelector(
			'[data-edytor-block="p1"] [data-edytor-content]'
		) as HTMLElement;
		const textNode = p1Content.firstChild as Text;

		// Caret is at end of block, while Safari/Android autocorrect targets "teh" (7..10)
		editor.setSelection(caret('p1', 17));
		const sr = {
			startContainer: textNode,
			startOffset: 7,
			endContainer: textNode,
			endOffset: 10,
			collapsed: false
		} as StaticRange;

		const ev = beforeInput(host, 'insertReplacementText', 'the', sr);
		expect(ev.defaultPrevented).toBe(true);
		expect(targetRangeToPoints(host, ev)).toEqual({
			start: { block: 'p1', offset: 7 },
			end: { block: 'p1', offset: 10 }
		});
		expect(editor.doc.textOf('p1')).toBe('I love the editor');
		expect(editor.selection).toEqual(caret('p1', 10));

		// Swipe-delete via deleteContentBackward with multi-char target range ("editor" 11..17)
		const textNode2 = p1Content.firstChild as Text;
		const srDel = {
			startContainer: textNode2,
			startOffset: 11,
			endContainer: textNode2,
			endOffset: 17,
			collapsed: false
		} as StaticRange;
		beforeInput(host, 'deleteContentBackward', null, srDel);
		expect(editor.doc.textOf('p1')).toBe('I love the ');
		expect(editor.selection).toEqual(caret('p1', 11));

		// scrollCaretIntoView safely no-ops in jsdom (empty rects) and scrolls via absolute scrollTo when off-screen
		const scrollSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		scrollCaretIntoView(host);
		expect(scrollSpy).not.toHaveBeenCalled();

		const origCreateRange = document.createRange.bind(document);
		let stubRect = { top: 2000, bottom: 2020, left: 0, right: 2, width: 2, height: 20 } as DOMRect;
		vi.spyOn(document, 'createRange').mockImplementation(() => {
			const r = origCreateRange();
			r.getClientRects = () => [stubRect] as unknown as DOMRectList;
			return r;
		});
		scrollCaretIntoView(host);
		expect(scrollSpy).toHaveBeenCalledTimes(1);

		// iOS WKWebView regressions: visualViewport.offsetTop=335 with pageTop===scrollY,
		// collapsed innerHeight=429 vs stable clientHeight=764, and dead zone next to toolbar.
		scrollSpy.mockClear();
		const prevScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
		const prevInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
		const prevClientH = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
		const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
		Object.defineProperty(window, 'scrollY', { value: 600, configurable: true });
		Object.defineProperty(window, 'innerHeight', { value: 429, configurable: true });
		Object.defineProperty(document.documentElement, 'clientHeight', {
			value: 764,
			configurable: true
		});
		Object.defineProperty(window, 'visualViewport', {
			value: { offsetTop: 335, pageTop: 600, height: 429 },
			configurable: true
		});
		document.documentElement.style.setProperty('--edytor-kb-inset', '379px');
		try {
			// Visible caret at y=153 must NOT jump upward despite visualViewport.offsetTop=335.
			stubRect = { top: 153, bottom: 173, left: 0, right: 2, width: 2, height: 20 } as DOMRect;
			scrollCaretIntoView(host);
			expect(scrollSpy).not.toHaveBeenCalled();

			// Visible caret right above the toolbar (bottom=380 <= 764-379=385) stays put (dead zone).
			stubRect = { top: 360, bottom: 380, left: 0, right: 2, width: 2, height: 20 } as DOMRect;
			scrollCaretIntoView(host);
			expect(scrollSpy).not.toHaveBeenCalled();

			// Caret covered by keyboard/toolbar (bottom=420 > 385) scrolls absolutely to scrollY + (420 - 385 + 24) = 659.
			stubRect = { top: 400, bottom: 420, left: 0, right: 2, width: 2, height: 20 } as DOMRect;
			scrollCaretIntoView(host);
			expect(scrollSpy).toHaveBeenCalledWith(0, 659);
		} finally {
			document.documentElement.style.removeProperty('--edytor-kb-inset');
			if (prevScrollY) Object.defineProperty(window, 'scrollY', prevScrollY);
			if (prevInnerH) Object.defineProperty(window, 'innerHeight', prevInnerH);
			if (prevClientH) Object.defineProperty(document.documentElement, 'clientHeight', prevClientH);
			else Reflect.deleteProperty(document.documentElement, 'clientHeight');
			if (prevVv) Object.defineProperty(window, 'visualViewport', prevVv);
			else Reflect.deleteProperty(window, 'visualViewport');
		}
		vi.restoreAllMocks();
	});

	test('IME composition: empty doc materialization, expanded range commit, and cancel DOM restore', () => {
		// 1. Composition starting on an empty document materializes first block
		const { editor: emptyEd, host: emptyHost } = mountView({ children: [] });
		emptyHost.dispatchEvent(new Event('compositionstart'));
		expect(emptyEd.doc.order().length).toBe(1);
		emptyHost.dispatchEvent(new Event('compositionupdate'));
		const commitEmpty = new Event('compositionend') as CompositionEvent;
		Object.defineProperty(commitEmpty, 'data', { value: '東京' });
		emptyHost.dispatchEvent(commitEmpty);
		const firstId = emptyEd.doc.order()[0]!;
		expect(emptyEd.doc.textOf(firstId)).toBe('東京');
		expect(emptyEd.selection).toEqual(caret(firstId, 2));

		// 2. Composition over expanded multi-block range deletes range and commits cleanly
		const { editor, host } = mountView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello world' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Goodbye!' }] }
			]
		});
		editor.setSelection(rangeSelection({ block: 'p1', offset: 6 }, { block: 'p2', offset: 4 }));
		host.dispatchEvent(new Event('compositionstart'));
		expect(editor.doc.textOf('p1')).toBe('Hello bye!');
		const commitRange = new Event('compositionend') as CompositionEvent;
		Object.defineProperty(commitRange, 'data', { value: '世界' });
		host.dispatchEvent(commitRange);
		expect(editor.doc.textOf('p1')).toBe('Hello 世界bye!');
		expect(editor.selection).toEqual(caret('p1', 8));

		// 3. Empty cancel restores clean DOM even after browser mangles a mark node
		const { editor: ed3, host: host3 } = mountView({
			children: [{ id: 'm1', type: 'paragraph', runs: [{ text: 'Bold', marks: { bold: true } }] }]
		});
		const strong = host3.querySelector('strong[data-edytor-mark="bold"]') as HTMLElement;
		ed3.setSelection(caret('m1', 4));
		host3.dispatchEvent(new Event('compositionstart'));
		// Simulate IME mangling DOM inside <strong> with split text nodes and stray span
		strong.appendChild(document.createTextNode('にほん'));
		const stray = document.createElement('span');
		stray.textContent = 'ご';
		strong.appendChild(stray);
		const cancelEv = new Event('compositionend') as CompositionEvent;
		Object.defineProperty(cancelEv, 'data', { value: '' });
		host3.dispatchEvent(cancelEv);

		expect(ed3.doc.textOf('m1')).toBe('Bold');
		expect(strong.childNodes.length).toBe(1);
		expect(strong.textContent).toBe('Bold');
		expect(ed3.selection).toEqual(caret('m1', 4));
	});

	test('readonly syncs contentEditable / aria-readonly and blocks edits while allowing navigation', async () => {
		const { editor, host } = mountView(
			{ children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Locked' }] }] },
			{ readonly: true }
		);

		expect(host.contentEditable).toBe('false');
		expect(host.getAttribute('aria-readonly')).toBe('true');

		editor.setSelection(caret('p1', 0));
		// Navigation still works in readonly mode
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p1', 1));

		// Editing via beforeinput & keydown is blocked
		const bi = beforeInput(host, 'insertText', 'X');
		expect(bi.defaultPrevented).toBe(true);
		keyDown(host, 'Backspace');
		keyDown(host, 'Enter');
		expect(editor.doc.textOf('p1')).toBe('Locked');

		// Unauthorized DOM mutation in readonly mode is repaired by MutationObserver without altering model
		const content = host.querySelector('[data-edytor-content]') as HTMLElement;
		(content.firstChild as Text).data = 'Hacked';
		await Promise.resolve();
		expect(editor.doc.textOf('p1')).toBe('Locked');
		expect(content.textContent).toBe('Locked');

		// Toggling editor.readonly updates DOM attributes immediately
		editor.readonly = false;
		expect(host.contentEditable).toBe('true');
		expect(host.getAttribute('aria-readonly')).toBe('false');

		editor.readonly = true;
		expect(host.contentEditable).toBe('false');
		expect(host.getAttribute('aria-readonly')).toBe('true');
	});

	test('MutationObserver adopts spellcheck edits preserving marks and repairs mangled MarkIsland without remounting', async () => {
		let mountCount = 0;
		const { editor, host } = mountView(
			{
				children: [
					{
						id: 'p1',
						type: 'paragraph',
						runs: [{ text: 'Normal ' }, { text: 'Bld', marks: { bold: true } }, { text: ' tail' }]
					}
				]
			},
			{
				marks: {
					bold: {
						mount(wrapper, { slot }) {
							mountCount++;
							const strong = document.createElement('strong');
							strong.className = 'island-bold';
							strong.appendChild(slot);
							wrapper.appendChild(strong);
							return () => strong.remove();
						}
					}
				}
			}
		);

		expect(mountCount).toBe(1);
		const islandStrong = host.querySelector('strong.island-bold') as HTMLElement;
		const slot = islandStrong.querySelector('[data-edytor-mark-slot]') as HTMLElement;

		// Simulate browser spellcheck replacing "Bld" -> "Bold" by replacing text node AND injecting a stray span
		slot.replaceChildren(document.createTextNode('Bo'), document.createTextNode('ld'));
		await Promise.resolve();

		// Model adopted "Bold" while preserving the bold mark & surrounding text, and DOM is repaired in-place!
		expect(editor.doc.textOf('p1')).toBe('Normal Bold tail');
		const block = editor.doc.block('p1')!;
		expect(block.runs).toEqual([
			{ text: 'Normal ' },
			{ text: 'Bold', marks: { bold: true } },
			{ text: ' tail' }
		]);
		expect(host.querySelector('strong.island-bold')).toBe(islandStrong);
		expect(mountCount).toBe(1);
		expect(slot.childNodes.length).toBe(1);
		expect(slot.firstChild?.nodeType).toBe(3);
		expect(slot.textContent).toBe('Bold');
	});

	test('ArrowRight exits an active mark at its trailing edge (end of block and mid-block) and ArrowLeft exits at leading offset 0', () => {
		const { editor, host } = mountView({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [{ text: 'e is ' }, { text: 'editable', marks: { code: true } }]
				},
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'next' }] }
			]
		});

		// Caret at end of `editable` (offset 13): ArrowRight exits code mark first instead of jumping to p2
		editor.setSelection(caret('p1', 13));
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p1', 13, {}));

		// Typing via beforeinput preserves the exited empty marks and inserts plain text outside <code>
		beforeInput(host, 'insertText', ' plain');
		expect(editor.doc.block('p1')?.runs).toEqual([
			{ text: 'e is ' },
			{ text: 'editable', marks: { code: true } },
			{ text: ' plain' }
		]);

		// Second ArrowRight at end of plain text crosses cleanly to p2
		editor.setSelection(caret('p1', 19));
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p2', 0));

		// Mid-block trailing edge of `editable` (offset 13 before " plain"): ArrowRight exits code mark
		editor.setSelection(caret('p1', 13));
		keyDown(host, 'ArrowRight');
		expect(editor.selection).toEqual(caret('p1', 13, {}));
		beforeInput(host, 'insertText', '!');
		expect(editor.doc.block('p1')?.runs).toEqual([
			{ text: 'e is ' },
			{ text: 'editable', marks: { code: true } },
			{ text: '! plain' }
		]);

		// ArrowLeft at offset 0 of a leading mark exits to plain text before it
		const { editor: ed2, host: host2 } = mountView({
			children: [{ id: 'a', type: 'paragraph', runs: [{ text: 'code', marks: { code: true } }] }]
		});
		ed2.setSelection(caret('a', 0));
		keyDown(host2, 'ArrowLeft');
		expect(ed2.selection).toEqual(caret('a', 0, {}));
		beforeInput(host2, 'insertText', 'pre ');
		expect(ed2.doc.block('a')?.runs).toEqual([
			{ text: 'pre ' },
			{ text: 'code', marks: { code: true } }
		]);

		// ArrowRight right before a soft break ('\n') exits the active mark even if '\n' is marked
		const { editor: ed3, host: host3 } = mountView({
			children: [
				{
					id: 's1',
					type: 'paragraph',
					runs: [{ text: 'top\nbot', marks: { bold: true } }]
				}
			]
		});
		ed3.setSelection(caret('s1', 3)); // right before '\n'
		keyDown(host3, 'ArrowRight');
		expect(ed3.selection).toEqual(caret('s1', 3, {}));
		beforeInput(host3, 'insertText', ' out');
		expect(ed3.doc.block('s1')?.runs).toEqual([
			{ text: 'top', marks: { bold: true } },
			{ text: ' out' },
			{ text: '\nbot', marks: { bold: true } }
		]);

		// Shift+Enter at end of inline code strips code/link marks from the soft break
		const { editor: ed4, host: host4 } = mountView({
			children: [
				{
					id: 'c1',
					type: 'paragraph',
					runs: [{ text: 'editable', marks: { code: true } }]
				}
			]
		});
		ed4.setSelection(caret('c1', 8));
		beforeInput(host4, 'insertLineBreak');
		beforeInput(host4, 'insertText', 'next');
		expect(ed4.doc.block('c1')?.runs).toEqual([
			{ text: 'editable', marks: { code: true } },
			{ text: '\nnext' }
		]);
	});

	test('moveTextRange: same-line forward/backward, cross-block, multi-block, Alt-copy with fresh atom IDs, self-drop no-op, and 1-step undo', () => {
		const { editor } = mountView({
			children: [
				{
					id: 'p1',
					type: 'paragraph',
					runs: [
						{ text: 'Hello ' },
						{ text: 'bold', marks: { bold: true } },
						{ text: ' ' },
						{ atom: true, id: 'a1', type: 'mention', data: { label: '@ada' } },
						{ text: ' world' }
					]
				},
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second line' }] },
				{ id: 'p3', type: 'paragraph', runs: [{ text: 'Third line' }] }
			]
		});

		// Drop inside self is a no-op
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 6 },
				{ block: 'p1', offset: 12 },
				{ block: 'p1', offset: 9 }
			)
		).toBe(false);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC world');

		// Same-line forward move: "bold \uFFFC" (6..12) to end of p1 (18)
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 6 },
				{ block: 'p1', offset: 12 },
				{ block: 'p1', offset: 18 }
			)
		).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello  worldbold \uFFFC');
		expect(editor.doc.block('p1')?.runs).toEqual([
			{ text: 'Hello  world' },
			{ text: 'bold', marks: { bold: true } },
			{ text: ' ' },
			{ atom: true, id: 'a1', type: 'mention', data: { label: '@ada' } }
		]);
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 12 }, { block: 'p1', offset: 18 })
		);

		// Single Undo restores original line completely
		expect(editor.undo()).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC world');

		// Same-line backward move: "world" (13..18) to offset 0
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 13 },
				{ block: 'p1', offset: 18 },
				{ block: 'p1', offset: 0 }
			)
		).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('worldHello bold \uFFFC ');
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 })
		);
		expect(editor.undo()).toBe(true);

		// Cross-block move preserving marks & atom: "bold \uFFFC" (p1:6..12) into p2 at offset 7
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 6 },
				{ block: 'p1', offset: 12 },
				{ block: 'p2', offset: 7 }
			)
		).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello  world');
		expect(editor.doc.textOf('p2')).toBe('Second bold \uFFFCline');
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p2', offset: 7 }, { block: 'p2', offset: 13 })
		);

		// Single Undo restores both source and destination blocks
		expect(editor.undo()).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC world');
		expect(editor.doc.textOf('p2')).toBe('Second line');

		// Alt-copy preserves source and mints fresh atom ID
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 6 },
				{ block: 'p1', offset: 12 },
				{ block: 'p2', offset: 0 },
				true
			)
		).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC world');
		expect(editor.doc.textOf('p2')).toBe('bold \uFFFCSecond line');
		const copiedAtom = editor.doc.block('p2')?.runs.find((r) => 'atom' in r);
		expect(copiedAtom && 'atom' in copiedAtom ? copiedAtom.id : null).not.toBe('a1');
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p2', offset: 0 }, { block: 'p2', offset: 6 })
		);
		expect(editor.undo()).toBe(true);
		expect(editor.doc.textOf('p2')).toBe('Second line');

		// Multi-block move into a third block and 1-step Undo
		expect(
			moveTextRange(
				editor,
				{ block: 'p1', offset: 13 },
				{ block: 'p2', offset: 6 },
				{ block: 'p3', offset: 6 }
			)
		).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC  line');
		expect(editor.doc.block('p2')).toBeUndefined();
		expect(editor.doc.textOf('p3')).toBe('Third world');
		const ord = editor.doc.order();
		expect(ord.length).toBe(3);
		expect(editor.doc.textOf(ord[2]!)).toBe('Secondline');
		expect(editor.undo()).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Hello bold \uFFFC world');
		expect(editor.doc.textOf('p2')).toBe('Second line');
		expect(editor.doc.textOf('p3')).toBe('Third line');
	});

	test('native DOM dragstart/dragover/drop/dragend moves and Alt-copies selected text without hijacking block handles', () => {
		const { editor, host, view } = mountView({
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha Beta Gamma' }] },
				{ id: 'p2', type: 'paragraph', runs: [{ text: 'Target text' }] }
			]
		});

		const makeDt = () => {
			const store: Record<string, string> = {};
			return {
				effectAllowed: 'uninitialized',
				dropEffect: 'none',
				setData: (k: string, v: string) => {
					store[k] = v;
				},
				getData: (k: string) => store[k] ?? '',
				store
			} as unknown as DataTransfer & { store: Record<string, string> };
		};
		const dragEvent = (
			type: string,
			dt: DataTransfer,
			opts: { altKey?: boolean; clientX?: number; clientY?: number } = {}
		) => {
			const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
			Object.defineProperty(e, 'dataTransfer', { value: dt });
			Object.defineProperty(e, 'altKey', { value: !!opts.altKey });
			Object.defineProperty(e, 'clientX', { value: opts.clientX ?? 10 });
			Object.defineProperty(e, 'clientY', { value: opts.clientY ?? 10 });
			return e;
		};

		// Mock document.caretRangeFromPoint to resolve drop coordinates onto p2 offset 7 ("Target |text")
		const p2Text = view.renderer.contentOf('p2')!.firstChild as Text;
		const origCaretRange = (document as Document & { caretRangeFromPoint?: unknown })
			.caretRangeFromPoint;
		(
			document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range }
		).caretRangeFromPoint = () => {
			const r = document.createRange();
			r.setStart(p2Text, 7);
			r.collapse(true);
			return r;
		};
		cleanups.push(() => {
			(document as Document & { caretRangeFromPoint?: unknown }).caretRangeFromPoint =
				origCaretRange;
		});

		// Select "Alpha " (0..6) in p1
		editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 6 }));
		const p1Content = view.renderer.contentOf('p1')!;

		// 1. Block drag handle / [draggable="true"] inside host is ignored by text drag
		const handle = document.createElement('button');
		handle.setAttribute('data-edytor-drag-handle', '');
		host.appendChild(handle);
		const handleDt = makeDt();
		handle.dispatchEvent(dragEvent('dragstart', handleDt));
		expect(handleDt.store['text/plain']).toBeUndefined();
		const overAfterHandle = dragEvent('dragover', handleDt);
		host.dispatchEvent(overAfterHandle);
		expect(overAfterHandle.defaultPrevented).toBe(false);
		handle.remove();

		// 2. Native text dragstart -> dragover -> drop moves "Alpha " to p2:7 in 1 undo step
		const moveDt = makeDt();
		p1Content.dispatchEvent(dragEvent('dragstart', moveDt));
		expect(moveDt.store['text/plain']).toBe('Alpha ');
		expect(moveDt.effectAllowed).toBe('copyMove');

		const overMove = dragEvent('dragover', moveDt);
		host.dispatchEvent(overMove);
		expect(overMove.defaultPrevented).toBe(true);
		expect(moveDt.dropEffect).toBe('move');

		const dropMove = dragEvent('drop', moveDt);
		host.dispatchEvent(dropMove);
		expect(dropMove.defaultPrevented).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Beta Gamma');
		expect(editor.doc.textOf('p2')).toBe('Target Alpha text');
		expect(editor.selection).toEqual(
			rangeSelection({ block: 'p2', offset: 7 }, { block: 'p2', offset: 13 })
		);

		// Single Undo restores both blocks
		expect(editor.undo()).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('Alpha Beta Gamma');
		expect(editor.doc.textOf('p2')).toBe('Target text');

		// 3. Alt-drag copies instead of moving
		const p2FreshText = view.renderer.contentOf('p2')!.firstChild as Text;
		(
			document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range }
		).caretRangeFromPoint = () => {
			const r = document.createRange();
			r.setStart(p2FreshText, 7);
			r.collapse(true);
			return r;
		};
		editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 6 }));
		const copyDt = makeDt();
		p1Content.dispatchEvent(dragEvent('dragstart', copyDt));
		const overCopy = dragEvent('dragover', copyDt, { altKey: true });
		host.dispatchEvent(overCopy);
		expect(overCopy.defaultPrevented).toBe(true);
		expect(copyDt.dropEffect).toBe('copy');
		host.dispatchEvent(dragEvent('drop', copyDt, { altKey: true }));
		expect(editor.doc.textOf('p1')).toBe('Alpha Beta Gamma');
		expect(editor.doc.textOf('p2')).toBe('Target Alpha text');

		// 4. dragend clears state so a later drop is ignored
		editor.setSelection(rangeSelection({ block: 'p1', offset: 0 }, { block: 'p1', offset: 5 }));
		const cancelDt = makeDt();
		p1Content.dispatchEvent(dragEvent('dragstart', cancelDt));
		document.dispatchEvent(dragEvent('dragend', cancelDt));
		const dropAfterEnd = dragEvent('drop', cancelDt);
		host.dispatchEvent(dropAfterEnd);
		expect(dropAfterEnd.defaultPrevented).toBe(false);
	});

	test('mobile plain Enter defers to beforeinput insertParagraph without misclassifying after Backspace', () => {
		const origDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
		const setUa = (ua: string) =>
			Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
		try {
			const { editor, host } = mountView({
				children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Hello' }] }]
			});
			editor.setSelection(caret('p1', 5));

			// 1. Mobile UA: plain Enter is not preventDefaulted on keydown (lets iOS flip Shift/autocapitalize),
			// and splits when beforeinput(insertParagraph) arrives — even immediately after a Backspace keydown.
			setUa(
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'
			);
			const backDown = keyDown(host, 'Backspace');
			expect(backDown.defaultPrevented).toBe(false);

			const enterDown = keyDown(host, 'Enter');
			expect(enterDown.defaultPrevented).toBe(false);
			expect(editor.doc.order()).toEqual(['p1']);

			const bi = beforeInput(host, 'insertParagraph');
			expect(bi.defaultPrevented).toBe(true);
			expect(editor.doc.order().length).toBe(2);
			expect(editor.doc.textOf('p1')).toBe('Hello');
			expect(editor.doc.textOf(editor.doc.order()[1]!)).toBe('');

			// 2. Mobile Enter with shiftKey=true (iOS auto-capitalize Shift on an empty new block)
			// must ALSO defer to beforeinput so Return exits empty lists / splits via insertParagraph
			// while hardware Shift+Enter still inserts a soft break via insertLineBreak.
			const autoShiftEnter = keyDown(host, 'Enter', { shiftKey: true });
			expect(autoShiftEnter.defaultPrevented).toBe(false);
			expect(editor.doc.textOf(editor.doc.order()[1]!)).toBe('');

			const biPara = beforeInput(host, 'insertParagraph');
			expect(biPara.defaultPrevented).toBe(true);
			expect(editor.doc.order().length).toBe(3);
			expect(editor.doc.textOf(editor.doc.order()[1]!)).toBe('');

			const hwShiftEnter = keyDown(host, 'Enter', { shiftKey: true });
			expect(hwShiftEnter.defaultPrevented).toBe(false);
			const biLine = beforeInput(host, 'insertLineBreak');
			expect(biLine.defaultPrevented).toBe(true);
			expect(editor.doc.textOf(editor.doc.order()[2]!)).toBe('\n');

			// 3. Desktop UA keeps synchronous keydown Enter and Shift+Enter handling.
			setUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0');
			const desktopEnter = keyDown(host, 'Enter');
			expect(desktopEnter.defaultPrevented).toBe(true);
			expect(editor.doc.order().length).toBe(4);
			const desktopShiftEnter = keyDown(host, 'Enter', { shiftKey: true });
			expect(desktopShiftEnter.defaultPrevented).toBe(true);
			expect(editor.doc.textOf(editor.doc.order()[3]!)).toBe('\n');
		} finally {
			if (origDesc) Object.defineProperty(navigator, 'userAgent', origDesc);
			else delete (navigator as unknown as { userAgent?: string }).userAgent;
		}
	});

	test('touch tap and fallback click beside a mention-only block focus it with a visible caret anchor', () => {
		const origPos = (document as Document & { caretPositionFromPoint?: unknown })
			.caretPositionFromPoint;
		try {
			const { editor, host, view } = mountView({
				children: [
					{ id: 'b1', type: 'paragraph', runs: [{ text: 'First' }] },
					{
						id: 'b2',
						type: 'paragraph',
						runs: [{ atom: true, id: 'm1', type: 'mention', data: { id: 'u1', label: 'Ada' } }]
					},
					{ id: 'b3', type: 'paragraph', runs: [{ text: 'Third' }] }
				]
			});
			host.tabIndex = 0;
			const b2Content = view.renderer.contentOf('b2')!;
			const b3Text = view.renderer.contentOf('b3')!.firstChild as Text;
			editor.setSelection(caret('b1', 5));

			// 1. Touch tap beside the sole mention: pointerdown(touch) -> pointerup -> mousedown -> click
			// Even when caretPositionFromPoint points at (b2Content, 1) (right after contenteditable=false),
			// mousedown places a collapsed caret at b2:1 and parks a caretAnchor for a visible iOS caret.
			Object.defineProperty(document, 'caretPositionFromPoint', {
				value: () => ({ offsetNode: b2Content, offset: 1, getClientRect: () => null }),
				configurable: true,
				writable: true
			});

			const pd = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
			Object.defineProperty(pd, 'pointerType', { value: 'touch' });
			b2Content.dispatchEvent(pd);
			document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true }));
			const md = new MouseEvent('mousedown', {
				bubbles: true,
				cancelable: true,
				button: 0,
				detail: 1
			});
			b2Content.dispatchEvent(md);
			expect(md.defaultPrevented).toBe(true);
			expect(document.activeElement).toBe(host);
			expect(editor.selection).toEqual(caret('b2', 1));
			expect(b2Content.querySelector('[data-edytor-caret-anchor="true"]')).not.toBeNull();

			// Typing inserts after the mention and preserves the atom.
			beforeInput(host, 'insertText', ' hi');
			expect(editor.doc.textOf('b2')).toBe('\uFFFC hi');

			// 2. Desktop click rescue: if the browser placed DOM selection in another block (b3)
			// on a click inside an atom-containing block, click rescues the caret into that block.
			editor.transact((tx) => {
				tx.splice('b2', 1, 3);
				tx.select(caret('b3', 2));
			});
			const pdMouse = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
			Object.defineProperty(pdMouse, 'pointerType', { value: 'mouse' });
			b2Content.dispatchEvent(pdMouse);
			const sel = window.getSelection()!;
			sel.setBaseAndExtent(b3Text, 2, b3Text, 2);
			document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true }));
			const clk = new MouseEvent('click', {
				bubbles: true,
				cancelable: true,
				button: 0,
				detail: 1
			});
			b2Content.dispatchEvent(clk);
			expect(clk.defaultPrevented).toBe(true);
			expect(editor.selection).toEqual(caret('b2', 1));
		} finally {
			if (origPos === undefined)
				Reflect.deleteProperty(
					document as unknown as Record<string, unknown>,
					'caretPositionFromPoint'
				);
			else
				Object.defineProperty(document, 'caretPositionFromPoint', {
					value: origPos,
					configurable: true,
					writable: true
				});
		}
	});
});
