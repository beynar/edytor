import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Columns E2E parity tests in v9:
 * - Mod+A progressive selection and Backspace deletion across columns;
 * - resize band hover/drag affordance and floating handle in column 2's gap;
 * - slash commands `/col2` and `/col3`;
 * - beside drop inside an open toggle;
 * - beside zones in the left/right page margins (for root blocks and column 1).
 *
 * `P "before", C[K1[A "left one", A2 "left two"], K2[B "right"]], Z "after"`.
 */

type Block = { id: string; type: string; children?: Block[] };
type V9Editor = {
	doc: {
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
};

const fit = async (page: Page, width = 800) => {
	await page.getByTestId('editor-shell').evaluate((shell, px) => {
		shell.style.width = `${px}px`;
		shell.style.maxWidth = `${px}px`;
	}, width);
	await page.evaluate(
		() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
	);
};

const open = async (page: Page, query = '') => {
	await page.goto(`/test/dom?scenario=columns&handles=true${query}`);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
};

const openDoc = async (page: Page, children: unknown[]) => {
	await page.goto(
		`/test/dom?scenario=dst&handles=true&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
};

const para = (id: string, text: string, children?: unknown[]) => ({
	id,
	type: 'paragraph',
	content: [{ text }],
	...(children && { children })
});

const box = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"]`).first().boundingBox())!;

const KNOWN = ['P', 'C', 'K1', 'K2', 'A', 'A2', 'B', 'Z'];

const shape = (page: Page) =>
	page.evaluate((known) => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const name = (id: string) => (known.includes(id) ? id : 'NEW');
		const walk = (blocks: Block[] = []): unknown[] =>
			blocks.map((b) => (b.children?.length ? [name(b.id), walk(b.children)] : name(b.id)));
		return walk(doc.toJSON().children);
	}, KNOWN);

const tree = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const name = (b: Block) => (b.type === 'columns' ? 'L' : b.type === 'column' ? 'col' : b.id);
		const walk = (blocks: Block[] = []): unknown[] =>
			blocks.map((b) => (b.children?.length ? [name(b), walk(b.children)] : name(b)));
		return walk(doc.toJSON().children);
	});

const selected = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		return sel?.kind === 'blocks' ? [...sel.ids].sort() : [];
	});

const caretBlock = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		return sel?.kind === 'range' ? sel.focus.block : null;
	});

const clickAt = async (page: Page, id: string, edge: 'start' | 'end') => {
	const text = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();
	const rect = (await text.boundingBox())!;
	await page.mouse.click(
		edge === 'start' ? rect.x + 1 : rect.x + rect.width - 1,
		rect.y + rect.height / 2
	);
	await page.keyboard.press(edge === 'start' ? 'Home' : 'End');
	await expect.poll(() => caretBlock(page)).toBe(id);
};

/** Mod+A twice in `id`: its block selected. */
const selectBlock = async (page: Page, id: string) => {
	await clickAt(page, id, 'end');
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.press('ControlOrMeta+a');
	await expect.poll(() => selected(page)).toEqual([id]);
};

const dragTo = async (page: Page, id: string, to: { x: number; y: number }) => {
	await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().hover();
	const grip = page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);
	await expect(grip).toBeVisible();
	const g = (await grip.boundingBox())!;
	await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
	await page.mouse.down();
	await page.mouse.move(to.x, to.y, { steps: 12 });
};

const dragAlong = async (page: Page, id: string, path: { x: number; y: number }[]) => {
	await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().hover();
	const grip = page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);
	await expect(grip).toBeVisible();
	const g = (await grip.boundingBox())!;
	await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
	await page.mouse.down();
	for (const to of path) {
		await page.mouse.move(to.x, to.y, { steps: 8 });
	}
};

const indicator = (page: Page) => page.locator('[data-edytor-drop-indicator]');

const LAYOUT = [
	'C',
	[
		['K1', ['A', 'A2']],
		['K2', ['B']]
	]
];

