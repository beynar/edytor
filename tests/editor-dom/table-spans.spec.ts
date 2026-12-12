import { expect, test, type Page } from './editorTest';
import { modKey, trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Native CSS Grid `colspan` & `rowspan` in real browsers:
 * drag-select -> TableChrome menu merge 2×2 -> visual CSS Grid geometry ->
 * editing + keyboard navigation skipping covered cells -> Split cell ->
 * Undo/Redo; column resize handles when row 0 is fully merged (`colspan: 3`);
 * HTML paste with `<td colspan>` and `<td rowspan>`; and row/column insertion
 * & deletion with active spans.
 */

type V9Editor = {
	doc: {
		block: (id: string) => { type: string; data?: Record<string, unknown> } | undefined;
		children: (id: string | null) => readonly string[];
		textOf: (id: string) => string;
	};
	selection:
		| {
				kind: 'range';
				anchor: { block: string; offset: number };
				focus: { block: string; offset: number };
		  }
		| { kind: 'blocks'; ids: readonly string[] }
		| null;
};

type CellSeed = {
	id: string;
	col: string;
	text: string;
	colspan?: number;
	rowspan?: number;
};

const paragraph = (id: string, text: string) => ({
	id,
	type: 'paragraph',
	content: text ? [{ text }] : []
});

const cell = ({ id, col, text, colspan, rowspan }: CellSeed) => ({
	id,
	type: 'tableCell',
	data: {
		column: col,
		...(colspan && colspan > 1 ? { colspan } : {}),
		...(rowspan && rowspan > 1 ? { rowspan } : {})
	},
	...(text ? { content: [{ text }] } : {})
});

const makeTable = (
	rows: readonly { id: string; cells: readonly CellSeed[] }[],
	widths: readonly number[] = [120, 120, 120]
) => ({
	id: 'T',
	type: 'table',
	data: {
		fullWidth: false,
		columns: widths.map((width, i) => ({ id: `c${i + 1}`, width }))
	},
	children: rows.map((r) => ({
		id: r.id,
		type: 'tableRow',
		children: r.cells.map(cell)
	}))
});

const make3x3Doc = () => [
	paragraph('P', 'before'),
	makeTable([
		{
			id: 'R1',
			cells: [
				{ id: 'A', col: 'c1', text: 'A' },
				{ id: 'B', col: 'c2', text: 'B' },
				{ id: 'C', col: 'c3', text: 'C' }
			]
		},
		{
			id: 'R2',
			cells: [
				{ id: 'D', col: 'c1', text: 'D' },
				{ id: 'E', col: 'c2', text: 'E' },
				{ id: 'F', col: 'c3', text: 'F' }
			]
		},
		{
			id: 'R3',
			cells: [
				{ id: 'G', col: 'c1', text: 'G' },
				{ id: 'H', col: 'c2', text: 'H' },
				{ id: 'I', col: 'c3', text: 'I' }
			]
		}
	]),
	paragraph('Z', 'after')
];

const open = async (page: Page, children: unknown[]) => {
	const dst = encodeURIComponent(JSON.stringify({ children }));
	await page.goto(`/test/dom?scenario=table&dst=${dst}`);
	await waitForEditorReady(page, { requireRuntime: true });
};

const grid = (page: Page, tableId = 'T') =>
	page.evaluate((tid) => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		if (!doc.block(tid)) return null;
		return doc.children(tid).map((r) => doc.children(r).map((c) => doc.textOf(c)));
	}, tableId);

const caret = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		if (sel?.kind !== 'range') return { block: null, offset: 0 };
		return { block: sel.focus.block, offset: sel.focus.offset };
	});

const nativeBlock = (page: Page) =>
	page.evaluate(
		() =>
			getSelection()
				?.focusNode?.parentElement?.closest('[data-edytor-block]')
				?.getAttribute('data-edytor-block') ?? null
	);

const selectedCellIds = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll('[data-edytor-type="tableCell"][data-edytor-selected="true"]')]
			.map((el) => el.getAttribute('data-edytor-block'))
			.filter(Boolean)
	);

const blockBox = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"]`).first().boundingBox())!;

