import { expect, test, type Page } from './editorTest';
import { gotoEditorRoute, setSelectionByTextIndex, trackPageIssues } from './helpers';

/**
 * arch-v2 — checkpoint R5 rows (browser lane): chrome lives in an overlay
 * outside the contenteditable host, positioned once per frame over the
 * visible set and invalidated by commits, resizes, any scroll container,
 * readonly and peers (plan R11, §2.4 "Overlay geometry", §8.6 F-T8, §11.1 K9).
 */

/** Rows red on the reference (`arch-v2/ref-r5`); green since R5c. */
const REF_RED = false;

const TOLERANCE_PX = 4;

/** The mounted floating handle's vertical offset from its block's first text row, and its horizontal side. */
const readHandleRow = (page: Page) =>
	page.evaluate(() => {
		const handle = document.querySelector<HTMLElement>('[data-testid="block-handle"]');
		if (!handle) return null;
		const id = handle.dataset.blockId;
		const block = document.querySelector<HTMLElement>(`[data-edytor-block="${id}"]`);
		const text = block?.querySelector('[data-edytor-content]');
		const row = text?.getClientRects()[0] ?? text?.getBoundingClientRect();
		const rect = handle.getBoundingClientRect();
		const blockRect = block?.getBoundingClientRect();
		return {
			id,
			dy: row ? rect.top + rect.height / 2 - (row.top + row.height / 2) : Infinity,
			leftOfBlock: blockRect ? rect.right <= blockRect.left + 2 : false
		};
	});

