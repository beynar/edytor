import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Columns by drag and drop, and their resize, in real browsers (`dnd.ts`, `columns.ts`):
 * - dragging a block to the right or left beside band creates or extends a columns layout;
 * - dragging into the gap between two columns adds a column between them;
 * - dragging a column's only block out dissolves the source layout;
 * - a stacked layout (<480px) or dragging a layout offers no beside band;
 * - dragging `[data-edytor-column-resize]` resizes live, writes on release only,
 *   respects the 10% minimum width, and hides when readonly or stacked.
 *
 * `P "before", C[K1[A "left one", A2 "left two"], K2[B "right"]], Z "after"`.
 */

type Block = { id: string; type: string; data?: { width?: number }; children?: Block[] };
type V9Editor = {
	doc: {
		block: (id: string) => { type: string; data?: Record<string, unknown> } | undefined;
		toJSON: () => { children: Block[] };
	};
	selection:
		| {
				kind: 'range';
				anchor: { block: string; offset: number };
				focus: { block: string; offset: number };
		  }
		| { kind: 'blocks'; ids: readonly string[] }
		| null;
	setSelection: (sel: unknown) => void;
};

const fit = (page: Page, width = 800) =>
	page.getByTestId('editor-shell').evaluate((shell, px) => {
		shell.style.width = `${px}px`;
		shell.style.maxWidth = `${px}px`;
	}, width);

const pageMargin = (page: Page) =>
	page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));

const open = async (page: Page, query = '') => {
	await page.goto(`/test/dom?scenario=columns&handles=true${query}`);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
};

const box = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"]`).first().boundingBox())!;

/** The displayed tree: a layout or a column as its kind, any other block as its id. */
const shape = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const walk = (blocks: Block[] = []): unknown[] =>
			blocks.map((b) => {
				const name = b.type === 'columns' || b.type === 'column' ? b.type : b.id;
				return b.children?.length ? [name, walk(b.children)] : name;
			});
		return walk(doc.toJSON().children);
	});

const selectedIds = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		return sel?.kind === 'blocks' ? [...sel.ids] : [];
	});

const caret = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		if (sel?.kind !== 'range') return { block: null, offset: 0, collapsed: false };
		return {
			block: sel.focus.block,
			offset: sel.focus.offset,
			collapsed: sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset
		};
	});

const LAYOUT = [
	'columns',
	[
		['column', ['A', 'A2']],
		['column', ['B']]
	]
];

const indicator = (page: Page) => page.locator('[data-edytor-drop-indicator]');

/** Hover `id`'s content, press its grip, and drag to `to` (button stays down). */
const dragTo = async (page: Page, id: string, to: { x: number; y: number }) => {
	await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().hover();
	const grip = page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);
	await expect(grip).toBeVisible();
	const g = (await grip.boundingBox())!;
	await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 12 });
};

const moveTo = async (page: Page, to: { x: number; y: number }) => {
	await page.mouse.move(to.x, to.y, { steps: 6 });
};

/** Over a block's right band: 12px in from its right edge, its first row's middle. */
const rightOf = async (page: Page, id: string) => {
	const b = await box(page, id);
	return { x: b.x + b.width - 12, y: b.y + Math.min(b.height, 28) / 2 };
};

/** The indicator as a vertical bar: its box. */
const verticalBar = async (page: Page) => {
	const bar = (await indicator(page).boundingBox())!;
	expect(Math.round(bar.width)).toBe(4);
	expect(bar.height).toBeGreaterThan(bar.width);
	return bar;
};