test.describe('columns: Mod+A selection and Backspace deletion', () => {
	test('Mod+A climbs from block to layout and Backspace deletes the selected block, dissolving empty layout; undo restores', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await selectBlock(page, 'B');
		// Deleting B (column 2's only block) dissolves the layout; undo restores it.
		await page.keyboard.press('Backspace');
		await expect.poll(() => shape(page)).toEqual(['P', 'A', 'A2', 'Z']);
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => shape(page)).toEqual(['P', LAYOUT, 'Z']);
		issues.assertClean();
	});

	test('Mod+A from a selected column block climbs to the whole layout', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await selectBlock(page, 'B');
		await page.keyboard.press('ControlOrMeta+a');
		await expect.poll(() => selected(page)).toEqual(['A', 'A2', 'B', 'C', 'K1', 'K2']);
		issues.assertClean();
	});

	test("ArrowDown over a selected block steps over the column wrapper onto the next column's block", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await selectBlock(page, 'A2');
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => caretBlock(page)).toBe('B');
		issues.assertClean();
	});
});

test.describe('columns: the resize affordance', () => {
	const strip = (page: Page) => page.locator('[data-edytor-column-resize]');
	const guideVisible = (page: Page) =>
		strip(page).evaluate((node) => parseFloat(getComputedStyle(node, '::after').opacity) > 0);
	const hit = (page: Page, x: number, y: number) =>
		page.evaluate(
			([px, py]) => {
				const at = document.elementFromPoint(px!, py!);
				return at?.closest('[data-edytor-column-resize]')
					? 'strip'
					: at?.closest('[data-edytor-block-handle-host]')
						? 'handle'
						: (at?.closest('[data-edytor-block]')?.getAttribute('data-edytor-block') ?? null);
			},
			[x, y]
		);

	test('the band, centered in the gap, shows a guide on hover and resizes on drag', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		const [k1, k2, a2] = [await box(page, 'K1'), await box(page, 'K2'), await box(page, 'A2')];
		const mid = (k1.x + k1.width + k2.x) / 2;

		await page.mouse.move(a2.x + 10, a2.y + a2.height / 2);
		await expect(strip(page)).toHaveCount(1);
		await expect(strip(page)).toBeVisible();
		const s = (await strip(page).boundingBox())!;
		expect(Math.abs(s.x + s.width / 2 - mid)).toBeLessThanOrEqual(2);
		expect(await hit(page, mid, a2.y + a2.height / 2)).toBe('strip');
		expect(await guideVisible(page)).toBe(false);

		await page.mouse.move(mid, a2.y + a2.height / 2);
		await expect.poll(() => guideVisible(page)).toBe(true);
		expect(await strip(page).evaluate((node) => getComputedStyle(node).cursor)).toBe('col-resize');

		await page.mouse.down();
		await page.mouse.move(mid + 40, a2.y + a2.height / 2, { steps: 5 });
		await expect(strip(page)).toHaveAttribute('data-dragging', 'true');
		await page.mouse.up();
		await expect(strip(page)).not.toHaveAttribute('data-dragging', 'true');
		issues.assertClean();
	});

	test("a hovered column 2 block's handle sits in the gap and takes the pointer", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor-block="B"] [data-edytor-content]').first().hover();
		const grip = page.locator('[data-testid="block-handle"][data-block-id="B"]');
		await expect(grip).toBeVisible();
		const [g, k1, k2] = [(await grip.boundingBox())!, await box(page, 'K1'), await box(page, 'K2')];
		expect(g.x).toBeGreaterThanOrEqual(k1.x + k1.width - 2);
		expect(g.x + g.width).toBeLessThanOrEqual(k2.x + 2);
		expect(await hit(page, g.x + g.width / 2, g.y + g.height / 2)).toBe('handle');
		issues.assertClean();
	});
});

