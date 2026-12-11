import { afterEach, describe, expect, test } from 'vitest';
import { createEditor } from '$lib/core/editor.js';
import { createLocalBackend } from '$lib/core/local.js';
import { caret } from '$lib/core/selection.js';
import type { BlockDef, BlockId, Editor } from '$lib/core/types.js';
import { createCrdtBackend } from '$lib/crdt/v9/backend.js';
import { createDocument } from '$lib/crdt/index.js';
import { indexChecks } from '$lib/crdt/text/runs.js';
import { insertColumns, columnsPlugin } from '$lib/plugins/columns.js';
import { createFindController } from '$lib/plugins/find.js';
import { richTextPlugin } from '$lib/plugins/richText.js';
import { createSuggestionsController, suggestionsPlugin } from '$lib/plugins/suggestions.js';
import { insertTable, tablePlugin } from '$lib/plugins/table.js';
import { createView, type ViewHandle } from '$lib/view/view.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

const mountEditor = (editor: Editor): { host: HTMLDivElement; view: ViewHandle } => {
	const host = document.createElement('div');
	document.body.appendChild(host);
	const view = createView(editor, host);
	cleanups.push(() => {
		view.destroy();
		editor.destroy();
		host.remove();
	});
	return { host, view };
};

describe('Wave 1 & Wave 2 regressions and invariants', () => {
	test('P5(a) & P5(b): BlockDef.placeholder works per block type and leaf blocks lazily create/remove childrenEl', () => {
		const customDef: BlockDef = {
			tag: 'div',
			placeholder: (b) => `Custom ${String(b.data.label ?? '')}`
		};
		const editor = createEditor({
			backend: createLocalBackend({
				initial: {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [] },
						{ id: 'h1', type: 'heading', data: { level: 2 }, runs: [] },
						{ id: 'q1', type: 'quote', runs: [] },
						{ id: 'c1', type: 'custom', data: { label: 'note' }, runs: [] }
					]
				}
			}),
			plugins: [richTextPlugin(), () => ({ blocks: { custom: customDef } })]
		});
		const { host } = mountEditor(editor);

		// P5(b): childless leaf blocks render zero [data-edytor-children] wrappers
		expect(host.querySelectorAll('[data-edytor-children]').length).toBe(0);

		// P5(a): per-block placeholder from BlockDef
		editor.setSelection(caret('h1', 0));
		expect(
			host.querySelector('#block-h1 [data-edytor-content]')?.getAttribute('data-placeholder')
		).toBe('Heading 2');
		editor.setSelection(caret('q1', 0));
		expect(
			host.querySelector('#block-q1 [data-edytor-content]')?.getAttribute('data-placeholder')
		).toBe('Empty quote');
		editor.setSelection(caret('c1', 0));
		expect(
			host.querySelector('#block-c1 [data-edytor-content]')?.getAttribute('data-placeholder')
		).toBe('Custom note');

		// P5(b): nesting a child under p1 creates [data-edytor-children]; removing it cleans it up
		let childId: BlockId = '';
		editor.transact((tx) => {
			[childId] = tx.insert('p1', 0, [{ type: 'paragraph', runs: [{ text: 'Nested' }] }]);
		});
		const p1Children = host.querySelector('#block-p1 > [data-edytor-children]');
		expect(p1Children).toBeTruthy();
		expect(p1Children?.querySelector(`#block-${childId}`)?.textContent).toBe('Nested');

		editor.transact((tx) => {
			tx.remove([childId]);
		});
		expect(host.querySelector('#block-p1 > [data-edytor-children]')).toBeNull();
	});

	test('P1: pointercancel & Escape abort table/column drag cleanly without sticking syncHandles or double-committing', async () => {
		const origRect = HTMLElement.prototype.getBoundingClientRect;
		HTMLElement.prototype.getBoundingClientRect = function () {
			if (this.matches?.('[data-edytor-type="tableCell"]')) {
				const idx = [...(this.parentElement?.children ?? [])].indexOf(this);
				return {
					left: idx * 200,
					right: (idx + 1) * 200,
					width: 200,
					top: 0,
					bottom: 40,
					height: 40
				} as DOMRect;
			}
			return { left: 0, right: 400, width: 400, top: 0, bottom: 100, height: 100 } as DOMRect;
		};
		cleanups.push(() => {
			HTMLElement.prototype.getBoundingClientRect = origRect;
		});

		const editor = createEditor({
			backend: createLocalBackend({
				initial: {
					children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'Top' }] }]
				}
			}),
			plugins: [richTextPlugin(), tablePlugin(), columnsPlugin()]
		});
		const { host } = mountEditor(editor);

		editor.setSelection(caret('p1', 3));
		const tableId = insertTable(editor, 2, 2)!;
		await Promise.resolve();
		const tableEl = host.querySelector(`#block-${tableId}`) as HTMLElement;
		const resizeHandle = tableEl.querySelector('[data-edytor-table-resize]') as HTMLElement;
		expect(resizeHandle).toBeTruthy();

		const origWidths = editor.doc.block(tableId)?.data.columns;
		resizeHandle.dispatchEvent(
			new PointerEvent('pointerdown', { clientX: 200, pointerId: 1, bubbles: true })
		);
		window.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, pointerId: 1 }));
		// Abort via pointercancel: should NOT commit widths and must re-enable syncHandles
		window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }));
		expect(editor.doc.block(tableId)?.data.columns).toEqual(origWidths);

		// Subsequent pointerup anywhere must NOT commit stale drag widths
		window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
		expect(editor.doc.block(tableId)?.data.columns).toEqual(origWidths);

		// syncHandles() rebuilt the handles cleanly after pointercancel (not stuck!)
		const freshHandle = tableEl.querySelector('[data-edytor-table-resize]') as HTMLElement;
		expect(freshHandle).toBeTruthy();
		expect(freshHandle).not.toBe(resizeHandle);

		// A fresh drag followed by pointerup + lostpointercapture commits exactly once
		let commits = 0;
		const off = editor.onChange(() => commits++);
		freshHandle.dispatchEvent(
			new PointerEvent('pointerdown', { clientX: 200, pointerId: 2, bubbles: true })
		);
		window.dispatchEvent(new PointerEvent('pointermove', { clientX: 260, pointerId: 2 }));
		window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }));
		freshHandle.dispatchEvent(new Event('lostpointercapture'));
		off();
		expect(commits).toBe(1);
		const committedWidths = editor.doc.block(tableId)?.data.columns as {
			id: string;
			width?: number;
		}[];
		expect(committedWidths[0]!.width).toBeGreaterThan(200);

		// Escape cancels a column drag and restores starting widths
		editor.setSelection(caret('p1', 0));
		const colsId = insertColumns(editor, 2)!;
		const colsEl = host.querySelector(`#block-${colsId}`) as HTMLElement;
		const colHandle = colsEl.querySelector('[data-edytor-column-resize]') as HTMLElement;
		expect(colHandle).toBeTruthy();
		Object.defineProperty(colsEl, 'getBoundingClientRect', {
			value: () => ({ left: 0, right: 400, width: 400, top: 0, bottom: 100, height: 100 })
		});
		const origColWidths = editor.doc.block(colsId)?.data.widths;
		colHandle.dispatchEvent(
			new PointerEvent('pointerdown', { clientX: 200, pointerId: 3, bubbles: true })
		);
		window.dispatchEvent(new PointerEvent('pointermove', { clientX: 300, pointerId: 3 }));
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		expect(editor.doc.block(colsId)?.data.widths).toEqual(origColWidths);
	});

	test('P2: IME skips patching compBlock during remote edit, shifts commit via anchor, and aborts cleanly on remote block removal', () => {
		const backendA = createCrdtBackend({
			initial: {
				children: [
					{ id: 'b1', type: 'paragraph', runs: [{ text: 'hello world' }] },
					{ id: 'b2', type: 'paragraph', runs: [{ text: 'second' }] }
				]
			}
		});
		const editor = createEditor({ backend: backendA, plugins: [richTextPlugin()] });
		const { host } = mountEditor(editor);

		// Start IME at offset 6 ('hello |world')
		editor.setSelection(caret('b1', 6));
		host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
		expect(host.getAttribute('data-edytor-composing')).toBe('true');

		const b1Content = host.querySelector('#block-b1 [data-edytor-content]') as HTMLElement;
		// Simulate browser mutating DOM during composition
		b1Content.firstChild!.textContent = 'hello にworld';

		// Simulate a remote peer inserting '>> ' at offset 0 of b1 AND editing b2
		editor.transact((tx) => {
			tx.splice('b1', 0, 0, '>> ');
			tx.splice('b2', 0, 0, 'REM ');
		}, 'remote');

		// b2 patched immediately, while b1's live composition DOM was untouched!
		expect(host.querySelector('#block-b2 [data-edytor-content]')?.textContent).toBe('REM second');
		expect(b1Content.textContent).toBe('hello にworld');

		// Commit IME: anchor shifted from 6 -> 9 ('>> hello |world')
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '日本' }));
		expect(host.hasAttribute('data-edytor-composing')).toBe(false);
		expect(editor.doc.textOf('b1')).toBe('>> hello 日本world');
		expect(b1Content.textContent).toBe('>> hello 日本world');

		// Remote removal of compBlock mid-composition terminates composition cleanly
		editor.setSelection(caret('b2', 0));
		host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
		expect(host.getAttribute('data-edytor-composing')).toBe('true');
		editor.transact((tx) => tx.remove(['b2']), 'remote');
		expect(host.hasAttribute('data-edytor-composing')).toBe(false);
		expect(() =>
			host.dispatchEvent(new CompositionEvent('compositionend', { data: 'x' }))
		).not.toThrow();
	});

	test('P4: Find skips doc scan while closed and Suggestions incremental cache stays exact across edits and removals', () => {
		const editor = createEditor({
			backend: createLocalBackend({
				initial: {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [{ text: 'alpha beta' }] },
						{ id: 'p2', type: 'paragraph', runs: [{ text: 'alpha gamma' }] }
					]
				}
			}),
			plugins: [richTextPlugin(), suggestionsPlugin()]
		});
		cleanups.push(() => editor.destroy());

		// Find: closed controller does not emit/rescan on edits
		const find = createFindController(editor);
		cleanups.push(() => find.destroy());
		find.open();
		find.setQuery('alpha');
		expect(find.state().matches.length).toBe(2);
		find.close();
		let emitsWhileClosed = 0;
		find.subscribe(() => emitsWhileClosed++);
		editor.transact((tx) => tx.splice('p1', 0, 0, 'alpha '));
		expect(emitsWhileClosed).toBe(0);
		find.open();
		expect(find.state().matches.length).toBe(3);

		// Suggestions: incremental trackedByBlock cache updates on edits, removals, and accepts
		const sug = createSuggestionsController(editor, { suggesting: true });
		cleanups.push(() => sug.destroy());
		editor.setSelection(caret('p1', 0));
		editor.transact((tx) => tx.splice('p1', 0, 0, 'NEW '));
		editor.transact((tx) => tx.splice('p2', 0, 5));
		expect(sug.list().map((s) => s.kind)).toEqual(['insert', 'delete']);

		// Removing p2 (outside suggesting mode) removes its tracked suggestion immediately from cache
		sug.suggesting = false;
		editor.transact((tx) => tx.remove(['p2']));
		expect(sug.list().length).toBe(1);
		expect(sug.list()[0]?.blockId).toBe('p1');

		// Accepting remaining suggestion clears cache
		expect(sug.accept(sug.list()[0]!.id)).toBe(true);
		expect(sug.list().length).toBe(0);
	});

	test('P3(a): CRDT bulk seed uses dense rebuildPlacements (linear counters, not quadratic)', () => {
		const prevChecks = indexChecks.on;
		indexChecks.on = false;
		try {
			const measure = (n: number) => {
				const doc = createDocument({
					value: {
						children: Array.from({ length: n }, (_, i) => ({
							id: `b${i}`,
							type: 'paragraph',
							content: [{ text: `Line ${i}` }]
						}))
					}
				});
				const dbg = doc.facade.runsView.debug;
				const stats = {
					children: doc.facade.childrenIds(null).length,
					recomputes: dbg.recomputes,
					itemsWalked: dbg.itemsWalked
				};
				doc.destroy();
				return stats;
			};

			const small = measure(200);
			const large = measure(2000);
			expect(small.children).toBe(200);
			expect(large.children).toBe(2000);
			// Linear scaling: 10x blocks should walk <= ~12x items (quadratic would be ~100x)
			expect(large.itemsWalked).toBeLessThanOrEqual(small.itemsWalked * 13);
		} finally {
			indexChecks.on = prevChecks;
		}
	});

	test('H1 & L2: IME restores original block DOM after remote split/type-change and skips onInvalidate mid-composition', () => {
		const editor = createEditor({
			backend: createCrdtBackend({
				initial: {
					children: [{ id: 'a', type: 'paragraph', runs: [{ text: 'hello world' }] }]
				}
			}),
			plugins: [richTextPlugin()]
		});
		const { host } = mountEditor(editor);

		// Repro 1 (remote split mid-composition)
		editor.setSelection(caret('a', 8));
		host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
		const aContent = host.querySelector('#block-a [data-edytor-content]') as HTMLElement;
		aContent.firstChild!.textContent = 'hello woX?rld';
		// onInvalidate must not clobber live IME DOM
		editor.invalidate(['a']);
		expect(aContent.textContent).toBe('hello woX?rld');

		let bId = '';
		editor.transact((tx) => {
			bId = tx.split('a', 2);
		}, 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: 'X' }));
		expect(editor.doc.textOf('a')).toBe('he');
		expect(editor.doc.textOf(bId)).toBe('llo woXrld');
		expect(host.querySelector('#block-a [data-edytor-content]')?.textContent).toBe('he');
		expect(host.querySelector(`#block-${bId} [data-edytor-content]`)?.textContent).toBe(
			'llo woXrld'
		);

		// Repro 2 (remote type change + cancelled composition)
		editor.setSelection(caret('a', 0));
		host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
		editor.transact((tx) => tx.patch('a', { type: 'heading', data: { level: 2 } }), 'remote');
		host.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
		expect(host.querySelector('#block-a')?.getAttribute('data-edytor-type')).toBe('heading');
		expect(host.querySelector('#block-a [data-edytor-content]')?.tagName).toBe('H2');
	});

	test('H2 & M1: CRDT subtree remove/insert stays synced in suggestions cache and earlier onChange subscriber reads fresh offsets', () => {
		const editor = createEditor({
			backend: createCrdtBackend({
				initial: {
					children: [
						{
							id: 't1',
							type: 'toggle',
							data: { open: true },
							runs: [{ text: 'T' }],
							children: [
								{
									id: 'c1',
									type: 'paragraph',
									runs: [{ text: 'hi', marks: { suggestionInsert: 's1' } }]
								}
							]
						}
					]
				}
			}),
			plugins: [richTextPlugin(), suggestionsPlugin()]
		});
		cleanups.push(() => editor.destroy());

		// Earlier onChange listener calls sug.list() before sug's own listener runs
		let seenOffset = -1;
		let sugRef: ReturnType<typeof createSuggestionsController> | null = null;
		editor.onChange(() => {
			if (sugRef) seenOffset = sugRef.list()[0]?.offset ?? -1;
		});
		const sug = createSuggestionsController(editor);
		sugRef = sug;
		cleanups.push(() => sug.destroy());

		editor.transact((tx) => tx.splice('c1', 0, 0, 'AB'));
		expect(seenOffset).toBe(2);

		// Subtree insert with nested suggestion mark is visible on CRDT
		editor.transact((tx) =>
			tx.insert(null, 1, [
				{
					id: 't2',
					type: 'toggle',
					data: { open: true },
					runs: [{ text: 'T2' }],
					children: [
						{
							id: 'c2',
							type: 'paragraph',
							runs: [{ text: 'new', marks: { suggestionInsert: 's2' } }]
						}
					]
				}
			])
		);
		expect(sug.list().map((s) => s.id)).toEqual(['s1', 's2']);

		// Removing ancestor toggle t1 drops c1's suggestion (no ghost)
		editor.transact((tx) => tx.remove(['t1']));
		expect(sug.list().map((s) => s.id)).toEqual(['s2']);
	});

	test('M2: Find recomputes stale matches before replace/step after close()', () => {
		const editor = createEditor({
			backend: createLocalBackend({
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'foo alpha' }] }] }
			}),
			plugins: [richTextPlugin()]
		});
		cleanups.push(() => editor.destroy());

		const find = createFindController(editor);
		cleanups.push(() => find.destroy());
		find.open();
		find.setQuery('alpha');
		find.close();

		editor.transact((tx) => tx.splice('p1', 0, 0, 'XXXX'));
		expect(find.replace('BETA')).toBe(true);
		expect(editor.doc.textOf('p1')).toBe('XXXXfoo BETA');
	});

	test('M4, M5 & L4: startDrag filters by pointerId, handles carry inline touchAction, and labels own placeholders', async () => {
		const origRect = HTMLElement.prototype.getBoundingClientRect;
		HTMLElement.prototype.getBoundingClientRect = function () {
			return { left: 0, right: 400, width: 400, top: 0, bottom: 100, height: 100 } as DOMRect;
		};
		cleanups.push(() => {
			HTMLElement.prototype.getBoundingClientRect = origRect;
		});

		const editor = createEditor({
			backend: createLocalBackend({
				initial: {
					children: [
						{ id: 'p1', type: 'paragraph', runs: [] },
						{ id: 'co1', type: 'callout', runs: [] }
					]
				}
			}),
			plugins: [richTextPlugin(), columnsPlugin()]
		});
		const { host } = mountEditor(editor);

		// M5: exact wording from labels.ts
		editor.setSelection(caret('p1', 0));
		expect(
			host.querySelector('#block-p1 [data-edytor-content]')?.getAttribute('data-placeholder')
		).toBe("Type '/' for commands");
		editor.setSelection(caret('co1', 0));
		expect(
			host.querySelector('#block-co1 [data-edytor-content]')?.getAttribute('data-placeholder')
		).toBe('Callout title');

		// M4 + L4: inline touchAction + pointerId filtering on columns drag
		const colsId = insertColumns(editor, 2)!;
		await Promise.resolve();
		const sep = host.querySelector(`#block-${colsId} [data-edytor-column-resize]`) as HTMLElement;
		expect(sep.style.touchAction).toBe('none');
		const colWidths = () =>
			editor.doc.children(colsId).map((id) => editor.doc.block(id)?.data.width);
		const origWidths = colWidths();
		sep.dispatchEvent(
			new PointerEvent('pointerdown', { clientX: 200, pointerId: 10, bubbles: true })
		);
		// Stray second finger must not move or commit
		window.dispatchEvent(new PointerEvent('pointermove', { clientX: 350, pointerId: 99 }));
		window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 99 }));
		expect(colWidths()).toEqual(origWidths);
		// Original finger moves and commits
		window.dispatchEvent(new PointerEvent('pointermove', { clientX: 280, pointerId: 10 }));
		window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 10 }));
		expect(colWidths()).not.toEqual(origWidths);
	});

	test('L6: mid-session P3(a) bulk cutover preserves CRDT invariants with indexChecks on', () => {
		const prevChecks = indexChecks.on;
		indexChecks.on = true;
		try {
			const editor = createEditor({
				backend: createCrdtBackend({
					initial: {
						children: Array.from({ length: 50 }, (_, i) => ({
							id: `p${i}`,
							type: 'paragraph',
							runs: [{ text: `Init ${i}` }]
						}))
					}
				}),
				plugins: [richTextPlugin()]
			});
			const { host } = mountEditor(editor);

			// Insert 100 blocks mid-session (> 64 and >= placementsMap.size -> triggers rebuildPlacements)
			const specs = Array.from({ length: 100 }, (_, i) => ({
				id: `n${i}`,
				type: 'paragraph',
				runs: [{ text: `New ${i}` }]
			}));
			editor.transact((tx) => tx.insert(null, 25, specs));
			expect(editor.doc.order().length).toBe(150);
			expect(host.querySelectorAll('[data-edytor-block]').length).toBe(150);

			// Undo & redo across cutover
			editor.undo();
			expect(editor.doc.order().length).toBe(50);
			expect(host.querySelectorAll('[data-edytor-block]').length).toBe(50);
			editor.redo();
			expect(editor.doc.order().length).toBe(150);

			// Remove 120 blocks and undo
			const toDel = editor.doc.order().slice(10, 130);
			editor.transact((tx) => tx.remove(toDel));
			expect(editor.doc.order().length).toBe(30);
			expect(host.querySelectorAll('[data-edytor-block]').length).toBe(30);
			editor.undo();
			expect(editor.doc.order().length).toBe(150);
			expect(host.querySelectorAll('[data-edytor-block]').length).toBe(150);
		} finally {
			indexChecks.on = prevChecks;
		}
	});
});
