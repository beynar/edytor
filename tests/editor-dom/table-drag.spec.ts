import { expect, test, type Page } from './editorTest';
import { modKey, trackPageIssues, waitForEditorReady } from './helpers';

/**
 * The table's chrome in real browsers: full-width column resize trades width
 * with the neighbouring column, a table wider than its place scrolls in its
 * own box, and rows and columns drag by their pointer grips (`TableChrome.svelte`).
 *
 * `P "before", T[R1[A "alpha", B "beta"], R2[C "gamma", D "delta"]], Z "after"`.
 */

type V9Editor = {
	doc: {
		block: (id: string) => { type: string; data?: Record<string, unknown> } | undefined;
		children: (id: string | null) => readonly string[];
		textOf: (id: string) => string;
	};
};

const cell = (id: string, text: string) => ({
	id,
	type: 'tableCell',
	content: [{ text }]
});

const makeTable = (widths: number[] | undefined = undefined, fullWidth = false) => {
	const cols = widths ? Math.max(2, widths.length) : 2;
	const row1 = [cell('A', 'alpha'), cell('B', 'beta')];
	const row2 = [cell('C', 'gamma'), cell('D', 'delta')];
	if (cols >= 3) {
		row1.push(cell('E', 'eps'));
		row2.push(cell('F', 'zeta'));
	}
	return {
		id: 'T',
		type: 'table',
		data: {
			fullWidth,
			...(widths ? { columns: widths } : {})
		},
		children: [
			{ id: 'R1', type: 'tableRow', children: row1 },
			{ id: 'R2', type: 'tableRow', children: row2 }
		]
	};
};

const paragraph = (id: string, text: string) => ({ id, type: 'paragraph', content: [{ text }] });

const open = async (page: Page, children?: unknown[], query = '') => {
	const dst = children ? `&dst=${encodeURIComponent(JSON.stringify({ children }))}` : '';
	await page.goto(`/test/dom?scenario=table${dst}${query}`);
	await waitForEditorReady(page, { requireRuntime: true });
	await page.addStyleTag({ content: '[data-edytor] { max-width: 640px; }' });
};

/** The table's grid as each cell's text. */
const grid = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		if (!doc.block('T')) return null;
		return doc
			.children('T')
			.map((rowId) => doc.children(rowId).map((cellId) => doc.textOf(cellId)));
	});

const box = async (page: Page, selector: string) =>
	(await page.locator(selector).first().boundingBox())!;
const blockBox = (page: Page, id: string) => box(page, `[data-edytor-block="${id}"]`);

/** The pointer over cell `id`: the chrome shows on its table, row and column. */
const hover = async (page: Page, id: string) => {
	const at = await blockBox(page, id);
	await page.mouse.move(at.x + 10, at.y + at.height / 2);
};

/** The table's scroller: its client box (what shows) and its content's width. */
const scroller = (page: Page) =>
	page.evaluate(() => {
		const node = document.querySelector<HTMLElement>(
			'[data-edytor-block="T"] [data-edytor-table-scroll]'
		)!;
		const rect = node.getBoundingClientRect();
		const gridEl = node.querySelector('[data-edytor-table-grid]')!.getBoundingClientRect();
		return {
			left: rect.left + node.clientLeft,
			right: rect.left + node.clientLeft + node.clientWidth,
			clientWidth: node.clientWidth,
			scrollWidth: node.scrollWidth,
			gridRight: gridEl.right
		};
	});

const storedWidths = (page: Page) =>
	page.evaluate(() => {
		const cols = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.doc.block('T')?.data
			?.columns;
		if (!Array.isArray(cols)) return null;
		const ws = cols.map((c) =>
			typeof c === 'number' ? c : (c as { width?: number } | null)?.width
		);
		return ws.some((w) => typeof w === 'number') ? (ws as number[]) : null;
	});

/** Press the `kind` grip of cell `id`'s row or column (pointer-driven drag in v9). */
const pressGrip = async (page: Page, kind: 'row' | 'column', id: string) => {
	await hover(page, id);
	const grip = page.locator(`[data-edytor-table-grip="${kind}"]`);
	await expect(grip).toBeVisible();
	const g = (await grip.boundingBox())!;
	const at = { x: g.x + g.width / 2, y: g.y + g.height / 2 };
	await page.mouse.move(at.x, at.y);
	await page.mouse.down();
	return at;
};