const hoverBlock = async (page: Page, index: number) => {
	const block = page.locator('[data-edytor-block]').nth(index);
	const id = await block.getAttribute('data-edytor-block');
	await block.hover();
	await expect(page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`)).toBeVisible();
	return id!;
};

const expectHandleAligned = async (page: Page, id: string) => {
	await expect
		.poll(async () => {
			const row = await readHandleRow(page);
			return Boolean(
				row && row.id === id && Math.abs(row.dy) <= TOLERANCE_PX && row.leftOfBlock
			);
		})
		.toBe(true);
};

test.describe('R5 overlay', () => {
	test('F-T8 an idle remote caret stays on its anchor while the page scrolls', async ({ page }) => {
		test.fail(REF_RED, 'F-T8: red on the reference (C12, fixed viewport geometry)');
		const issues = trackPageIssues(page);
		const room = `overlay-ft8-${Date.now()}`;
		await gotoEditorRoute(page, `/test/dom?scenario=selection&collab=${room}&wspersist=off`, {
			requireRuntime: true
		});
		await setSelectionByTextIndex(page, 0, 5);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const awareness = (window as Window & { __EDYTOR_AWARENESS__?: any })
						.__EDYTOR_AWARENESS__;
					return Boolean(awareness?.getLocalState()?.selection?.a);
				})
			)
			.toBe(true);
		await page.evaluate(() => {
			const awareness = (window as Window & { __EDYTOR_AWARENESS__?: any }).__EDYTOR_AWARENESS__;
			const selection = awareness.getLocalState()?.selection;
			awareness.states.set(9001, {
				user: { name: 'Ada', color: '#dc2626' },
				selection
			});
			awareness.emit('change', [{ added: [9001], updated: [], removed: [] }, 'test']);
			awareness.emit('update', [{ added: [9001], updated: [], removed: [] }, 'test']);
			document.body.style.paddingBottom = '3000px';
		});
		const cursor = page.locator('[data-edytor-remote-caret="9001"]');
		await expect(cursor).toBeVisible();

		/** The remote caret's offset from where the anchor (text 0, offset 5) is drawn now. */
		const offsetFromAnchor = () =>
			page.evaluate(() => {
				const caret = document
					.querySelector('[data-edytor-remote-caret="9001"]')!
					.getBoundingClientRect();
				const text = document.querySelectorAll('[data-edytor-content]')[0]!;
				const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
				let left = 5;
				let node = walker.nextNode();
				while (node && (node.textContent?.length ?? 0) < left) {
					left -= node.textContent?.length ?? 0;
					node = walker.nextNode();
				}
				const range = document.createRange();
				range.setStart(node!, left);
				range.collapse(true);
				const anchor = range.getBoundingClientRect();
				return { dx: caret.left - anchor.left, dy: caret.top - anchor.top };
			});

		const before = await offsetFromAnchor();
		await page.evaluate(() => window.scrollBy(0, 150));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
		await expect
			.poll(async () => {
				const after = await offsetFromAnchor();
				return Math.abs(after.dx - before.dx) + Math.abs(after.dy - before.dy);
			})
			.toBeLessThanOrEqual(1);
		issues.assertClean();
	});

	test('block handles render outside the contenteditable host', async ({ page }) => {
		test.fail(REF_RED, 'R11: handle hosts are inserted inside the host on the reference');
		const issues = trackPageIssues(page);
		await gotoEditorRoute(page, '/test/dom?scenario=basic&handles=true', { requireRuntime: true });
		for (let i = 0; i < 3; i++) {
			const id = await hoverBlock(page, i);
			await expect(page.getByTestId('block-handle')).toHaveCount(1);
			await expect(page.locator('[data-edytor] [data-testid="block-handle"]')).toHaveCount(0);
			await expect(page.locator('[data-edytor] [data-edytor-plugin-chrome]')).toHaveCount(0);
			await expectHandleAligned(page, id);
		}
		issues.assertClean();
	});

	test('K9 handles stay on their rows in a scrolled container around the editor', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await gotoEditorRoute(page, '/test/dom?scenario=basic&handles=true', { requireRuntime: true });
		await page.evaluate(() => {
			const shell = document.querySelector<HTMLElement>('[data-testid="editor-shell"]')!;
			shell.style.height = '70px';
			shell.style.overflow = 'auto';
			shell.style.paddingLeft = '40px';
			document.querySelector<HTMLElement>('[data-edytor]')!.style.paddingBottom = '600px';
		});
		const id = await hoverBlock(page, 1);
		await expectHandleAligned(page, id);
		await page.evaluate(() => {
			document.querySelector<HTMLElement>('[data-testid="editor-shell"]')!.scrollTop = 30;
		});
		await expectHandleAligned(page, id);
		issues.assertClean();
	});

	test('K9 handles stay on their rows when the host itself scrolls', async ({ page }) => {
		test.fail(REF_RED, 'K9: a handle host inside a scrolling host keeps its unscrolled position');
		const issues = trackPageIssues(page);
		await gotoEditorRoute(page, '/test/dom?scenario=basic&handles=true', { requireRuntime: true });
		await page.evaluate(() => {
			const shell = document.querySelector<HTMLElement>('[data-testid="editor-shell"]')!;
			shell.style.paddingLeft = '40px';
			const host = document.querySelector<HTMLElement>('[data-edytor]')!;
			host.style.height = '60px';
			host.style.overflow = 'auto';
			host.style.paddingBottom = '600px';
		});
		const id = await hoverBlock(page, 1);
		await expectHandleAligned(page, id);
		await page.evaluate(() => {
			document.querySelector<HTMLElement>('[data-edytor]')!.scrollTop = 20;
		});
		await expectHandleAligned(page, id);
		issues.assertClean();
	});

	test('handles realign after a commit moves the blocks below it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await gotoEditorRoute(page, '/test/dom?scenario=basic&handles=true', { requireRuntime: true });
		const id = await hoverBlock(page, 2);
		await expectHandleAligned(page, id);
		await setSelectionByTextIndex(page, 0, 0);
		await page.keyboard.press('Enter');
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-block]')).toHaveCount(5);
		await expectHandleAligned(page, id);
		issues.assertClean();
	});
});
