import { expect, test, type Page } from './editorTest';
import { trackPageIssues } from './helpers';
import {
	FULL,
	TEXTS,
	frames,
	openDoc,
	selectionValue,
	textBox,
	texts,
	walk,
	type Point
} from './columnsPaths';

/**
 * Mouse text selection within and across columns in v9 (`pointer.ts`):
 * - dragging inside one column selects a text range across its blocks;
 * - dragging or Shift+clicking across columns or across layout boundaries
 *   selects a multi-block range in document order;
 * - Backspace and typing over a cross-column range delete/replace cleanly and
 *   undo restores the document.
 */

type Value = {
	kind: string;
	ids?: string[];
	anchor?: { b: string; o: number };
	focus?: { b: string; o: number };
};

const selectedText = (page: Page) =>
	page.evaluate(() => (getSelection()?.toString() ?? '').replace(/\s+/g, ' ').trim());

const at = async (page: Page, id: string, dx: number): Promise<Point> => {
	const t = await textBox(page, id);
	const row = t.y + Math.min(t.height, 24) / 2;
	return { x: dx >= 0 ? t.x + dx : t.x + t.width + dx, y: row };
};

const charAt = (page: Page, id: string, offset: number): Promise<Point> =>
	page.evaluate(
		({ id, offset }) => {
			const el = document.querySelector(`[data-edytor-block="${id}"] [data-edytor-content]`)!;
			const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			const node = w.nextNode()!;
			const r = document.createRange();
			r.setStart(node, offset);
			r.setEnd(node, offset);
			const rect = r.getBoundingClientRect();
			return { x: rect.left, y: rect.top + rect.height / 2 };
		},
		{ id, offset }
	);

const press = async (page: Page, start: Point) => {
	await walk(page, { x: start.x - 9, y: start.y - 6 }, start, 3);
	await page.mouse.down();
	return start;
};

const release = async (page: Page) => {
	await page.mouse.up();
	await frames(page);
};

const value = async (page: Page) => (await selectionValue(page)) as Value;

test.describe('mouse text selection within and across columns', () => {
	test('a drag inside one column selects a text range across its blocks', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await at(page, 'A', 3));
		await walk(page, from, await at(page, 'A3', -2), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A' },
			focus: { b: 'A3' }
		});
		expect(await selectedText(page)).toMatch(/one left two left thre/);
		issues.assertClean();
	});

	test('from A2 into B2’s text: selects a cross-column range from A2 to B2', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await charAt(page, 'A2', 2));
		await walk(page, from, await at(page, 'B2', 30), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A2' },
			focus: { b: 'B2' }
		});
		issues.assertClean();
	});

	test('into column 2 and back into column 1 in the same drag: ends as A2 to A3', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await charAt(page, 'A2', 2));
		const b2 = await walk(page, from, await at(page, 'B2', 30), 4);
		await walk(page, b2, await at(page, 'A3', 30), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A2' },
			focus: { b: 'A3' }
		});
		expect(await selectedText(page)).toMatch(/^ft two le/);
		issues.assertClean();
	});

	test('a drag starting above the layout into a column selects P to B2', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await at(page, 'P', 10));
		await walk(page, from, await at(page, 'B2', 30), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'P' },
			focus: { b: 'B2' }
		});
		issues.assertClean();
	});

	test('a drag starting in a column and leaving the layout below selects B2 to Z', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await at(page, 'B2', 10));
		await walk(page, from, await at(page, 'Z', 20), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'B2' },
			focus: { b: 'Z' }
		});
		issues.assertClean();
	});

	test('a Shift+click in another column extends selection from caret to it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await charAt(page, 'A2', 2));
		await release(page);
		await walk(page, from, await at(page, 'B2', 20), 6);
		await page.keyboard.down('Shift');
		await page.mouse.down();
		await page.mouse.up();
		await page.keyboard.up('Shift');
		await frames(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A2' },
			focus: { b: 'B2' }
		});
		issues.assertClean();
	});

	test('Backspace after cross-column drag deletes the selected range; Mod+Z restores', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await charAt(page, 'A2', 2));
		await walk(page, from, await at(page, 'B2', 30), 4);
		await release(page);
		expect(await value(page)).toMatchObject({
			kind: 'text',
			anchor: { b: 'A2' },
			focus: { b: 'B2' }
		});
		await page.keyboard.press('Backspace');
		await expect.poll(() => texts(page)).not.toEqual(TEXTS);
		expect(await texts(page)).not.toContain('left three');
		expect(await texts(page)).not.toContain('right one');
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		issues.assertClean();
	});

	test('typing after cross-column drag replaces the selected range; Mod+Z restores', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const from = await press(page, await charAt(page, 'A2', 2));
		await walk(page, from, await at(page, 'B2', 30), 4);
		await release(page);
		await page.keyboard.type('Q');
		await expect.poll(() => texts(page).then((t) => t.join(' '))).toContain('Q');
		expect(await texts(page)).not.toContain('left three');
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		issues.assertClean();
	});
});
