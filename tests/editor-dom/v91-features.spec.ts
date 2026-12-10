import { expect, test, type Page } from './editorTest';
import { modKey, trackPageIssues, waitForEditorReady } from './helpers';

type Json = Record<string, unknown>;
const block = (type: string, id: string, text: string, extra?: Json): Json => ({
	id,
	type,
	...(text ? { content: [{ text }] } : {}),
	...extra
});
const p = (id: string, text: string) => block('paragraph', id, text);

const openDoc = async (page: Page, children: Json[], qs = 'scenario=dst') => {
	await page.goto(`/test/dom?${qs}&dst=${encodeURIComponent(JSON.stringify({ children }))}`);
	await waitForEditorReady(page, { requireRuntime: true });
};

const shape = (page: Page) =>
	page.evaluate(() => {
		const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
		return ed.doc
			.toJSON()
			.children.map(
				(b: any) =>
					`${b.type}:${(b.runs ?? []).map((r: any) => ('atom' in r ? '@' : (r.text ?? ''))).join('')}`
			);
	});

test.describe('v9.1: Decorations, Shadow DOM, edgeParagraph & BiDi', () => {
	test('typing into an undecorated block completes a Find match and keeps caret at end', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [p('a', 'hell'), p('b', 'other')], 'scenario=dst&find=true');

		const aContent = page.locator('[data-edytor-block="a"] [data-edytor-content]').first();
		const box = (await aContent.boundingBox())!;
		await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);

		await page.keyboard.press(`${modKey}+f`);
		await page.keyboard.type('hello');
		await expect(page.locator('[data-edytor-find-count]')).toHaveText('No results');

		// Click end of undecorated block 'a' ("hell"), type 'o' (native insert fast-path),
		// then type '!' to prove caret survived the decoration split.
		await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
		await page.keyboard.type('o!');

		await expect(page.locator('[data-edytor-find-count]')).toHaveText('1/1');
		await expect(page.locator('[data-edytor-find-match]')).toHaveCount(1);
		await expect.poll(() => shape(page)).toEqual(['paragraph:hello!', 'paragraph:other']);
		issues.assertClean();
	});

	test('IME inside Find highlight and next to ::after ghost text commits cleanly', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [p('a', 'hello')], 'scenario=dst&find=true');

		const res = await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			const host = document.createElement('div');
			document.body.appendChild(host);
			const ed = api.createEditor({
				plugins: [
					api.richTextPlugin(),
					api.findPlugin(),
					() => ({
						decorate: (b: any) =>
							b.id === 'p1' ? { inline: [{ from: 5, to: 5, after: ' ghost' }] } : null
					})
				],
				initial: { children: [{ id: 'p1', type: 'paragraph', runs: [{ text: 'hello' }] }] }
			});
			const view = api.createView(ed, host);
			try {
				const ctrl = api.findControllerOf(ed);
				ctrl.open();
				ctrl.setQuery('hello');
				ed.setSelection(api.caret('p1', 5));
				host.focus();
				const cEl = view.renderer.contentOf('p1')!;
				const hasMatch = !!cEl.querySelector('[data-edytor-find-match]');
				const hasGhost = !!cEl.querySelector('[data-edytor-after=" ghost"]');
				host.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
				host.dispatchEvent(new CompositionEvent('compositionend', { data: '世界' }));
				const finalText = ed.doc.textOf('p1');
				const domText = api.readDomText(cEl);
				return { hasMatch, hasGhost, finalText, domText };
			} finally {
				view.destroy();
				ed.destroy();
				host.remove();
			}
		});
		expect(res).toEqual({
			hasMatch: true,
			hasGhost: true,
			finalText: 'hello世界',
			domText: 'hello世界'
		});
		issues.assertClean();
	});

	test('ArrowUp on leading divider (void) inserts a paragraph above and Undo removes it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [block('divider', 'D', ''), p('P', 'below')]);
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['D'] });
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await page.keyboard.type('top');
		await expect.poll(() => shape(page)).toEqual(['paragraph:top', 'divider:', 'paragraph:below']);
		await page.keyboard.press(`${modKey}+z`);
		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(() => shape(page)).toEqual(['divider:', 'paragraph:below']);
		issues.assertClean();
	});

	test('ArrowUp on leading table, code, and callout inserts a paragraph above', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		// 1. Leading table
		await openDoc(
			page,
			[
				{
					id: 'T',
					type: 'table',
					data: { columns: [{ id: 'c1' }, { id: 'c2' }] },
					children: [
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								block('tableCell', 'A', 'cellA', { data: { column: 'c1' } }),
								block('tableCell', 'B', 'cellB', { data: { column: 'c2' } })
							]
						}
					]
				}
			],
			'scenario=table'
		);
		const aEl = page.locator('[data-edytor-block="A"] [data-edytor-content]').first();
		const aBox = (await aEl.boundingBox())!;
		await page.mouse.click(aBox.x + 2, aBox.y + aBox.height / 2);
		await page.keyboard.press('ArrowUp');
		await page.keyboard.type('above-table');
		await expect.poll(() => shape(page)).toEqual(['paragraph:above-table', 'table:']);

		// 2. Leading code block
		await openDoc(page, [block('code', 'C', 'const x = 1;', { data: { language: 'javascript' } })]);
		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection(api.caret('C', 0));
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await page.keyboard.type('above-code');
		await expect.poll(() => shape(page)).toEqual(['paragraph:above-code', 'code:const x = 1;']);

		// 3. Leading callout block
		await openDoc(page, [block('callout', 'K', 'note')]);
		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection(api.caret('K', 0));
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await page.keyboard.type('above-callout');
		await expect.poll(() => shape(page)).toEqual(['paragraph:above-callout', 'callout:note']);
		issues.assertClean();
	});

	test('nested Shadow DOM (ShadowRoot in ShadowRoot + <slot>): click, type, selection, scroll, Escape', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [p('x', 'unused')]);

		// Mount an editor inside outer ShadowRoot -> <slot> -> inner ShadowRoot -> scroller -> host
		const coords = await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			const outerHost = document.createElement('div');
			outerHost.id = 'v91-shadow-outer';
			outerHost.style.cssText = 'position:fixed;top:20px;left:20px;z-index:9999;background:#fff;';
			document.body.appendChild(outerHost);
			const outerShadow = outerHost.attachShadow({ mode: 'open' });

			const slotHost = document.createElement('div');
			const slotShadow = slotHost.attachShadow({ mode: 'open' });
			const scroller = document.createElement('div');
			scroller.id = 'v91-scroller';
			scroller.style.cssText = 'height:120px;width:360px;overflow-y:auto;border:1px solid #ccc;';
			const slot = document.createElement('slot');
			scroller.appendChild(slot);
			slotShadow.appendChild(scroller);

			const innerHost = document.createElement('div');
			const innerShadow = innerHost.attachShadow({ mode: 'open' });
			const editorHost = document.createElement('div');
			editorHost.style.cssText = 'padding:8px;outline:none;';
			innerShadow.appendChild(editorHost);
			slotHost.appendChild(innerHost);
			outerShadow.appendChild(slotHost);

			const children = Array.from({ length: 12 }, (_, i) => ({
				id: `s${i}`,
				type: 'paragraph',
				runs: [{ text: `line ${i} shadow text` }]
			}));
			const ed = api.createEditor({
				plugins: [api.richTextPlugin()],
				initial: { children }
			});
			const view = api.createView(ed, editorHost);
			(window as unknown as Record<string, unknown>).__SHADOW_TEST__ = {
				ed,
				view,
				editorHost,
				scroller,
				outerHost,
				innerShadow
			};
			const firstEl = view.renderer.contentOf('s0')!;
			const r = firstEl.getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		});

		try {
			await page.mouse.click(coords.x, coords.y);
			await page.keyboard.type('!');

			const afterType = await page.evaluate(() => {
				const st = (window as unknown as Record<string, any>).__SHADOW_TEST__;
				const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
				const txt = st.ed.doc.textOf('s0');
				const sel = api.readDomSelection(st.editorHost);
				// Move caret to last block far below viewport of scroller and scrollCaretIntoView
				st.ed.setSelection(api.caret('s11', 5));
				api.scrollCaretIntoView(st.editorHost);
				const scrolled = st.scroller.scrollTop;
				return { txt, hasSel: !!sel, scrolled };
			});
			expect(afterType.txt).toContain('!');
			expect(afterType.txt.length).toBe('line 0 shadow text'.length + 1);
			expect(afterType.hasSel).toBe(true);
			expect(afterType.scrolled).toBeGreaterThan(0);

			// Backward selection + block selection clearing inside nested Shadow DOM (WebKit getComposedRanges regression)
			const shadowSel = await page.evaluate(() => {
				const st = (window as unknown as Record<string, any>).__SHADOW_TEST__;
				const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
				st.ed.setSelection({
					kind: 'range',
					anchor: { block: 's0', offset: 8 },
					focus: { block: 's0', offset: 2 }
				});
				const readBack = api.readDomSelection(st.editorHost);
				const backwardOk =
					readBack?.kind === 'range' &&
					readBack.anchor.block === 's0' &&
					readBack.focus.block === 's0' &&
					readBack.anchor.offset === 8 &&
					readBack.focus.offset === 2;
				st.ed.setSelection({ kind: 'blocks', ids: ['s0'] });
				const afterBlk = api.readDomSelection(st.editorHost);
				return { backwardOk, blockCleared: afterBlk === null };
			});
			expect(shadowSel).toEqual({ backwardOk: true, blockCleared: true });

			// Escape clears block selection first, then blurs host inside nested shadow root
			await page.keyboard.press('Escape');
			await page.keyboard.press('Escape');
			const activeAfterEsc = await page.evaluate(() => {
				const st = (window as unknown as Record<string, any>).__SHADOW_TEST__;
				return st.innerShadow.activeElement === st.editorHost;
			});
			expect(activeAfterEsc).toBe(false);
		} finally {
			await page.evaluate(() => {
				const st = (window as unknown as Record<string, any>).__SHADOW_TEST__;
				st?.view?.destroy();
				st?.ed?.destroy();
				st?.outerHost?.remove();
			});
		}
		issues.assertClean();
	});

	test('BiDi mixed-direction "prose مرآة": ArrowRight traverses visually and crosses into next block', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [p('m', 'prose مرآة'), p('n', 'next')]);

		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection(api.caret('m', 0));
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});

		// Step ArrowRight across the 10-char mixed line ("prose مرآة") + 2 extra steps;
		// caret must advance through the line and cross into block 'n' without getting stuck!
		const visited: [string, number][] = [];
		for (let i = 0; i < 14; i++) {
			await page.keyboard.press('ArrowRight');
			const cur = await page.evaluate(() => {
				const s = (window as unknown as { __EDYTOR__: any }).__EDYTOR__.selection;
				return s?.kind === 'range' ? ([s.focus.block, s.focus.offset] as [string, number]) : null;
			});
			if (cur) visited.push(cur);
			if (cur?.[0] === 'n') break;
		}
		expect(visited.some(([b]) => b === 'n')).toBe(true);
		issues.assertClean();
	});

	test('ArrowUp on expanded range, multi-block selection, or leading heading/list collapses without inserting a paragraph', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [block('heading', 'H', 'Title', { data: { level: 1 } }), p('P', 'body')]);
		// 1. Collapsed caret at start of leading heading: ArrowUp must NOT insert a paragraph
		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection(api.caret('H', 0));
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => shape(page)).toEqual(['heading:Title', 'paragraph:body']);

		// 2. Expanded range over leading heading: ArrowUp must collapse, NOT insert
		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection({
				kind: 'range',
				anchor: { block: 'H', offset: 0 },
				focus: { block: 'P', offset: 4 }
			});
		});
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => shape(page)).toEqual(['heading:Title', 'paragraph:body']);

		// 3. Multi-block selection starting with a leading void divider: ArrowUp must NOT insert
		await openDoc(page, [block('divider', 'D', ''), p('P', 'below')]);
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['D', 'P'] });
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => shape(page)).toEqual(['divider:', 'paragraph:below']);
		issues.assertClean();
	});

	test('Alt+Backspace and Shift+Delete delete a selected block (P1 modifier regression)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [block('divider', 'D1', ''), block('divider', 'D2', ''), p('P', 'keep')]);
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['D1'] });
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('Alt+Backspace');
		await expect.poll(() => shape(page)).toEqual(['divider:', 'paragraph:keep']);

		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['D2'] });
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('Shift+Delete');
		await expect.poll(() => shape(page)).toEqual(['paragraph:keep']);
		issues.assertClean();
	});

	test('ArrowUp on expanded range inside leading columns does not insert a paragraph (P2-1)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [
			{
				id: 'L',
				type: 'columns',
				data: { count: 2 },
				children: [
					{ id: 'c1', type: 'column', children: [p('p1', 'alpha beta')] },
					{ id: 'c2', type: 'column', children: [p('p2', 'gamma')] }
				]
			}
		]);
		await page.evaluate(() => {
			const api = (window as unknown as { __V9_DST__: any }).__V9_DST__;
			api.editor.setSelection({
				kind: 'range',
				anchor: { block: 'p1', offset: 0 },
				focus: { block: 'p1', offset: 5 }
			});
			(document.querySelector('[data-edytor]') as HTMLElement)?.focus();
		});
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => shape(page)).toEqual(['columns:']);
		issues.assertClean();
	});

	test('find.next() into a closed toggle lights all matches inside it (P2-3)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(
			page,
			[
				p('a', 'needle top'),
				block('toggle', 'T', 'summary', {
					data: { open: false },
					children: [p('t1', 'needle one'), p('t2', 'needle two')]
				})
			],
			'scenario=dst&find=true'
		);
		await page.locator('[data-edytor-block="a"] [data-edytor-content]').first().click();
		await page.keyboard.press(`${modKey}+f`);
		await page.keyboard.type('needle');
		await expect(page.locator('[data-edytor-find-count]')).toHaveText('1/3');
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-find-count]')).toHaveText('2/3');
		await expect(page.locator('[data-edytor-find-match]')).toHaveCount(3);
		issues.assertClean();
	});

	test('selectionchange onto another void block replaces prior block selection (P2-2)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [block('divider', 'D1', ''), block('divider', 'D2', ''), p('P', 'tail')]);
		const ids = await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			const host = document.querySelector('[data-edytor]') as HTMLElement;
			ed.setSelection({ kind: 'blocks', ids: ['D1'] });
			host.focus();
			const d2 = host.querySelector('[data-edytor-block="D2"]')!;
			const sel = document.getSelection()!;
			sel.removeAllRanges();
			const r = document.createRange();
			r.selectNode(d2);
			sel.addRange(r);
			document.dispatchEvent(new Event('selectionchange'));
			return ed.selection?.kind === 'blocks' ? ed.selection.ids : null;
		});
		expect(ids).toEqual(['D2']);
		issues.assertClean();
	});
});