const clickCellEnd = async (page: Page, id: string) => {
	const content = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();
	const r = (await content.boundingBox())!;
	await page.mouse.click(r.x + r.width - 1, r.y + r.height - 2);
	await expect.poll(() => nativeBlock(page)).toBe(id);
	await expect.poll(async () => (await caret(page)).block).toBe(id);
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
	const expectedLen = await page.evaluate(
		(bid) => (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.doc.textOf(bid).length,
		id
	);
	await expect.poll(() => caret(page)).toEqual({ block: id, offset: expectedLen });
};

const openGripMenu = async (page: Page, kind: 'row' | 'column', cellId: string) => {
	const c = await blockBox(page, cellId);
	await page.mouse.move(c.x + 10, c.y + c.height / 2);
	const grip = page.locator(`[data-edytor-table-grip="${kind}"]`);
	await expect(grip).toBeVisible();
	await grip.click();
	await expect(page.locator('.table-menu[role="menu"]')).toBeVisible();
};

const storedWidths = (page: Page, tableId = 'T') =>
	page.evaluate((tid) => {
		const cols = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.doc.block(tid)?.data
			?.columns;
		if (!Array.isArray(cols)) return null;
		return cols.map((c) => (typeof c === 'number' ? c : (c as { width?: number } | null)?.width));
	}, tableId);

test.describe('table spans: CSS Grid colspan & rowspan', () => {
	test('drag-select -> merge 2×2 via TableChrome menu -> geometry, edit, nav -> split -> undo/redo', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, make3x3Doc());

		// Drag-select 2×2 rect across A..E -> selects A, B, D, E
		const a0 = await blockBox(page, 'A');
		const e0 = await blockBox(page, 'E');
		expect(Math.round(a0.width)).toBe(120);
		await page.mouse.move(a0.x + a0.width / 2, a0.y + a0.height / 2);
		await page.mouse.down();
		await page.mouse.move(e0.x + e0.width / 2, e0.y + e0.height / 2, { steps: 6 });
		await page.mouse.up();
		await expect.poll(() => selectedCellIds(page)).toEqual(['A', 'B', 'D', 'E']);

		// Floating Merge cells corner pill appears automatically with accessible toolbar & button names (P1 #3)
		const spanBar = page.getByRole('toolbar', { name: 'Table cell actions' });
		await expect(spanBar).toBeVisible();
		const mergeBtn = spanBar.getByRole('button', { name: 'Merge cells' });
		await expect(mergeBtn).toBeVisible();
		await mergeBtn.click();

		// Verify attributes, joined text, covered cells hidden, and CSS Grid geometry
		const cellA = page.locator('[data-edytor-block="A"]');
		await expect(cellA).toHaveAttribute('data-edytor-table-colspan', '2');
		await expect(cellA).toHaveAttribute('data-edytor-table-rowspan', '2');

		const coveredAfterMerge = page.locator(
			'[data-edytor-block="T"] [data-edytor-table-covered="true"]'
		);
		await expect(coveredAfterMerge).toHaveCount(3);
		for (let i = 0; i < 3; i++) {
			const covered = coveredAfterMerge.nth(i);
			await expect(covered).toHaveAttribute('aria-hidden', 'true');
			expect(
				await covered.evaluate((el) => getComputedStyle(el).display),
				`covered[${i}] display`
			).toBe('none');
			expect(await covered.boundingBox(), `covered[${i}] boundingBox`).toBeNull();
		}

		await expect
			.poll(() => grid(page))
			.toEqual([
				['A\nB\nD\nE', '', 'C'],
				['', '', 'F'],
				['G', 'H', 'I']
			]);

		const boxA = await blockBox(page, 'A');
		const boxC = await blockBox(page, 'C');
		const boxF = await blockBox(page, 'F');
		expect(Math.abs(boxA.width - 240)).toBeLessThanOrEqual(3);
		expect(Math.abs(boxA.width - boxC.width * 2)).toBeLessThanOrEqual(3);
		expect(boxA.height).toBeGreaterThanOrEqual(boxC.height + boxF.height - 3);

		// Click inside merged A, type, and navigate across the grid skipping covered cells
		await clickCellEnd(page, 'A');
		await page.keyboard.type('!');
		await expect
			.poll(() => grid(page))
			.toEqual([
				['A\nB\nD\nE!', '', 'C'],
				['', '', 'F'],
				['G', 'H', 'I']
			]);

		// Tab from A skips covered B -> lands on C
		await page.keyboard.press('Tab');
		await expect.poll(() => caret(page)).toEqual({ block: 'C', offset: 0 });
		await expect.poll(() => nativeBlock(page)).toBe('C');

		// Tab from C skips covered D and E -> lands on F
		await page.keyboard.press('Tab');
		await expect.poll(() => caret(page)).toEqual({ block: 'F', offset: 0 });

		// Shift+Tab from F -> back to C
		await page.keyboard.press('Shift+Tab');
		await expect.poll(() => caret(page)).toEqual({ block: 'C', offset: 0 });
		await expect.poll(() => nativeBlock(page)).toBe('C');

		// ArrowLeft from start of C skips covered B -> lands on A
		await page.keyboard.press('ArrowLeft');
		await expect.poll(async () => (await caret(page)).block).toBe('A');

		// ArrowUp from G (row 2, col 0) -> lands on merged A spanning rows 0..1
		await clickCellEnd(page, 'G');
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home');
		await expect.poll(() => caret(page)).toEqual({ block: 'G', offset: 0 });
		await page.keyboard.press('ArrowUp');
		await expect.poll(async () => (await caret(page)).block).toBe('A');

		// Floating Split cell corner pill appears with accessible button name when caret is inside merged A
		const splitBtn = page.getByRole('button', { name: 'Split cell' });
		await expect(splitBtn).toBeVisible();
		await splitBtn.click();

		// All 9 cells visible again (~120px wide), span & covered attributes removed, editor retains focus (P2 #10)
		await expect(cellA).not.toHaveAttribute('data-edytor-table-colspan');
		await expect(cellA).not.toHaveAttribute('data-edytor-table-rowspan');
		await expect(
			page.locator('[data-edytor-block="T"] [data-edytor-table-covered="true"]')
		).toHaveCount(0);
		const allCellsAfterSplit = page.locator(
			'[data-edytor-block="T"] [data-edytor-type="tableCell"]'
		);
		await expect(allCellsAfterSplit).toHaveCount(9);
		for (let i = 0; i < 9; i++) {
			const b = await allCellsAfterSplit.nth(i).boundingBox();
			expect(b, `cell[${i}] visible after split`).not.toBeNull();
			expect(Math.abs(b!.width - 120)).toBeLessThanOrEqual(3);
		}

		// Editor host automatically holds focus after Split click (P2 #10)
		expect(
			await page.evaluate(() => document.activeElement === document.querySelector('[data-edytor]'))
		).toBe(true);

		// Mod+Z #1: undoes Split -> restores 2×2 merged state (~240px wide, 3 covered cells hidden)
		await page.keyboard.press(`${modKey}+z`);
		await expect(cellA).toHaveAttribute('data-edytor-table-colspan', '2');
		await expect(cellA).toHaveAttribute('data-edytor-table-rowspan', '2');
		await expect(coveredAfterMerge).toHaveCount(3);
		for (let i = 0; i < 3; i++) {
			expect(await coveredAfterMerge.nth(i).boundingBox()).toBeNull();
		}
		expect(Math.abs((await blockBox(page, 'A')).width - 240)).toBeLessThanOrEqual(3);

		// Mod+Z #2: undoes typing '!' inside A (still 2×2 merged)
		await page.keyboard.press(`${modKey}+z`);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['A\nB\nD\nE', '', 'C'],
				['', '', 'F'],
				['G', 'H', 'I']
			]);

		// Mod+Z #3: undoes Merge -> restores original 3×3 unmerged text and 120px cells
		await page.keyboard.press(`${modKey}+z`);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['A', 'B', 'C'],
				['D', 'E', 'F'],
				['G', 'H', 'I']
			]);
		await expect(cellA).not.toHaveAttribute('data-edytor-table-colspan');
		await expect(cellA).not.toHaveAttribute('data-edytor-table-rowspan');
		for (const cid of ['A', 'B', 'D', 'E']) {
			const b = await page.locator(`[data-edytor-block="${cid}"]`).boundingBox();
			expect(b).not.toBeNull();
			expect(Math.abs(b!.width - 120)).toBeLessThanOrEqual(3);
		}

		// Mod+Shift+Z redoes Merge cleanly back to 2×2
		await page.keyboard.press(`${modKey}+Shift+z`);
		await expect(cellA).toHaveAttribute('data-edytor-table-colspan', '2');
		await expect(cellA).toHaveAttribute('data-edytor-table-rowspan', '2');
		await expect
			.poll(() => grid(page))
			.toEqual([
				['A\nB\nD\nE', '', 'C'],
				['', '', 'F'],
				['G', 'H', 'I']
			]);
		expect(Math.abs((await blockBox(page, 'A')).width - 240)).toBeLessThanOrEqual(3);
		await expect(coveredAfterMerge).toHaveCount(3);
		for (let i = 0; i < 3; i++) {
			expect(await coveredAfterMerge.nth(i).boundingBox()).toBeNull();
		}

		issues.assertClean();
	});

	test('column resize handle works when row 0 is fully merged (colspan: 3)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			makeTable(
				[
					{
						id: 'R1',
						cells: [
							{ id: 'A', col: 'c1', text: 'Full banner', colspan: 3 },
							{ id: 'B', col: 'c2', text: '' },
							{ id: 'C', col: 'c3', text: '' }
						]
					},
					{
						id: 'R2',
						cells: [
							{ id: 'D', col: 'c1', text: 'D' },
							{ id: 'E', col: 'c2', text: 'E' },
							{ id: 'F', col: 'c3', text: 'F' }
						]
					}
				],
				[120, 120, 120]
			),
			paragraph('Z', 'after')
		]);

		await expect(page.locator('[data-edytor-block="A"]')).toHaveAttribute(
			'data-edytor-table-colspan',
			'3'
		);
		expect(await page.locator('[data-edytor-block="B"]').boundingBox()).toBeNull();
		expect(await page.locator('[data-edytor-block="C"]').boundingBox()).toBeNull();

		// All 3 column resize handles exist at the exact track boundaries (120, 240, ~356..360)
		const h0 = page.locator('[data-edytor-table-resize="0"]');
		const h1 = page.locator('[data-edytor-table-resize="1"]');
		const h2 = page.locator('[data-edytor-table-resize="2"]');
		await expect(h0).toBeAttached();
		await expect(h1).toBeAttached();
		await expect(h2).toBeAttached();

		const lefts = await page.evaluate(() =>
			[0, 1, 2].map((i) => {
				const el = document.querySelector<HTMLElement>(`[data-edytor-table-resize="${i}"]`)!;
				return parseFloat(el.style.left);
			})
		);
		expect(Math.abs(lefts[0]! - 120)).toBeLessThanOrEqual(2);
		expect(Math.abs(lefts[1]! - 240)).toBeLessThanOrEqual(2);
		expect(lefts[2]!).toBeGreaterThanOrEqual(354);
		expect(lefts[2]!).toBeLessThanOrEqual(362);

		const beforeA = await blockBox(page, 'A');
		const beforeD = await blockBox(page, 'D');
		expect(Math.abs(beforeA.width - 360)).toBeLessThanOrEqual(3);
		expect(Math.abs(beforeD.width - 120)).toBeLessThanOrEqual(3);

		// Drag resize handle "0" right by +60px
		const edge = (await h0.boundingBox())!;
		await page.mouse.move(edge.x + edge.width / 2, edge.y + 10);
		await page.mouse.down();
		await page.mouse.move(edge.x + edge.width / 2 + 60, edge.y + 10, { steps: 6 });
		await page.mouse.up();

		await expect.poll(() => storedWidths(page)).toEqual([180, 120, 120]);

		const afterA = await blockBox(page, 'A');
		const afterD = await blockBox(page, 'D');
		const afterE = await blockBox(page, 'E');
		expect(Math.abs(afterD.width - (beforeD.width + 60))).toBeLessThanOrEqual(3);
		expect(Math.abs(afterA.width - (beforeA.width + 60))).toBeLessThanOrEqual(3);
		expect(Math.abs(afterE.width - 120)).toBeLessThanOrEqual(3);

		issues.assertClean();
	});

	test('HTML paste with colspan="2" and rowspan="2" renders merged CSS Grid cells', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [paragraph('P', '')]);

		// Focus the paragraph and dispatch a paste ClipboardEvent with spanned HTML table
		await page.locator('[data-edytor-block="P"] [data-edytor-content]').click();
		await expect.poll(async () => (await caret(page)).block).toBe('P');

		const html =
			'<table><tr><td colspan="2">Banner</td><td>R1C3</td></tr>' +
			'<tr><td rowspan="2">Side</td><td>Mid</td><td>R2C3</td></tr>' +
			'<tr><td>Bot</td><td>End</td></tr></table>';

		await page.evaluate((markup) => {
			const host = document.querySelector<HTMLElement>('[data-edytor]')!;
			const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(ev, 'clipboardData', {
				value: {
					files: [],
					types: ['text/html'],
					getData: (k: string) => (k === 'text/html' ? markup : '')
				}
			});
			host.dispatchEvent(ev);
		}, html);

		const table = page.locator('[data-edytor-type="table"]').first();
		await expect(table).toBeVisible();

		const banner = table
			.locator('[data-edytor-type="tableCell"]')
			.filter({ hasText: 'Banner' })
			.first();
		const r1c3 = table
			.locator('[data-edytor-type="tableCell"]')
			.filter({ hasText: 'R1C3' })
			.first();
		const side = table
			.locator('[data-edytor-type="tableCell"]')
			.filter({ hasText: 'Side' })
			.first();
		const mid = table.locator('[data-edytor-type="tableCell"]').filter({ hasText: 'Mid' }).first();
		const bot = table.locator('[data-edytor-type="tableCell"]').filter({ hasText: 'Bot' }).first();

		await expect(banner).toHaveAttribute('data-edytor-table-colspan', '2');
		await expect(banner).not.toHaveAttribute('data-edytor-table-rowspan');
		await expect(side).toHaveAttribute('data-edytor-table-rowspan', '2');
		await expect(side).not.toHaveAttribute('data-edytor-table-colspan');

		// Covered cells (2 total: under Banner and under Side) are hidden
		const coveredCells = table.locator('[data-edytor-table-covered="true"]');
		await expect(coveredCells).toHaveCount(2);
		for (let i = 0; i < 2; i++) {
			const cov = coveredCells.nth(i);
			await expect(cov).toHaveAttribute('aria-hidden', 'true');
			expect(await cov.boundingBox()).toBeNull();
		}

		// Visual CSS Grid geometry: Banner is ~2× single-cell width, Side spans 2 rows
		const [bannerBox, r1c3Box, sideBox, midBox, botBox] = [
			(await banner.boundingBox())!,
			(await r1c3.boundingBox())!,
			(await side.boundingBox())!,
			(await mid.boundingBox())!,
			(await bot.boundingBox())!
		];
		expect(Math.abs(bannerBox.width - r1c3Box.width * 2)).toBeLessThanOrEqual(3);
		expect(sideBox.height).toBeGreaterThanOrEqual(midBox.height + botBox.height - 3);
		expect(Math.abs(sideBox.y - midBox.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(sideBox.y + sideBox.height - (botBox.y + botBox.height))).toBeLessThanOrEqual(
			3
		);

		issues.assertClean();
	});

	test('row insertion inside rowspan: 2 grows span to 3 visually', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			makeTable([
				{
					id: 'R1',
					cells: [
						{ id: 'A', col: 'c1', text: 'Tall', rowspan: 2 },
						{ id: 'B', col: 'c2', text: 'B' },
						{ id: 'C', col: 'c3', text: 'C' }
					]
				},
				{
					id: 'R2',
					cells: [
						{ id: 'D', col: 'c1', text: '' },
						{ id: 'E', col: 'c2', text: 'E' },
						{ id: 'F', col: 'c3', text: 'F' }
					]
				},
				{
					id: 'R3',
					cells: [
						{ id: 'G', col: 'c1', text: 'G' },
						{ id: 'H', col: 'c2', text: 'H' },
						{ id: 'I', col: 'c3', text: 'I' }
					]
				}
			]),
			paragraph('Z', 'after')
		]);

		const cellA = page.locator('[data-edytor-block="A"]');
		await expect(cellA).toHaveAttribute('data-edytor-table-rowspan', '2');

		// Hover B (row 0, col 1), open row grip menu, and insert row below (index 1, inside rowspan: 2)
		await openGripMenu(page, 'row', 'B');
		await page.locator('[data-testid="table-menu-insert-below"]').click();

		// Span grows to 3 and table now has 4 rows
		await expect(cellA).toHaveAttribute('data-edytor-table-rowspan', '3');
		await expect
			.poll(() => grid(page))
			.toEqual([
				['Tall', 'B', 'C'],
				['', '', ''],
				['', 'E', 'F'],
				['G', 'H', 'I']
			]);

		// Both row 1 col 0 (newly inserted) and row 2 col 0 (D) are covered & hidden
		const coveredCells = page.locator('[data-edytor-block="T"] [data-edytor-table-covered="true"]');
		await expect(coveredCells).toHaveCount(2);
		for (let i = 0; i < 2; i++) {
			expect(await coveredCells.nth(i).boundingBox()).toBeNull();
		}

		// Visually A spans all 3 rows and meets G's top edge cleanly
		const boxA = await blockBox(page, 'A');
		const boxB = await blockBox(page, 'B');
		const boxE = await blockBox(page, 'E');
		const boxG = await blockBox(page, 'G');
		expect(boxA.height).toBeGreaterThanOrEqual(boxB.height + boxE.height + 28);
		expect(Math.abs(boxA.y + boxA.height - boxG.y)).toBeLessThanOrEqual(3);

		issues.assertClean();
	});

	test('column deletion inside colspan: 2 shrinks span cleanly and keeps surviving cells aligned', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			paragraph('P', 'before'),
			makeTable([
				{
					id: 'R1',
					cells: [
						{ id: 'A', col: 'c1', text: 'Wide', colspan: 2 },
						{ id: 'B', col: 'c2', text: '' },
						{ id: 'C', col: 'c3', text: 'C' }
					]
				},
				{
					id: 'R2',
					cells: [
						{ id: 'D', col: 'c1', text: 'D' },
						{ id: 'E', col: 'c2', text: 'E' },
						{ id: 'F', col: 'c3', text: 'F' }
					]
				}
			]),
			paragraph('Z', 'after')
		]);

		const cellA = page.locator('[data-edytor-block="A"]');
		await expect(cellA).toHaveAttribute('data-edytor-table-colspan', '2');
		expect(Math.abs((await blockBox(page, 'A')).width - 240)).toBeLessThanOrEqual(3);

		// Hover E (row 1, col 1), open column grip menu, and delete column 1 (inside colspan: 2)
		await openGripMenu(page, 'column', 'E');
		await page.locator('[data-testid="table-menu-delete-column"]').click();

		// Span shrinks cleanly to 1×1, no covered cells remain, surviving cells stay aligned
		await expect(cellA).not.toHaveAttribute('data-edytor-table-colspan');
		await expect(
			page.locator('[data-edytor-block="T"] [data-edytor-table-covered="true"]')
		).toHaveCount(0);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['Wide', 'C'],
				['D', 'F']
			]);

		const [boxA, boxC, boxD, boxF] = [
			await blockBox(page, 'A'),
			await blockBox(page, 'C'),
			await blockBox(page, 'D'),
			await blockBox(page, 'F')
		];
		expect(Math.abs(boxA.width - 120)).toBeLessThanOrEqual(3);
		expect(Math.abs(boxC.width - 120)).toBeLessThanOrEqual(3);
		expect(Math.abs(boxD.width - 120)).toBeLessThanOrEqual(3);
		expect(Math.abs(boxF.width - 120)).toBeLessThanOrEqual(3);
		expect(Math.abs(boxA.x - boxD.x)).toBeLessThanOrEqual(2);
		expect(Math.abs(boxC.x - boxF.x)).toBeLessThanOrEqual(2);
		expect(boxC.x).toBeGreaterThanOrEqual(boxA.x + boxA.width - 2);

		issues.assertClean();
	});

	test('P1 #2 + P2 #7 + P2 #8 + P2 #10 + P3 #14: expanded text hides split bar, offscreen hides bar, scroll wrapper blocks marquee, Alt+F10 keyboard access, grips hide on merge', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [
			...Array.from({ length: 18 }, (_, i) => paragraph(`top${i}`, `filler line ${i}`)),
			makeTable([
				{
					id: 'R1',
					cells: [
						{ id: 'A', col: 'c1', text: 'HelloWorld', rowspan: 2 },
						{ id: 'B', col: 'c2', text: 'B' },
						{ id: 'C', col: 'c3', text: 'C' }
					]
				},
				{
					id: 'R2',
					cells: [
						{ id: 'D', col: 'c1', text: '' },
						{ id: 'E', col: 'c2', text: 'E' },
						{ id: 'F', col: 'c3', text: 'F' }
					]
				}
			]),
			...Array.from({ length: 24 }, (_, i) => paragraph(`bot${i}`, `bottom line ${i}`))
		]);

		// Scroll table into view
		await page.locator('[data-edytor-block="A"]').scrollIntoViewIfNeeded();

		// P1 #2: double-click word inside merged 120px cell -> formatting toolbar opens, split bar is hidden
		const contentA = page.locator('[data-edytor-block="A"] [data-edytor-content]').first();
		await contentA.dblclick();
		await expect(page.getByRole('toolbar', { name: 'Text formatting' })).toBeVisible();
		await expect(page.locator('[data-testid="table-span-split"]')).toHaveCount(0);

		// Collapse caret inside A -> split bar appears, then scroll table completely offscreen (P2 #7)
		await page.keyboard.press('ArrowRight');
		const splitBtn = page.getByRole('button', { name: 'Split cell' });
		await expect(splitBtn).toBeVisible();

		await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		await expect
			.poll(() =>
				page.evaluate(() => {
					const bar = document.querySelector<HTMLElement>('[data-edytor-table-span-bar]');
					return bar ? getComputedStyle(bar).visibility : 'gone';
				})
			)
			.toBe('hidden');
		await expect(splitBtn).not.toBeVisible();

		// Round-2 P2 #7: while toolbar is clipped hidden on offscreen cell A, clicking a DIFFERENT visible merged cell C must immediately unhide the reused toolbar
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			// Add a second merged table near the bottom so C2 is visible while A is still offscreen
			ed.transact((tx: any) => {
				tx.insert(null, ed.doc.children(null).length, [
					{
						id: 'T2',
						type: 'table',
						data: {
							fullWidth: false,
							columns: [
								{ id: 'x1', width: 120 },
								{ id: 'x2', width: 120 }
							]
						},
						children: [
							{
								id: 'T2R1',
								type: 'tableRow',
								children: [
									{
										id: 'C2',
										type: 'tableCell',
										data: { column: 'x1', colspan: 2 },
										runs: [{ text: 'BottomMerged' }]
									},
									{ id: 'D2', type: 'tableCell', data: { column: 'x2' }, runs: [] }
								]
							}
						]
					}
				]);
			});
		});
		await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		await clickCellEnd(page, 'C2');
		await expect(splitBtn).toBeVisible();
		await expect
			.poll(() =>
				page.evaluate(() => {
					const bar = document.querySelector<HTMLElement>('[data-edytor-table-span-bar]');
					return bar ? getComputedStyle(bar).visibility : 'gone';
				})
			)
			.toBe('visible');

		// Scroll back to A -> split bar visible again; Alt+F10 focuses Split button, Enter splits & restores focus to editor (P2 #10)
		await page.locator('[data-edytor-block="A"]').scrollIntoViewIfNeeded();
		await clickCellEnd(page, 'A');
		await expect(splitBtn).toBeVisible();
		await page.locator('[data-edytor]').focus();
		await page.keyboard.press('Alt+F10');
		await expect(splitBtn).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(page.locator('[data-edytor-block="A"]')).not.toHaveAttribute(
			'data-edytor-table-rowspan'
		);
		expect(
			await page.evaluate(() => document.activeElement === document.querySelector('[data-edytor]'))
		).toBe(true);

		// P2 #8: drag from .v9-table-scroll beside fixed-width table into cell C -> no marquee box
		const scrollBox = (await page.locator('[data-edytor-table-scroll]').first().boundingBox())!;
		const boxC = await blockBox(page, 'C');
		const rightEdgeX = Math.min(scrollBox.x + scrollBox.width - 8, boxC.x + boxC.width + 24);
		if (rightEdgeX > boxC.x + boxC.width + 2) {
			await page.mouse.move(rightEdgeX, boxC.y + boxC.height / 2);
			await page.mouse.down();
			await page.mouse.move(boxC.x + boxC.width / 2, boxC.y + boxC.height / 2, { steps: 4 });
			await expect(page.locator('[data-edytor-marquee]')).toHaveCount(0);
			await page.mouse.up();
		}

		// P3 #14: drag-select B..E (hover ends on E so grips anchor to E), merge -> grips hide immediately (never jump to y=8/x=8)
		const boxB = await blockBox(page, 'B');
		const boxE = await blockBox(page, 'E');
		await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2);
		await page.mouse.down();
		await page.mouse.move(boxE.x + boxE.width / 2, boxE.y + boxE.height / 2, { steps: 5 });
		await page.mouse.up();
		const mergeBtn = page.getByRole('button', { name: 'Merge cells' });
		await expect(mergeBtn).toBeVisible();
		await mergeBtn.click();
		await expect(page.locator('[data-edytor-table-grip="row"]')).toHaveCount(0);
		await expect(page.locator('[data-edytor-table-grip="column"]')).toHaveCount(0);

		issues.assertClean();
	});
});
