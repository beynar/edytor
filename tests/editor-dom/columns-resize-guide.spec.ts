import { expect, test, type Page } from './editorTest';
import { trackPageIssues } from './helpers';
import {
	FULL,
	TEXTS,
	frames,
	gapOf,
	grip,
	guide,
	hitAt,
	openDoc,
	plus,
	reachGrip,
	textBox,
	texts,
	valueKind,
	walk,
	widths,
	type V9Editor
} from './columnsPaths';

/**
 * Column resize guide, undo separation, and mid-drag readonly cancellation (`columns.ts`).
 */

test.describe('the resize guide is where a press resizes', () => {
	for (const step of [4, 8])
		test(`straight down the band, ${step}px steps: the guide at every height, block rows included`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await openDoc(page, FULL);
			const g = await gapOf(page);
			const p = await textBox(page, 'P');
			const z = await textBox(page, 'Z');
			const start = { x: p.x + 30, y: p.y + p.height / 2 };
			await page.mouse.move(start.x, start.y);
			await walk(page, start, { x: g.band, y: start.y });
			const misses: string[] = [];
			let inside = false;
			await walk(
				page,
				{ x: g.band, y: start.y },
				{ x: g.band, y: z.y + z.height / 2 },
				step,
				async ({ x, y }) => {
					const was = inside;
					inside = y > g.c.y + 2 && y < g.c.y + g.c.height - 2;
					if (!inside) return;
					const hit = await hitAt(page, x, y);
					const shows = !was || (await guide(page));
					if (hit !== 'resize' || !shows) misses.push(`${Math.round(y - g.c.y)}:${hit}:${shows}`);
				}
			);
			expect(misses).toEqual([]);
			issues.assertClean();
		});

	for (const id of ['B', 'B2', 'B3'])
		test(`at ${id}’s row, from column 1’s text to the band: the guide, and a press there resizes`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await openDoc(page, FULL);
			const g = await gapOf(page);
			const t = await textBox(page, id);
			const row = t.y + t.height / 2;
			const a = await textBox(page, id.replace('B', 'A'));
			const at = await walk(page, { x: a.x + 30, y: row }, { x: g.band, y: row }, 4);
			expect(await hitAt(page, at.x, at.y)).toBe('resize');
			expect(await guide(page)).toBe(true);
			const cursor = await page.evaluate(
				([x, y]) => getComputedStyle(document.elementFromPoint(x, y)!).cursor,
				[at.x, at.y]
			);
			expect(cursor).toBe('col-resize');
			const before = await widths(page);
			await page.mouse.down();
			await walk(page, at, { x: at.x + 60, y: row + 1 }, 4);
			await expect
				.poll(async () => Math.abs((await widths(page))[0]! - (before[0]! + 60)))
				.toBeLessThanOrEqual(2);
			await page.mouse.up();
			await expect
				.poll(async () => Math.abs((await widths(page))[0]! - (before[0]! + 60)))
				.toBeLessThanOrEqual(2);
			issues.assertClean();
		});

	test('from B2’s text left to its +: the + opens the insert menu', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const t = await textBox(page, 'B2');
		const row = t.y + t.height / 2;
		await page.mouse.move(t.x + 30, row);
		await expect(grip(page, 'B2')).toBeVisible();
		const add = (await plus(page, 'B2').boundingBox())!;
		const at = await walk(
			page,
			{ x: t.x + 30, y: row },
			{ x: add.x + add.width / 2, y: add.y + add.height / 2 },
			3
		);
		expect(await hitAt(page, at.x, at.y)).toBe('handle:B2');
		await page.mouse.down();
		await page.mouse.up();
		await expect(page.locator('[data-testid="slash-menu-item"]').first()).toBeVisible();
		issues.assertClean();
	});
});