test.describe('columns by drag and drop', () => {
	test("a root block dropped on another's right edge: a new two-column layout, in order; one undo restores it", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').click();
		await page.keyboard.press('End');
		const before = await caret(page);
		expect(before.block).toBe('A');

		await dragTo(page, 'Z', await rightOf(page, 'P'));
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		const [bar, p] = [await verticalBar(page), await box(page, 'P')];
		expect(Math.abs(bar.x + bar.width / 2 - (p.x + p.width))).toBeLessThanOrEqual(2);
		expect(Math.abs(bar.y - p.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(bar.height - p.height)).toBeLessThanOrEqual(2);
		await page.mouse.up();

		await expect
			.poll(() => shape(page))
			.toEqual([
				[
					'columns',
					[
						['column', ['P']],
						['column', ['Z']]
					]
				],
				LAYOUT
			]);
		expect(await selectedIds(page)).toEqual(['Z']);
		// Side by side.
		const [np, nz] = [await box(page, 'P'), await box(page, 'Z')];
		expect(Math.abs(np.y - nz.y)).toBeLessThanOrEqual(1);
		expect(nz.x).toBeGreaterThan(np.x + np.width);

		await page.locator('[data-edytor]').focus();
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => shape(page)).toEqual(['P', LAYOUT, 'Z']);
		issues.assertClean();
	});

	test('the same from the left edge: the dragged block first', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await pageMargin(page);
		const p = await box(page, 'P');
		const mid = p.y + Math.min(p.height, 28) / 2;
		await dragTo(page, 'Z', { x: p.x + p.width / 2, y: mid });
		await moveTo(page, { x: p.x - 70, y: mid });
		await expect(indicator(page)).toHaveAttribute('data-position', 'left');
		const bar = await verticalBar(page);
		expect(Math.abs(bar.x + bar.width / 2 - p.x)).toBeLessThanOrEqual(2);
		await page.mouse.up();
		await expect
			.poll(() => shape(page))
			.toEqual([
				[
					'columns',
					[
						['column', ['Z']],
						['column', ['P']]
					]
				],
				LAYOUT
			]);
		issues.assertClean();
	});

	test("beside a column's block: a new column next to that column, the bar spanning the layout", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await dragTo(page, 'Z', await rightOf(page, 'B'));
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		const [bar, c] = [await verticalBar(page), await box(page, 'C')];
		expect(Math.abs(bar.y - c.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(bar.height - c.height)).toBeLessThanOrEqual(2);
		expect(Math.abs(bar.x + bar.width / 2 - (c.x + c.width))).toBeLessThanOrEqual(2);
		await page.mouse.up();
		await expect
			.poll(() => shape(page))
			.toEqual([
				'P',
				[
					'columns',
					[
						['column', ['A', 'A2']],
						['column', ['B']],
						['column', ['Z']]
					]
				]
			]);
		issues.assertClean();
	});

	test('the gap between two columns: a new column between them', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const [k1, k2, b] = [await box(page, 'K1'), await box(page, 'K2'), await box(page, 'B')];
		const gap = { x: (k1.x + k1.width + k2.x) / 2, y: b.y + b.height / 2 };
		await dragTo(page, 'Z', gap);
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		const bar = await verticalBar(page);
		expect(Math.abs(bar.x + bar.width / 2 - gap.x)).toBeLessThanOrEqual(2);
		await page.mouse.up();
		await expect
			.poll(() => shape(page))
			.toEqual([
				'P',
				[
					'columns',
					[
						['column', ['A', 'A2']],
						['column', ['Z']],
						['column', ['B']]
					]
				]
			]);
		issues.assertClean();
	});

	test("a column's only block dragged beside a root block: the layout it leaves dissolves", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await dragTo(page, 'B', await rightOf(page, 'Z'));
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		await page.mouse.up();
		await expect
			.poll(() => shape(page))
			.toEqual([
				'P',
				'A',
				'A2',
				[
					'columns',
					[
						['column', ['Z']],
						['column', ['B']]
					]
				]
			]);
		issues.assertClean();
	});

	test('dragging a selected layout never offers a beside band (no nested layout in a column)', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['C', 'K1', 'A', 'A2', 'K2', 'B'] });
		});
		const z = await box(page, 'Z');
		await dragTo(page, 'B', { x: z.x + z.width - 12, y: z.y + z.height * 0.75 });
		// Cannot place a columns layout beside Z; falls back to after/before/inside (never right/left).
		await expect(indicator(page)).toHaveAttribute('data-position', /before|after|inside/);
		await page.mouse.up();
		await expect
			.poll(async () => JSON.stringify(await shape(page)).match(/"columns"/g)?.length ?? 0)
			.toBe(1);
		issues.assertClean();
	});

	test('a stacked layout (under 480px) offers no beside band', async ({ page }) => {
		await open(page);
		await fit(page, 400);
		await dragTo(page, 'Z', await rightOf(page, 'P'));
		await expect(indicator(page)).toHaveAttribute('data-position', /before|after|inside/);
		await page.mouse.up();
		await expect.poll(async () => JSON.stringify(await shape(page))).not.toMatch(/^\["P",/);
		expect(JSON.stringify(await shape(page)).match(/"columns"/g)).toHaveLength(1);
	});
});

