import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';
import {
	FULL,
	box,
	frames,
	gapOf,
	openDoc,
	reachGrip,
	resize,
	selectionValue,
	textBox,
	texts,
	walk,
	widths,
	type Point
} from './columnsPaths';

/**
 * Post-drag chrome interactions (resize band & block menu dismissal) and
 * text selection up to the gap's left half.
 */

const selectedText = (page: Page) =>
	page.evaluate(() => (getSelection()?.toString() ?? '').replace(/\s+/g, ' ').trim());

/** Z's grip pressed, dragged in 6px steps onto P's top edge, and released: Z moves above P. */
const dropZAboveP = async (page: Page) => {
	const from = await reachGrip(page, 'Z', 4);
	await page.mouse.down();
	const p = await box(page, 'P');
	await walk(page, from, { x: p.x + 30, y: p.y + 3 }, 6);
	await page.mouse.up();
	await frames(page);
};

test.describe('text selection into the gap’s left half stays in column 1', () => {
	test('from A2 into the gap’s left half: selection stays in A2', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const start: Point = await page.evaluate(() => {
			const el = document.querySelector('[data-edytor-block="A2"] [data-edytor-content]')!;
			const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
			const r = document.createRange();
			r.setStart(node, 2);
			r.setEnd(node, 2);
			const rect = r.getBoundingClientRect();
			return { x: rect.left, y: rect.top + rect.height / 2 };
		});
		const row = start.y;
		await walk(page, { x: start.x - 9, y: row - 6 }, start, 3);
		await page.mouse.down();
		const gap = await gapOf(page);
		await walk(page, start, { x: gap.left + (gap.right - gap.left) * 0.35, y: row }, 4);
		const live = await selectedText(page);
		await page.mouse.up();
		await frames(page);
		expect(live).toBe('ft two');
		expect(await selectionValue(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A2' },
			focus: { b: 'A2' }
		});
		issues.assertClean();
	});
});

test.describe('the first press after a handle drag-and-drop, on the chrome', () => {
	test('a drop, then one press on the resize band and a drag of 60px left: the columns resize', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		await page.locator('[data-edytor]').focus();
		await dropZAboveP(page);
		await expect
			.poll(() => texts(page))
			.toEqual([
				'after',
				'before',
				'left one',
				'left two',
				'left three',
				'right one',
				'right two',
				'right three'
			]);
		const [left, right] = await widths(page);
		await resize(page, -60);
		await expect
			.poll(async () => {
				const [w1, w2] = await widths(page);
				return Math.abs(w1! - (left! - 60)) <= 2 && Math.abs(w2! - (right! + 60)) <= 2;
			})
			.toBe(true);
		await page.keyboard.press('ControlOrMeta+z');
		await expect
			.poll(async () => {
				const [w1, w2] = await widths(page);
				return Math.abs(w1! - left!) <= 2 && Math.abs(w2! - right!) <= 2;
			})
			.toBe(true);
		issues.assertClean();
	});

	test('the block menu open, a press outside at the end of a paragraph closes it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1280, height: 1000 });
		await page.goto(`/?doc=round7-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		await waitForEditorReady(page);
		await page
			.locator('[data-edytor-block="page-quote"]')
			.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await frames(page);
		await reachGrip(page, 'page-quote', 4);
		await page.mouse.down();
		await page.mouse.up();
		const menu = page.locator('[data-edytor-block-menu]');
		await expect(menu).toHaveCount(1);

		// First press outside the menu closes it cleanly.
		// The intro can be above the viewport after centering the quote.
		await page.locator('[data-edytor-block="page-section-intro"]').scrollIntoViewIfNeeded();
		await frames(page);
		await expect(menu).toHaveCount(1);
		const t = await textBox(page, 'page-section-intro');
		const end: Point = { x: t.x + t.width - 1, y: t.y + t.height / 2 };
		await walk(page, { x: end.x - 19, y: end.y - 6 }, end, 3);
		await page.mouse.down();
		await page.mouse.up();
		await expect(menu).toHaveCount(0);
		issues.assertClean();
	});
});