test.describe('typing with no caret does nothing', () => {
	test('fresh page: a resize, then typing writes nothing; a click then places the caret and types', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const g = await gapOf(page);
		const a2 = await textBox(page, 'A2');
		const row = a2.y + a2.height / 2;
		const at = await walk(page, { x: a2.x + 30, y: row }, { x: g.band, y: row });
		await page.mouse.down();
		await walk(page, at, { x: at.x + 40, y: row });
		await page.mouse.up();
		await expect.poll(() => valueKind(page)).toBe('none');
		await page.keyboard.type('k');
		await frames(page);
		expect(await texts(page)).toEqual(TEXTS);

		const b = await textBox(page, 'B');
		await page.mouse.click(b.x + b.width - 1, b.y + b.height / 2);
		await page.keyboard.type('k');
		await expect
			.poll(() => texts(page))
			.toEqual(TEXTS.map((t) => (t === 'right one' ? 'right onek' : t)));
		issues.assertClean();
	});

	test('fresh page: B dragged below Z, Mod+Z, then typing writes nothing', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const at = await reachGrip(page, 'B', 5);
		await page.mouse.down();
		const z = await textBox(page, 'Z');
		await walk(page, at, { x: z.x + 8, y: z.y + z.height * 0.85 }, 6);
		await expect(page.locator('[data-edytor-drop-indicator]')).toHaveAttribute(
			'data-position',
			'after'
		);
		await page.mouse.up();
		await expect.poll(() => texts(page)).not.toEqual(TEXTS);
		await page.locator('[data-edytor]').focus();
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		issues.assertClean();
	});
});

test.describe('typing after a resize is its own undo step', () => {
	test('caret at B’s end, a resize, "k": Mod+Z takes back the k, the next Mod+Z the widths', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const b = await textBox(page, 'B');
		await page.mouse.click(b.x + b.width - 1, b.y + b.height / 2);
		await page.keyboard.press('End');
		const before = await widths(page);
		const g = await gapOf(page);
		const a2 = await textBox(page, 'A2');
		const row = a2.y + a2.height / 2;
		const at = await walk(page, { x: a2.x + 30, y: row }, { x: g.band, y: row });
		await page.mouse.down();
		await walk(page, at, { x: at.x + 40, y: row });
		await page.mouse.up();
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - (before[0]! + 40)))
			.toBeLessThanOrEqual(2);
		await page.keyboard.type('k');
		await expect.poll(() => texts(page)).toContain('right onek');
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		expect(Math.abs((await widths(page))[0]! - (before[0]! + 40))).toBeLessThanOrEqual(2);
		await page.keyboard.press('ControlOrMeta+z');
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - before[0]!))
			.toBeLessThanOrEqual(2);
		expect(await texts(page)).toEqual(TEXTS);
		issues.assertClean();
	});
});

test.describe('a resize stops when the view turns readonly', () => {
	test('mid-drag readonly: the widths go back at once and stay; nothing is written', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const before = await widths(page);
		const g = await gapOf(page);
		const a2 = await textBox(page, 'A2');
		const row = a2.y + a2.height / 2;
		const at = await walk(page, { x: a2.x + 30, y: row }, { x: g.band, y: row });
		await page.mouse.down();
		await walk(page, at, { x: at.x + 40, y: row });
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - (before[0]! + 40)))
			.toBeLessThanOrEqual(2);

		await page.evaluate(() => {
			(window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.readonly = true;
		});
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - before[0]!))
			.toBeLessThanOrEqual(2);
		await walk(page, { x: at.x + 40, y: row }, { x: at.x + 80, y: row });
		expect(Math.abs((await widths(page))[0]! - before[0]!)).toBeLessThanOrEqual(2);
		await page.mouse.up();
		await frames(page);
		expect(Math.abs((await widths(page))[0]! - before[0]!)).toBeLessThanOrEqual(2);

		const stored = await page.evaluate(() => {
			const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
			return ['K1', 'K2'].map((id) => doc.block(id)?.data?.width ?? null);
		});
		expect(stored).toEqual([null, null]);
		issues.assertClean();
	});
});