test.describe('columns: slash commands', () => {
	for (const [downSteps, n] of [
		[0, 2],
		[1, 3]
	] as const)
		test(`/columns then Enter inserts ${n} columns`, async ({ page }) => {
			const issues = trackPageIssues(page);
			await open(page);
			await clickAt(page, 'Z', 'end');
			await page.keyboard.press('Enter');
			await page.keyboard.type('/columns');
			await expect(page.locator('[data-testid="slash-menu-item"]')).toHaveText([
				'2 columns',
				'3 columns'
			]);
			for (let i = 0; i < downSteps; i++) await page.keyboard.press('ArrowDown');
			await page.keyboard.press('Enter');
			await expect(page.locator('[data-edytor-columns]')).toHaveCount(2);
			await expect(
				page.locator('[data-edytor-columns]').nth(1).locator('[data-edytor-column]')
			).toHaveCount(n);
			issues.assertClean();
		});
});

test.describe('columns: beside a block inside a toggle', () => {
	test("dropped on a toggle child's right edge: the layout is made inside the toggle", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, [
			{
				id: 'T',
				type: 'toggle',
				data: { open: true },
				content: [{ text: 'toggle' }],
				children: [para('T1', 'inside one'), para('T2', 'inside two')]
			},
			para('Z', 'after')
		]);
		await expect(
			page.locator('[data-edytor-block="T1"] [data-edytor-content]').first()
		).toBeVisible();
		const t1 = await box(page, 'T1');
		await dragTo(page, 'Z', { x: t1.x + t1.width - 12, y: t1.y + Math.min(t1.height, 28) / 2 });
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		const bar = (await indicator(page).boundingBox())!;
		expect(Math.abs(bar.y - t1.y)).toBeLessThanOrEqual(4);
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				[
					'T',
					[
						[
							'L',
							[
								['col', ['T1']],
								['col', ['Z']]
							]
						],
						'T2'
					]
				]
			]);
		issues.assertClean();
	});
});

test.describe('columns: beside zones in the page margins', () => {
	const pageMargin = (page: Page) =>
		page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));

	test('the page margin past the handle column, entered from outside the row, within its height: left of it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await pageMargin(page);
		const [p, z] = [await box(page, 'P'), await box(page, 'Z')];
		await dragAlong(page, 'Z', [
			{ x: p.x - 70, y: z.y + z.height + 30 },
			{ x: p.x - 70, y: p.y + p.height / 2 }
		]);
		await expect(indicator(page)).toHaveAttribute('data-position', 'left');
		await expect
			.poll(async () => Math.abs(((await indicator(page).boundingBox())?.y ?? Infinity) - p.y))
			.toBeLessThanOrEqual(4);
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				[
					'L',
					[
						['col', ['Z']],
						['col', ['P']]
					]
				],
				[
					'L',
					[
						['col', ['A', 'A2']],
						['col', ['B']]
					]
				]
			]);
		issues.assertClean();
	});

	test('the margin right of a row, past the editor’s edge, within its height: right of it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		const z = await box(page, 'Z');
		await dragAlong(page, 'P', [
			{ x: z.x + z.width + 60, y: z.y + z.height + 40 },
			{ x: z.x + z.width + 60, y: z.y + z.height / 2 }
		]);
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		await expect
			.poll(async () => Math.abs(((await indicator(page).boundingBox())?.y ?? Infinity) - z.y))
			.toBeLessThanOrEqual(4);
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				[
					'L',
					[
						['col', ['A', 'A2']],
						['col', ['B']]
					]
				],
				[
					'L',
					[
						['col', ['Z']],
						['col', ['P']]
					]
				]
			]);
		issues.assertClean();
	});

	test('in the page margin beside column 1’s block: a new first column', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await pageMargin(page);
		const [a, c, z] = [await box(page, 'A'), await box(page, 'C'), await box(page, 'Z')];
		await dragAlong(page, 'Z', [
			{ x: a.x - 70, y: z.y + z.height + 30 },
			{ x: a.x - 70, y: a.y + a.height / 2 }
		]);
		await expect(indicator(page)).toHaveAttribute('data-position', 'left');
		await expect
			.poll(async () => Math.abs(((await indicator(page).boundingBox())?.y ?? Infinity) - c.y))
			.toBeLessThanOrEqual(4);
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				'P',
				[
					'L',
					[
						['col', ['Z']],
						['col', ['A', 'A2']],
						['col', ['B']]
					]
				]
			]);
		issues.assertClean();
	});
});