test.describe('table resize: full-width neighbour trading and container clipping', () => {
	test('a full-width table’s first column grows into the second without overflowing; undo restores', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			makeTable(undefined, true),
			paragraph('Z', 'after')
		]);
		// Focus editor so Mod+Z goes to editor after pointer resize.
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').click();
		const beforeA = await blockBox(page, 'A');
		const beforeB = await blockBox(page, 'B');
		const band = await box(page, '[data-edytor-table-resize="0"]');
		const y = band.y + 10;
		await page.mouse.move(band.x + band.width / 2, y);
		await page.mouse.down();
		await page.mouse.move(band.x + band.width / 2 + 80, y, { steps: 6 });
		await page.mouse.up();

		await expect.poll(() => storedWidths(page)).not.toBeNull();
		const widths = (await storedWidths(page))!;
		expect(Math.abs(widths[0]! - (Math.round(beforeA.width) + 80))).toBeLessThanOrEqual(3);
		expect(Math.abs(widths[1]! - (Math.round(beforeB.width) - 80))).toBeLessThanOrEqual(3);

		const after = await scroller(page);
		expect(after.scrollWidth).toBeLessThanOrEqual(after.clientWidth + 2);
		const p = await blockBox(page, 'P');
		expect(after.right).toBeLessThanOrEqual(p.x + p.width + 1);

		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(() => storedWidths(page)).toBeNull();
		issues.assertClean();
	});

	test('inside a column layout: the table box stays within the column’s horizontal bounds', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			{
				id: 'L',
				type: 'columns',
				children: [
					{ id: 'K1', type: 'column', children: [makeTable(undefined, true)] },
					{ id: 'K2', type: 'column', children: [paragraph('Q', 'beside')] }
				]
			},
			paragraph('Z', 'after')
		]);
		const after = await scroller(page);
		const column = await blockBox(page, 'K1');
		const beside = await blockBox(page, 'K2');
		expect(after.right).toBeLessThanOrEqual(column.x + column.width + 1);
		expect(after.right).toBeLessThan(beside.x);
		issues.assertClean();
	});
});

test.describe('table.overflow: a table wider than its place scrolls in its own box', () => {
	test('stored widths wider than the page: the box keeps to the content column and scrolls', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			makeTable([500, 500, 500], false),
			paragraph('Z', 'after')
		]);
		const p = await blockBox(page, 'P');
		const t = await blockBox(page, 'T');
		expect(t.x + t.width).toBeLessThanOrEqual(p.x + p.width + 1);
		const view = await scroller(page);
		expect(view.scrollWidth).toBeGreaterThan(view.clientWidth);
		expect(view.right).toBeLessThanOrEqual(p.x + p.width + 1);
		// Stored widths are preserved unchanged.
		expect(await storedWidths(page)).toEqual([500, 500, 500]);

		await hover(page, 'A');
		await expect(page.locator('[data-edytor-table-grip="row"]')).toBeVisible();
		await expect(page.locator('[data-edytor-table-resize="0"]')).toBeAttached();

		// Scroll to end: last column's resize handle and add-column button are attached/visible.
		await page.evaluate(() => {
			const node = document.querySelector<HTMLElement>('[data-edytor-table-scroll]')!;
			node.scrollLeft = node.scrollWidth;
		});
		const a = await blockBox(page, 'A');
		await page.mouse.move(view.right - 20, a.y + a.height / 2);
		await expect(page.locator('[data-edytor-table-add="column"]')).toBeVisible();
		await expect(page.locator('[data-edytor-table-resize="2"]')).toBeAttached();
		issues.assertClean();
	});

	test('scrolled inside a narrow column: hovering a scrolled cell shows row and column grips', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			{
				id: 'L',
				type: 'columns',
				children: [
					{ id: 'K1', type: 'column', children: [paragraph('Q', 'beside')] },
					{ id: 'K2', type: 'column', children: [makeTable([300, 300, 300], false)] }
				]
			},
			paragraph('Z', 'after')
		]);
		const view = await scroller(page);
		expect(view.scrollWidth).toBeGreaterThan(view.clientWidth);

		await page.evaluate(() => {
			const node = document.querySelector<HTMLElement>('[data-edytor-table-scroll]')!;
			node.scrollLeft = 350;
		});
		const c = await blockBox(page, 'C');
		const d = await blockBox(page, 'D');
		expect(c.x + c.width).toBeLessThan(view.left);
		await page.mouse.move(Math.max(d.x, view.left) + 10, d.y + d.height / 2);
		await expect(page.locator('[data-edytor-table-grip="row"]')).toBeVisible();
		await expect(page.locator('[data-edytor-table-grip="column"]')).toBeVisible();
		issues.assertClean();
	});
});