test.describe('resizing columns', () => {
	const strip = (page: Page) => page.locator('[data-edytor-column-resize]');
	const weights = (page: Page) =>
		page.evaluate(() => {
			const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
			return ['K1', 'K2'].map((id) => (doc.block(id)?.data?.width as number | undefined) ?? null);
		});

	test('dragging the strip resizes live, writes on release only, keeping the sum; one undo restores; the minimum width holds', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').click();
		await expect(strip(page)).toHaveCount(1);
		const s = (await strip(page).boundingBox())!;
		const [k1, k2] = [await box(page, 'K1'), await box(page, 'K2')];
		const bandMid = (k1.x + k1.width + k2.x) / 2;
		expect(Math.abs(s.x + s.width / 2 - bandMid)).toBeLessThanOrEqual(2);
		expect(await strip(page).evaluate((node) => getComputedStyle(node).cursor)).toBe('col-resize');

		const at = { x: s.x + s.width / 2, y: s.y + s.height / 2 };
		await page.mouse.move(at.x, at.y);
		await page.mouse.down();
		await page.mouse.move(at.x + 100, at.y, { steps: 10 });
		await expect(strip(page)).toHaveAttribute('data-dragging', 'true');
		// Nothing written while dragging; both columns preview live.
		expect(await weights(page)).toEqual([null, null]);
		await expect
			.poll(async () => Math.abs((await box(page, 'K1')).width - (k1.width + 100)))
			.toBeLessThanOrEqual(2);
		await page.mouse.up();
		await expect(strip(page)).not.toHaveAttribute('data-dragging', 'true');
		await expect
			.poll(async () => Math.abs((await box(page, 'K1')).width - (k1.width + 100)))
			.toBeLessThanOrEqual(2);

		const [w1, w2] = (await weights(page)) as number[];
		expect(w1! + w2!).toBeCloseTo(1, 3);
		expect(Math.abs((await box(page, 'K2')).width - (k2.width - 100))).toBeLessThanOrEqual(2);

		await page.locator('[data-edytor]').focus();
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => weights(page)).toEqual([null, null]);
		await expect
			.poll(async () => Math.abs((await box(page, 'K1')).width - k1.width))
			.toBeLessThanOrEqual(2);

		// Drag past column 2's minimum: stops at 10% of the two columns' combined width.
		const totalColW = k1.width + k2.width;
		const again = (await strip(page).boundingBox())!;
		await page.mouse.move(again.x + again.width / 2, again.y + again.height / 2);
		await page.mouse.down();
		await page.mouse.move(again.x + 350, again.y + again.height / 2, { steps: 10 });
		await page.mouse.up();
		await expect
			.poll(async () => Math.abs((await box(page, 'K2')).width - totalColW * 0.1))
			.toBeLessThanOrEqual(2);
		issues.assertClean();
	});

	test('no strip when readonly', async ({ page }) => {
		await open(page, '&readonly=true');
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').hover();
		await page.waitForTimeout(100);
		await expect(strip(page)).toHaveCount(0);
	});

	test('no strip when the layout stacks', async ({ page }) => {
		await open(page);
		await fit(page, 400);
		await page.locator('[data-edytor-block="A"] [data-edytor-content]').hover();
		await page.waitForTimeout(100);
		await expect(strip(page)).toHaveCount(0);
	});
});
