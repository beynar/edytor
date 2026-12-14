import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';
import {
	box,
	fit,
	frames,
	grip,
	para,
	reachGrip,
	textBox,
	walk,
	type V9Editor
} from './columnsPaths';

/**
 * Columns mouse gestures in real browsers:
 * - undo & redo after resize and grip drags;
 * - live resize preview with 0 commits until release, Escape mid-drag cancellation, 10% min width;
 * - handle column drag past nested items onto a layout;
 * - Turn into flyout staying inside the viewport for blocks near the bottom.
 *
 * `P "before", C[K1[A "left one", A2 "left two"], K2[B "right"]], Z "after"`.
 */

type Block = { id: string; type: string; data?: { width?: number }; children?: Block[] };

const open = async (page: Page) => {
	await page.goto('/test/dom?scenario=columns&handles=true');
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
};

const openDoc = async (page: Page, children: unknown[]) => {
	await page.goto(
		`/test/dom?scenario=dst&handles=true&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
	await page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));
	await frames(page);
};

const tree = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const name = (b: Block) => (b.type === 'columns' ? 'L' : b.type === 'column' ? 'col' : b.id);
		const walkTree = (blocks: Block[] = []): unknown[] =>
			blocks.map((b) => (b.children?.length ? [name(b), walkTree(b.children)] : name(b)));
		return walkTree(doc.toJSON().children as Block[]);
	});

const weights = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		return ['K1', 'K2'].map((id) => (doc.block(id)?.data?.width as number | undefined) ?? null);
	});

const selected = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		return sel?.kind === 'blocks' ? [...sel.ids].sort() : [];
	});

const indicator = (page: Page) => page.locator('[data-edytor-drop-indicator]');

const gap = async (page: Page) => {
	const [k1, k2, a2] = [await box(page, 'K1'), await box(page, 'K2'), await box(page, 'A2')];
	return { left: k1.x + k1.width, right: k2.x, low: a2.y + a2.height / 2, k1, k2 };
};

const reachStrip = async (page: Page) => {
	const g = await gap(page);
	const a2 = await textBox(page, 'A2');
	const start = { x: a2.x + 20, y: g.low };
	await page.mouse.move(start.x, start.y);
	const at = await walk(page, start, { x: (g.left + g.right) / 2, y: g.low });
	await expect(page.locator('[data-edytor-column-resize]')).toHaveCount(1);
	return at;
};

const LAYOUT = [
	'L',
	[
		['col', ['A', 'A2']],
		['col', ['B']]
	]
];

test.describe('undo and redo right after a mouse gesture', () => {
	test('a resize by the gap, then Mod+Z and Mod+Shift+Z', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor]').focus();
		const at = await reachStrip(page);
		await page.mouse.down();
		await walk(page, at, { x: at.x + 80, y: at.y });
		await page.mouse.up();
		await expect.poll(() => weights(page)).not.toEqual([null, null]);
		const resized = await weights(page);

		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => weights(page)).toEqual([null, null]);
		await page.keyboard.press('ControlOrMeta+Shift+z');
		await expect.poll(() => weights(page)).toEqual(resized);
		issues.assertClean();
	});

	for (const focused of [true, false])
		test(`P dragged below Z by its grip, then Mod+Z and Mod+Shift+Z (focused=${focused})`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await open(page);
			if (focused) await page.locator('[data-edytor]').focus();
			const at = await reachGrip(page, 'P');
			await page.mouse.down();
			const z = await textBox(page, 'Z');
			await walk(page, at, { x: z.x + 8, y: z.y + z.height * 0.85 }, 6);
			await expect(indicator(page)).toHaveAttribute('data-position', 'after');
			await page.mouse.up();
			await expect.poll(() => tree(page)).toEqual([LAYOUT, 'Z', 'P']);
			expect(await selected(page)).toEqual(['P']);

			await page.keyboard.press('ControlOrMeta+z');
			await expect.poll(() => tree(page)).toEqual(['P', LAYOUT, 'Z']);
			await page.keyboard.press('ControlOrMeta+Shift+z');
			await expect.poll(() => tree(page)).toEqual([LAYOUT, 'Z', 'P']);
			await page.keyboard.press('ControlOrMeta+z');
			await expect.poll(() => tree(page)).toEqual(['P', LAYOUT, 'Z']);
			if (!focused) {
				await page.evaluate(() => {
					const input = document.body.appendChild(document.createElement('input'));
					input.focus();
					input.blur();
				});
				await page.keyboard.press('ControlOrMeta+Shift+z');
				await frames(page);
				expect(await tree(page)).toEqual(['P', LAYOUT, 'Z']);
			}
			issues.assertClean();
		});

	test('B dragged out of its column (the layout dissolves), then Mod+Z and Mod+Shift+Z', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor]').focus();
		const at = await reachGrip(page, 'B');
		await page.mouse.down();
		const z = await textBox(page, 'Z');
		await walk(page, at, { x: z.x + 8, y: z.y + z.height * 0.85 }, 6);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await page.mouse.up();
		await expect.poll(() => tree(page)).toEqual(['P', 'A', 'A2', 'Z', 'B']);

		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => tree(page)).toEqual(['P', LAYOUT, 'Z']);
		await page.keyboard.press('ControlOrMeta+Shift+z');
		await expect.poll(() => tree(page)).toEqual(['P', 'A', 'A2', 'Z', 'B']);
		issues.assertClean();
	});
});

test.describe('a live resize', () => {
	const count = (page: Page) =>
		page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
			const w = window as unknown as { __changes: number };
			w.__changes = 0;
			ed.onChange(() => w.__changes++);
		});
	const changes = (page: Page) =>
		page.evaluate(() => (window as unknown as { __changes: number }).__changes);
	const widths = async (page: Page) => [
		(await box(page, 'K1')).width,
		(await box(page, 'K2')).width
	];

	test('both columns follow the pointer; nothing is written until the release, which writes once', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.locator('[data-edytor]').focus();
		const g = await gap(page);
		await count(page);
		const at = await reachStrip(page);
		await page.mouse.down();
		let x = at.x;
		for (const by of [20, 40, 80]) {
			x = (await walk(page, { x, y: at.y }, { x: at.x + by, y: at.y })).x;
			await expect
				.poll(async () => {
					const [w1, w2] = await widths(page);
					return Math.abs(w1! - (g.k1.width + by)) <= 2 && Math.abs(w2! - (g.k2.width - by)) <= 2;
				})
				.toBe(true);
			expect(await weights(page)).toEqual([null, null]);
			expect(await changes(page)).toBe(0);
		}
		x = (await walk(page, { x, y: at.y }, { x: at.x - 30, y: at.y })).x;
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - (g.k1.width - 30)))
			.toBeLessThanOrEqual(2);
		await walk(page, { x, y: at.y }, { x: at.x + 80, y: at.y });
		await page.mouse.up();
		await expect.poll(() => changes(page)).toBe(1);
		const [w1, w2] = (await weights(page)) as number[];
		expect(w1! + w2!).toBeCloseTo(1, 3);
		const [k1, k2] = await widths(page);
		expect(Math.abs(k1! - (g.k1.width + 80))).toBeLessThanOrEqual(2);
		expect(Math.abs(k2! - (g.k2.width - 80))).toBeLessThanOrEqual(2);

		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => weights(page)).toEqual([null, null]);
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - g.k1.width))
			.toBeLessThanOrEqual(2);
		issues.assertClean();
	});

	test('Escape mid-drag puts the widths back and writes nothing', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const g = await gap(page);
		await count(page);
		const at = await reachStrip(page);
		await page.mouse.down();
		await walk(page, at, { x: at.x + 60, y: at.y });
		await expect
			.poll(async () => Math.abs((await widths(page))[0]! - (g.k1.width + 60)))
			.toBeLessThanOrEqual(2);
		await page.keyboard.press('Escape');
		await expect
			.poll(async () => {
				const [w1, w2] = await widths(page);
				return Math.abs(w1! - g.k1.width) <= 2 && Math.abs(w2! - g.k2.width) <= 2;
			})
			.toBe(true);
		await walk(page, { x: at.x + 60, y: at.y }, { x: at.x + 90, y: at.y });
		await page.mouse.up();
		expect(await weights(page)).toEqual([null, null]);
		expect(await changes(page)).toBe(0);
		issues.assertClean();
	});

	test('the live widths stop at the minimum (10% of the columns width)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const g = await gap(page);
		const totalColW = g.k1.width + g.k2.width;
		const at = await reachStrip(page);
		await page.mouse.down();
		await walk(page, at, { x: at.x + 400, y: at.y }, 8);
		await expect
			.poll(async () => Math.abs((await box(page, 'K2')).width - totalColW * 0.1))
			.toBeLessThanOrEqual(2);
		await page.mouse.up();
		await expect
			.poll(async () => Math.abs((await box(page, 'K2')).width - totalColW * 0.1))
			.toBeLessThanOrEqual(2);
		issues.assertClean();
	});

	test('a resize from the band at B’s row', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const g = await gap(page);
		const b = await box(page, 'B');
		const row = b.y + b.height / 2;
		const a = await textBox(page, 'A');
		const at = await walk(page, { x: a.x + 30, y: row }, { x: (g.left + g.right) / 2, y: row });
		await page.mouse.down();
		await walk(page, at, { x: at.x - 60, y: row });
		await page.mouse.up();
		await expect
			.poll(async () => Math.abs((await box(page, 'K1')).width - (g.k1.width - 60)))
			.toBeLessThanOrEqual(2);
		issues.assertClean();
	});
});

test.describe('the handle column reorders past nested list items to the layout', () => {
	const MIXED = [
		para('P1', 'first paragraph'),
		{
			id: 'L1',
			type: 'bullet',
			content: [{ text: 'list one' }],
			children: [{ id: 'L1a', type: 'bullet', content: [{ text: 'nested item' }] }]
		},
		{
			id: 'C',
			type: 'columns',
			children: [
				{ id: 'K1', type: 'column', children: [para('A', 'col a')] },
				{ id: 'K2', type: 'column', children: [para('B', 'col b')] }
			]
		},
		para('Z', 'last paragraph')
	];

	const shown = (page: Page) =>
		page.evaluate(() => {
			const bar = document.querySelector<HTMLElement>('[data-edytor-drop-indicator]');
			return bar ? `${bar.dataset.position} ${bar.dataset.edytorDropTarget}` : null;
		});

	test('P1 down the handle column past a nested list item to the layout', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDoc(page, MIXED);
		const at = await reachGrip(page, 'P1');
		const x = (await textBox(page, 'P1')).x - 12;
		await page.mouse.down();
		await walk(page, at, { x, y: at.y + 12 });
		const [l1, c] = [await box(page, 'L1'), await box(page, 'C')];
		const seen: Array<[number, string | null]> = [];
		for (let y = at.y + 12; y <= c.y + c.height * 0.75; y += 4) {
			await page.mouse.move(x, y);
			seen.push([Math.round(y - l1.y), await shown(page)]);
		}
		const overLayout = seen.filter(([dy]) => dy + l1.y > c.y + 4).map(([, s]) => s);
		expect(overLayout.length).toBeGreaterThan(0);
		expect(overLayout.filter((s) => !/^(before|after) A$/.test(s ?? ''))).toEqual([]);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				['L1', ['L1a']],
				[
					'L',
					[
						['col', ['A', 'P1']],
						['col', ['B']]
					]
				],
				'Z'
			]);
		issues.assertClean();
	});
});

test.describe('Turn into flyout viewport clamping', () => {
	for (const [width, height] of [
		[1280, 720],
		[1024, 640]
	])
		for (const id of ['page-column-right-text', 'page-end'])
			test(`the Turn into flyout of ${id} low in a ${width}×${height} viewport ends inside it`, async ({
				page
			}) => {
				const issues = trackPageIssues(page);
				await page.setViewportSize({ width, height });
				await page.goto(`/?doc=round3-${Date.now()}-${Math.random().toString(36).slice(2)}`);
				await waitForEditorReady(page);
				await page
					.locator(`[data-edytor-block="${id}"]`)
					.evaluate((node) => node.scrollIntoView({ block: 'end' }));
				await frames(page);
				await reachGrip(page, id, 6);
				await page.mouse.down();
				await page.mouse.up();
				await expect(page.getByRole('menu', { name: 'Block actions' })).toBeVisible();
				const turn = (await page.getByTestId('block-menu-turnInto').boundingBox())!;
				const g = (await grip(page, id).boundingBox())!;
				await walk(
					page,
					{ x: g.x + g.width / 2, y: g.y + g.height / 2 },
					{ x: turn.x + 20, y: turn.y + turn.height / 2 },
					6
				);
				const flyout = page.getByRole('menu', { name: 'Turn into' });
				await expect(flyout).toBeVisible();
				await page.waitForTimeout(200);
				await frames(page);
				const b = (await flyout.boundingBox())!;
				expect(b.y).toBeGreaterThanOrEqual(0);
				expect(b.y + b.height).toBeLessThanOrEqual(height);
				issues.assertClean();
			});
});
