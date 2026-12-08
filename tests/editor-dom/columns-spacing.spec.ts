import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';
import {
	box,
	fit,
	frames,
	gapOf,
	grip,
	hitAt,
	overlap,
	para,
	plus,
	textBox,
	walk
} from './columnsPaths';

/**
 * Notion's column spacing: a 46px gap, the resize band centered in it,
 * a column-2 block's floating `+` and grip sitting inside the gap clear of
 * both columns, every block of a column (paragraph, table, code) starting at
 * the column's edge, and column 1's handles staying in the page's left margin.
 */

const DOC = [
	para('P', 'before'),
	{
		id: 'C',
		type: 'columns',
		children: [
			{ id: 'K1', type: 'column', children: [para('A', 'left one'), para('A2', 'left two')] },
			{
				id: 'K2',
				type: 'column',
				children: [
					para('B', 'right one'),
					{
						id: 'T',
						type: 'table',
						data: { columns: [120, 120] },
						children: [
							{
								id: 'R1',
								type: 'tableRow',
								children: [
									{ id: 'T11', type: 'tableCell', content: [{ text: 'one' }] },
									{ id: 'T12', type: 'tableCell', content: [{ text: 'two' }] }
								]
							}
						]
					},
					{ id: 'K', type: 'code', content: [{ text: 'let x = 1;' }] }
				]
			}
		]
	},
	para('Z', 'after')
];

const openDoc = async (page: Page, children: unknown[]) => {
	await page.goto(
		`/test/dom?scenario=table&handles=true&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
	await page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));
	await frames(page);
};

const left = (page: Page, id: string) => box(page, id).then((b) => b.x);

test.describe('columns: Notion’s spacing', () => {
	test('the band centered in the 46px gap; a column’s blocks at its edge', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, DOC);
		const g = await gapOf(page);
		expect(Math.round(g.right - g.left)).toBe(46);

		const k2 = await box(page, 'K2');
		await expect(page.locator('[data-edytor-block="T"][data-edytor-table]')).toHaveCount(1);
		for (const id of ['B', 'T', 'K']) {
			expect(Math.abs((await left(page, id)) - k2.x)).toBeLessThanOrEqual(1);
		}
		const k1 = await box(page, 'K1');
		for (const id of ['A', 'A2']) {
			expect(Math.abs((await left(page, id)) - k1.x)).toBeLessThanOrEqual(1);
		}

		const a2 = await textBox(page, 'A2');
		const row = a2.y + a2.height / 2;
		await walk(page, { x: a2.x + 40, y: row }, { x: a2.x + 20, y: row });
		await expect(page.locator('[data-edytor-column-resize]')).toHaveCount(1);
		const band = (await page.locator('[data-edytor-column-resize]').boundingBox())!;
		expect(Math.abs(band.x + band.width / 2 - g.mid)).toBeLessThanOrEqual(2);
		expect(await hitAt(page, g.mid, row)).toBe('resize');
		issues.assertClean();
	});

	test('a column-2 block’s + and grip sit in the gap, clear of both columns; column 1’s sit in the margin', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, DOC);
		const g = await gapOf(page);
		const [a, b] = [await textBox(page, 'A'), await textBox(page, 'B')];
		const row = b.y + b.height / 2;
		await walk(page, { x: b.x + 30, y: row }, { x: b.x + 6, y: row });
		await expect(grip(page, 'B')).toBeVisible();
		const [add, move] = [
			(await plus(page, 'B').boundingBox())!,
			(await grip(page, 'B').boundingBox())!
		];
		for (const button of [add, move]) {
			expect(button.x).toBeGreaterThanOrEqual(g.left - 1);
			expect(button.x + button.width).toBeLessThanOrEqual(g.right + 1);
			expect(overlap(button, a)).toBe(false);
			expect(overlap(button, { x: g.right, width: 1000 })).toBe(false);
		}
		expect(Math.abs(move.x - (add.x + add.width))).toBeLessThanOrEqual(1);
		expect(await hitAt(page, add.x + add.width / 2, row)).toBe('handle:B');
		expect(await hitAt(page, move.x + move.width / 2, row)).toBe('handle:B');

		// Column 1's handle stays left of the column, in the page's margin.
		const k1 = await box(page, 'K1');
		const ar = a.y + a.height / 2;
		await walk(page, { x: a.x + 30, y: ar }, { x: a.x + 6, y: ar });
		await expect(grip(page, 'A')).toBeVisible();
		const ag = (await grip(page, 'A').boundingBox())!;
		expect(ag.x + ag.width).toBeLessThanOrEqual(k1.x + 2);
		issues.assertClean();
	});
});
