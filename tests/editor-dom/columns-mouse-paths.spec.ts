import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';
import {
	box,
	fit,
	frames,
	grip,
	hitAt,
	reachGrip,
	walk,
	type V9Editor
} from './columnsPaths';

/**
 * Columns & demo handles with a person's mouse paths:
 * - walking from block text to its floating grip keeps the handle reachable and clickable;
 * - dragging blocks out of column 1 / column 2 / whole selected layout;
 * - demo page grip hover/click, dragging down the handle column, beside bands along mouse paths,
 *   and Turn into flyout accessibility in a 1280×720 viewport.
 *
 * `P "before", C[K1[A "left one", A2 "left two"], K2[B "right"]], Z "after"`.
 */

type Node = { id: string; type: string; children?: Node[] };

const open = async (page: Page) => {
	await page.goto('/test/dom?scenario=columns&handles=true');
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
};

const openDemo = async (page: Page) => {
	await page.goto(`/?doc=mouse-paths-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	await waitForEditorReady(page);
	await expect(page.locator('[data-edytor-block="page-column-right-text"]')).toBeVisible();
};

const tree = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const name = (b: Node) => (b.type === 'columns' ? 'L' : b.type === 'column' ? 'col' : b.id);
		const walkTree = (blocks: Node[] = []): unknown[] =>
			blocks.map((b) => (b.children?.length ? [name(b), walkTree(b.children)] : name(b)));
		return walkTree(doc.toJSON().children as Node[]);
	});

/** The demo's root blocks, in order, a layout as `L`. */
const demoRoots = (page: Page) =>
	page.evaluate(() =>
		Array.from(
			document.querySelectorAll<HTMLElement>('[contenteditable="true"] > [data-edytor-block]')
		).map((block) =>
			block.dataset.edytorType === 'columns' ? 'L' : (block.dataset.edytorBlock ?? '')
		)
	);

const selected = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection;
		return sel?.kind === 'blocks' ? [...sel.ids].sort() : [];
	});

const indicator = (page: Page) => page.locator('[data-edytor-drop-indicator]');
const shownPosition = (page: Page) =>
	page.evaluate(
		() =>
			document.querySelector<HTMLElement>('[data-edytor-drop-indicator]')?.dataset.position ?? null
	);

test.describe('columns: a handle is reached by a person’s mouse path', () => {
	for (const id of ['A', 'A2', 'B', 'P', 'Z'])
		test(`from ${id}’s text to its grip, the handle stays and takes the pointer`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await open(page);
			const at = await reachGrip(page, id, 4);
			expect(await hitAt(page, at.x, at.y)).toBe(`handle:${id}`);
			await expect(grip(page, id)).toBeVisible();
			await page.mouse.down();
			await page.mouse.up();
			await expect.poll(() => selected(page)).toEqual([id]);
			expect(await tree(page)).toEqual([
				'P',
				[
					'L',
					[
						['col', ['A', 'A2']],
						['col', ['B']]
					]
				],
				'Z'
			]);
			issues.assertClean();
		});

	test('a block dragged out of column 1 by its grip, reached along the path', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await reachGrip(page, 'A2', 3);
		await page.mouse.down();
		const z = (await page.locator('[data-edytor-block="Z"] [data-edytor-content]').boundingBox())!;
		await page.mouse.move(z.x + 10, z.y + z.height - 3, { steps: 16 });
		await frames(page);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				'P',
				[
					'L',
					[
						['col', ['A']],
						['col', ['B']]
					]
				],
				'Z',
				'A2'
			]);
		issues.assertClean();
	});

	test('a block dragged out of column 2 by its grip in the gap', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await reachGrip(page, 'B', 3);
		await page.mouse.down();
		const z = (await page.locator('[data-edytor-block="Z"] [data-edytor-content]').boundingBox())!;
		await page.mouse.move(z.x + 10, z.y + z.height - 3, { steps: 16 });
		await frames(page);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await page.mouse.up();
		await expect.poll(() => tree(page)).toEqual(['P', 'A', 'A2', 'Z', 'B']);
		issues.assertClean();
	});

	test('a selected layout dragged by a column block’s grip moves whole', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.evaluate(() => {
			const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['C', 'K1', 'A', 'A2', 'K2', 'B'] });
		});
		await reachGrip(page, 'B', 3);
		await page.mouse.down();
		const z = (await page.locator('[data-edytor-block="Z"] [data-edytor-content]').boundingBox())!;
		await page.mouse.move(z.x + 10, z.y + z.height - 3, { steps: 16 });
		await frames(page);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				'P',
				'Z',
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
});

test.describe('the demo: a handle is reached by a person’s mouse path', () => {
	for (const id of ['page-column-left-text', 'page-column-right-text', 'page-quote'])
		for (const step of [3, 8])
			test(`${id}, ${step}px steps: its grip opens the block menu`, async ({ page }) => {
				const issues = trackPageIssues(page);
				await openDemo(page);
				await page
					.locator(`[data-edytor-block="${id}"]`)
					.evaluate((node) => node.scrollIntoView({ block: 'center' }));
				await frames(page);
				const at = await reachGrip(page, id, step);
				expect(await hitAt(page, at.x, at.y)).toBe(`handle:${id}`);
				await page.mouse.down();
				await page.mouse.up();
				await expect(page.locator('[data-edytor-block-menu]')).toHaveCount(1);
				issues.assertClean();
			});
});

test.describe('the demo: a drag straight down the handle column reorders', () => {
	test('task-one down the grip column to bullet-two’s lower half: after it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openDemo(page);
		await page
			.locator('[data-edytor-block="page-task-one"]')
			.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await frames(page);
		const before = await demoRoots(page);
		const at = await reachGrip(page, 'page-task-one', 4);
		await page.mouse.down();
		const target = (await page.locator('[data-edytor-block="page-bullet-two"]').boundingBox())!;
		const seen: Array<string | null> = [];
		for (let y = at.y + 6; y <= target.y + target.height - 3; y += 6) {
			await page.mouse.move(at.x, y);
			seen.push(await shownPosition(page));
		}
		await page.mouse.move(at.x, target.y + target.height - 3);
		await frames(page);
		expect(seen.filter((position) => position === 'left' || position === 'right')).toEqual([]);
		await expect(indicator(page)).toHaveAttribute('data-position', 'after');
		await expect
			.poll(async () => {
				const bar = (await indicator(page).boundingBox())!;
				return Math.abs(bar.y + bar.height / 2 - (target.y + target.height));
			})
			.toBeLessThanOrEqual(4);
		await page.mouse.up();
		const expected = before.filter((id) => id !== 'page-task-one');
		expected.splice(expected.indexOf('page-bullet-two') + 1, 0, 'page-task-one');
		await expect.poll(() => demoRoots(page)).toEqual(expected);
		issues.assertClean();
	});
});

test.describe('columns: every beside band along a person’s path', () => {
	const pageMargin = (page: Page) =>
		page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));

	test('up the handle column to P, then out past it into the page margin: left of P', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await pageMargin(page);
		const at = await reachGrip(page, 'Z', 4);
		await page.mouse.down();
		const p = await box(page, 'P');
		const row = p.y + Math.min(p.height, 24) / 2;
		await walk(page, at, { x: at.x, y: row }, 6);
		expect(await shownPosition(page)).toMatch(/^(before|after)$/);
		await walk(page, { x: at.x, y: row }, { x: p.x - 70, y: row }, 6);
		await expect(indicator(page)).toHaveAttribute('data-position', 'left');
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

	test('along P’s row out past the editor’s right edge: right of P', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const at = await reachGrip(page, 'Z', 4);
		await page.mouse.down();
		const [p, z] = [await box(page, 'P'), await box(page, 'Z')];
		const row = p.y + Math.min(p.height, 24) / 2;
		const inside = await walk(page, at, { x: z.x + 40, y: row }, 6);
		await walk(page, inside, { x: p.x + p.width + 40, y: row }, 6);
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				[
					'L',
					[
						['col', ['P']],
						['col', ['Z']]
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

	test('across column 1’s text into the gap: a new column between', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const at = await reachGrip(page, 'Z', 4);
		await page.mouse.down();
		const [a, b] = [await box(page, 'A'), await box(page, 'B')];
		const row = a.y + Math.min(a.height, 24) / 2;
		const inside = await walk(page, at, { x: a.x + 30, y: row }, 6);
		await walk(page, inside, { x: (a.x + a.width + b.x) / 2, y: row }, 6);
		await expect(indicator(page)).toHaveAttribute('data-position', 'right');
		await page.mouse.up();
		await expect
			.poll(() => tree(page))
			.toEqual([
				'P',
				[
					'L',
					[
						['col', ['A', 'A2']],
						['col', ['Z']],
						['col', ['B']]
					]
				]
			]);
		issues.assertClean();
	});
});

test.describe('the block menu’s Turn into, by mouse, at 1280×720', () => {
	test('over a low block, the Turn into flyout fits in the viewport and converts the block', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await page.setViewportSize({ width: 1280, height: 720 });
		await openDemo(page);
		await page
			.locator('[data-edytor-block="page-quote"]')
			.evaluate((node) => node.scrollIntoView({ block: 'end' }));
		await frames(page);
		await reachGrip(page, 'page-quote', 6);
		await page.mouse.down();
		await page.mouse.up();
		const menu = page.getByRole('menu', { name: 'Block actions' });
		await expect(menu).toBeVisible();
		const turn = (await page.getByTestId('block-menu-turnInto').boundingBox())!;
		await page.mouse.move(turn.x + 20, turn.y + turn.height / 2, { steps: 8 });
		const flyout = page.getByRole('menu', { name: 'Turn into' });
		await expect(flyout).toBeVisible();
		await page.waitForTimeout(200);
		await frames(page);
		const fb = (await flyout.boundingBox())!;
		expect(fb.y).toBeGreaterThanOrEqual(0);
		expect(fb.y + fb.height).toBeLessThanOrEqual(720);
		expect(fb.x + fb.width).toBeLessThanOrEqual(1280);

		const h2 = flyout.getByRole('menuitem', { name: 'Heading 2' });
		await h2.click();
		await expect(page.locator('[data-edytor-block="page-quote"]')).toHaveAttribute(
			'data-edytor-type',
			'heading'
		);
		issues.assertClean();
	});
});