test.describe('table.drag: rows and columns drag by their grips', () => {
	test('a row dragged under the last row moves there; Undo puts it back', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').click();
		const at = await pressGrip(page, 'row', 'A');
		const d = await blockBox(page, 'D');
		await page.mouse.move(at.x, at.y + 8, { steps: 3 });
		await page.mouse.move(d.x + 20, d.y + d.height - 2, { steps: 10 });

		const line = page.locator('[data-edytor-table-drop-line="row"]');
		await expect(line).toBeVisible();
		const bar = (await line.boundingBox())!;
		expect(Math.abs(bar.y + bar.height / 2 - (d.y + d.height))).toBeLessThanOrEqual(4);
		await page.mouse.up();

		await expect
			.poll(() => grid(page))
			.toEqual([
				['gamma', 'delta'],
				['alpha', 'beta']
			]);
		await expect(line).toHaveCount(0);

		await page.keyboard.press(`${modKey}+z`);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['alpha', 'beta'],
				['gamma', 'delta']
			]);
		issues.assertClean();
	});

	test('a column dragged past the last column moves there; its cells follow it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').click();
		const at = await pressGrip(page, 'column', 'A');
		const b = await blockBox(page, 'B');
		await page.mouse.move(at.x + 8, at.y, { steps: 3 });
		await page.mouse.move(b.x + b.width - 2, b.y + b.height / 2, { steps: 10 });

		const line = page.locator('[data-edytor-table-drop-line="column"]');
		await expect(line).toBeVisible();
		await page.mouse.up();

		await expect
			.poll(() => grid(page))
			.toEqual([
				['beta', 'alpha'],
				['delta', 'gamma']
			]);
		const [a, b2, c, d] = [
			await blockBox(page, 'A'),
			await blockBox(page, 'B'),
			await blockBox(page, 'C'),
			await blockBox(page, 'D')
		];
		expect(b2.x).toBeLessThan(a.x);
		expect(Math.abs(a.x - c.x)).toBeLessThan(2);
		expect(Math.abs(b2.x - d.x)).toBeLessThan(2);

		await page.keyboard.press(`${modKey}+z`);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['alpha', 'beta'],
				['gamma', 'delta']
			]);
		issues.assertClean();
	});

	test('a drop outside the table or at its own place writes nothing', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const before = await grid(page);

		let at = await pressGrip(page, 'row', 'A');
		const z = await blockBox(page, 'Z');
		await page.mouse.move(at.x, at.y + 8, { steps: 3 });
		await page.mouse.move(at.x + 300, z.y + 200, { steps: 8 });
		await expect(page.locator('[data-edytor-table-drop-line]')).toBeHidden();
		await page.mouse.up();

		at = await pressGrip(page, 'row', 'C');
		const c = await blockBox(page, 'C');
		await page.mouse.move(at.x, at.y + 8, { steps: 3 });
		await page.mouse.move(c.x + 20, c.y + c.height * 0.7, { steps: 6 });
		await expect(page.locator('[data-edytor-table-drop-line]')).toBeHidden();
		await page.mouse.up();

		expect(await grid(page)).toEqual(before);
		issues.assertClean();
	});

	test('a click on a grip with no drag opens its menu', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await hover(page, 'B');
		await page.locator('[data-edytor-table-grip="column"]').click();
		await expect(page.getByRole('menu', { name: 'Column options' })).toBeVisible();
		await page.locator('[data-testid="table-menu-move-left"]').click();
		await expect
			.poll(() => grid(page))
			.toEqual([
				['beta', 'alpha'],
				['delta', 'gamma']
			]);
		issues.assertClean();
	});

	test('a readonly view shows no grip: nothing drags', async ({ page }) => {
		await open(page, undefined, '&readonly=true');
		const a = await blockBox(page, 'A');
		await hover(page, 'A');
		await expect(page.locator('[data-edytor-table-grip]')).toHaveCount(0);
		await page.mouse.move(a.x - 9, a.y + a.height / 2);
		await page.mouse.down();
		await page.mouse.move(a.x - 9, a.y + a.height * 3, { steps: 4 });
		await page.mouse.up();
		expect(await grid(page)).toEqual([
			['alpha', 'beta'],
			['gamma', 'delta']
		]);
	});
});
