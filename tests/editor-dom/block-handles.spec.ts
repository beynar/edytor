import { expect, test, type Page } from './editorTest';

import {
	expectSelection,
	readJsonByTestId,
	throttleCpu,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

type SerializedBlock = {
	children?: SerializedBlock[];
	content?: Array<{ text?: string }>;
	type: string;
};

type SerializedValue = {
	children: SerializedBlock[];
};

const stripBlock = (block: SerializedBlock): SerializedBlock => {
	const stripped: SerializedBlock = { type: block.type };
	if (block.content) {
		stripped.content = block.content;
	}
	if (block.children) {
		stripped.children = block.children.map(stripBlock);
	}
	return stripped;
};

const readBlocks = async (page: Page) => {
	const value = await readJsonByTestId<SerializedValue>(page, 'value');
	return value.children.map(stripBlock);
};

const textOf = (block: SerializedBlock) =>
	block.content?.map((part) => part.text ?? '').join('') ?? '';

const readRootTexts = async (page: Page) => (await readBlocks(page)).map(textOf);

/** Where a block's own text starts (`x`), and its box's left edge (`blockX`). */
const textColumn = (page: Page, text: string) =>
	page.evaluate((t) => {
		const own = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]')).find(
			(node) => node.textContent === t
		)!;
		const block = own.closest<HTMLElement>('[data-edytor-block]')!;
		return { x: own.getClientRects()[0]!.left, blockX: block.getBoundingClientRect().left };
	}, text);

/** Hover the own content row of the block with `blockId` and return its floating grip box. */
const hoverBlockGrip = async (page: Page, blockId: string) => {
	const block = page.locator(`[data-edytor-block="${blockId}"]`).first();
	const content = block.locator(':scope > [data-edytor-content]').first();
	const target = (await content.count()) > 0 ? content : block;
	const rect = (await target.boundingBox())!;
	await page.mouse.move(
		rect.x + Math.min(20, rect.width / 2),
		rect.y + Math.min(12, rect.height / 2)
	);
	const grip = page.locator(`[data-testid="block-handle"][data-block-id="${blockId}"]`);
	await expect(grip).toBeVisible();
	return (await grip.boundingBox())!;
};

const blockIdAt = async (page: Page, index: number) => {
	const id = await page.locator('[data-edytor-block]').nth(index).getAttribute('data-edytor-block');
	if (!id) throw new Error(`Missing block id at index ${index}`);
	return id;
};

const dragHandleToBlock = async (
	page: Page,
	sourceBlockIndex: number,
	targetBlockIndex: number,
	verticalRatio: number,
	options: { horizontalOffset?: number } = {}
) => {
	const sourceId = await blockIdAt(page, sourceBlockIndex);
	const target = page.locator('[data-edytor-block]').nth(targetBlockIndex);
	const targetBox = await target.boundingBox();
	if (!targetBox) {
		throw new Error(`Missing target block ${targetBlockIndex}`);
	}
	const gripBox = await hoverBlockGrip(page, sourceId);
	const tx =
		targetBox.x + (options.horizontalOffset ?? Math.max(4, Math.min(12, targetBox.width / 2)));
	const ty =
		targetBox.y + Math.max(1, Math.min(targetBox.height - 1, targetBox.height * verticalRatio));

	await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
	await page.mouse.down();
	await page.mouse.move(tx, ty, { steps: 12 });
	await page.mouse.up();
};

const selectRootBlocks = async (page: Page, indexes: number[]) => {
	await page.evaluate((selectedIndexes) => {
		const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		const roots = ed.doc.children(null) as readonly string[];
		const ids = selectedIndexes.map((index) => roots[index]).filter(Boolean);
		ed.setSelection({ kind: 'blocks', ids });
	}, indexes);
};

/** Hover each root block and confirm its floating handle aligns on its first text row. */
const expectHandlesAlignedOnHover = async (page: Page, count: number) => {
	const blocks = page.locator('[data-edytor-block]');
	await expect(blocks).toHaveCount(count);
	for (let i = 0; i < count; i++) {
		const id = await blockIdAt(page, i);
		await hoverBlockGrip(page, id);
		await expect
			.poll(() =>
				page.evaluate((bid) => {
					const handle = document.querySelector<HTMLElement>(
						`[data-testid="block-handle"][data-block-id="${bid}"]`
					);
					const block = document.querySelector<HTMLElement>(`[data-edytor-block="${bid}"]`);
					const row = block?.querySelector('[data-edytor-content]')?.getClientRects()[0];
					const rect = handle?.getBoundingClientRect();
					const blockRect = block?.getBoundingClientRect();
					if (!row || !rect || !blockRect) return false;
					const center = rect.top + rect.height / 2;
					return (
						Math.abs(center - (row.top + row.height / 2)) <= 4 && rect.right <= blockRect.left + 3
					);
				}, id)
			)
			.toBe(true);
	}
};

test.describe('browser block handles and DnD', () => {
	test('drags a block before another block', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await dragHandleToBlock(page, 1, 0, 0.15);

		await expect.poll(() => readRootTexts(page)).toEqual(['note', 'lead', '']);
		await expectSelection(page, { selectedBlockPaths: [[0]] });
		await expectHandlesAlignedOnHover(page, 3);
		issues.assertClean();
	});

	test('drags a block after another block', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await dragHandleToBlock(page, 0, 1, 0.85, { horizontalOffset: 8 });

		await expect.poll(() => readRootTexts(page)).toEqual(['note', 'lead', '']);
		await expectSelection(page, { selectedBlockPaths: [[1]] });
		issues.assertClean();
	});

	test('drags a block inside another block', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await dragHandleToBlock(page, 3, 1, 0.75, { horizontalOffset: 64 });

		await expect
			.poll(() => readBlocks(page))
			.toEqual([
				{
					type: 'paragraph',
					content: [{ text: 'Hello' }],
					children: [
						{
							type: 'paragraph',
							content: [{ text: 'Nested child' }],
							children: [{ type: 'paragraph', content: [{ text: 'After' }] }]
						},
						{ type: 'paragraph', content: [{ text: 'Nested tail' }] }
					]
				}
			]);
		await expectSelection(page, { selectedBlockPaths: [[0, 0, 0]] });
		issues.assertClean();
	});

	test("an expanded parent's lower half places at its first child, the line there, not below its subtree", async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const blocks = page.locator('[data-edytor-block]');
		const [parent, child, tail] = await Promise.all(
			[0, 1, 2].map(async (index) => (await blocks.nth(index).boundingBox())!)
		);
		const afterId = await blockIdAt(page, 3);
		const source = await hoverBlockGrip(page, afterId);
		const indicator = page.locator('[data-edytor-drop-indicator]');
		// Lower half of parent's own row (down to its first child), right of the nest threshold.
		const lower = parent.y + (child.y - parent.y) * 0.75;

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(parent.x + 64, lower, { steps: 12 });
		await expect(indicator).toHaveAttribute('data-position', 'inside');
		const bar = (await indicator.boundingBox())!;
		// At the first child's top, indented to its column; not below the subtree.
		expect(Math.abs(bar.y + bar.height / 2 - child.y)).toBeLessThanOrEqual(4);
		expect(Math.abs(bar.x - child.x)).toBeLessThanOrEqual(4);
		expect(bar.y).toBeLessThan(tail.y);
		await expect(page.locator('[data-edytor-drop-backdrop][data-shown="true"]')).toHaveCount(1);
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['Hello']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual([
			'After',
			'Nested child',
			'Nested tail'
		]);
		issues.assertClean();
	});

	test("tints the future parent's own row while a drop nests, and commits that nest", async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const parent = page.locator('[data-edytor-block]').first();
		await parent.evaluate((node) => ((node as HTMLElement).style.borderRadius = '16px'));
		const firstChild = page.locator('[data-edytor-block]').nth(1);
		const row = (await parent.locator('p').first().boundingBox())!;
		const box = (await parent.boundingBox())!;
		const childBox = (await firstChild.boundingBox())!;
		const afterId = await blockIdAt(page, 3);
		const source = await hoverBlockGrip(page, afterId);
		const shown = page.locator('[data-edytor-drop-backdrop][data-shown="true"]');
		const lower = box.y + (childBox.y - box.y) * 0.75;

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(row.x + 64, lower, { steps: 12 });
		await expect(shown).toHaveCount(1);
		const geometry = await page.evaluate(() => {
			const backdrop = document.querySelector<HTMLElement>('[data-edytor-drop-backdrop]')!;
			const block = document.querySelector<HTMLElement>('[data-edytor-block]')!;
			const child = block.querySelector<HTMLElement>('[data-edytor-block]')!;
			const [b, p, c] = [backdrop, block, child].map((node) => node.getBoundingClientRect());
			return {
				left: Math.round(b!.left - p!.left),
				width: Math.round(b!.width - p!.width),
				top: Math.round(b!.top - p!.top),
				bottom: Math.round(b!.bottom - c!.top),
				radius: getComputedStyle(backdrop).borderRadius,
				blockBackground: getComputedStyle(block).backgroundColor,
				inOverlay: Boolean(backdrop.closest('[data-edytor-overlay]'))
			};
		});
		expect(geometry).toEqual({
			left: 0,
			width: 0,
			top: 0,
			bottom: 0,
			radius: '4px',
			blockBackground: 'rgba(0, 0, 0, 0)',
			inOverlay: true
		});
		await expect(shown).toHaveCSS('opacity', '1');
		const bg = await shown.evaluate((node) => getComputedStyle(node).backgroundColor);
		expect(bg).not.toBe('rgba(0, 0, 0, 0)');
		expect(bg).not.toBe('transparent');

		// Plain before drop: backdrop disappears.
		await page.mouse.move(box.x + 64, box.y + 2, { steps: 12 });
		await expect(page.locator('[data-edytor-drop-indicator][data-position="before"]')).toHaveCount(
			1
		);
		await expect(shown).toHaveCount(0);

		// Back over parent's row, then drop: commits nest.
		await page.mouse.move(row.x + 64, lower, { steps: 12 });
		await expect(shown).toHaveCount(1);
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['Hello']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual([
			'After',
			'Nested child',
			'Nested tail'
		]);
		await expect(page.locator('[data-edytor-drop-backdrop]')).toHaveCount(0);
		issues.assertClean();
	});

	test("the Notion theme's backdrop color survives the build as a valid color", async ({
		page
	}) => {
		await page.goto('/');
		await waitForEditorReady(page);
		const painted = await page.evaluate(() => {
			const theme = document.querySelector<HTMLElement>('.edytor-notion')!;
			const value = getComputedStyle(theme).getPropertyValue('--edytor-drop-backdrop-color');
			const probe = document.createElement('div');
			probe.style.background = value;
			theme.append(probe);
			const color = getComputedStyle(probe).backgroundColor;
			probe.remove();
			return color;
		});
		expect(painted).not.toBe('rgba(0, 0, 0, 0)');
		expect(painted).not.toBe('transparent');
		expect(painted).not.toBe('');
	});

	test('uses the visible row of a collapsed toggle when reordering', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const firstId = ed.doc.children(null)[0];
			ed.transact((tx: any) => tx.patch(firstId, { type: 'toggle', data: { open: false } }));
		});
		const toggle = page.locator('[data-edytor-type="toggle"]').first();
		await expect(toggle).toHaveAttribute('data-open', 'false');
		const toggleBox = (await toggle.boundingBox())!;
		const afterId = await blockIdAt(page, 3);
		const gripBox = await hoverBlockGrip(page, afterId);

		await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(toggleBox.x + 32, toggleBox.y + 4, { steps: 12 });
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['After', 'Hello']);
		expect((await readBlocks(page))[1].children?.map(textOf)).toEqual([
			'Nested child',
			'Nested tail'
		]);
		issues.assertClean();
	});

	test('outdents a nested block before a root-level sibling', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await dragHandleToBlock(page, 1, 3, 0.15);

		await expect.poll(() => readRootTexts(page)).toEqual(['Hello', 'Nested child', 'After']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual(['Nested tail']);
		await expectSelection(page, { selectedBlockPaths: [[1]] });
		issues.assertClean();
	});

	test("reparents below the last nested block at the level of the pointer's x, even when the parent is the final root block", async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const [helloId, afterId] = ed.doc.children(null);
			ed.transact((tx: any) => tx.move([afterId], helloId, 2));
		});
		await expect.poll(() => readRootTexts(page)).toEqual(['Hello']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual([
			'Nested child',
			'Nested tail',
			'After'
		]);

		const hello = await textColumn(page, 'Hello');
		const last = (await page.locator('[data-edytor-block]').nth(3).boundingBox())!;
		const nestedChildId = await blockIdAt(page, 1);
		const helloId = await blockIdAt(page, 0);
		const source = await hoverBlockGrip(page, nestedChildId);

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(hello.x + 2, last.y + last.height * 0.85, { steps: 12 });
		const indicator = page.locator('[data-edytor-drop-indicator]');
		await expect(indicator).toHaveAttribute('data-position', 'after');
		await expect(indicator).toHaveAttribute('data-edytor-drop-target', helloId);
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['Hello', 'Nested child']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual(['Nested tail', 'After']);
		await expectSelection(page, { selectedBlockPaths: [[1]] });
		issues.assertClean();
	});

	test("the last block three levels deep: the pointer's x picks each ancestor's level, down to the root", async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const block = (text: string, children?: unknown[]) => ({
				type: 'paragraph',
				runs: [{ text }],
				...(children && { children })
			});
			ed.transact((tx: any) => {
				tx.insert(null, 0, [block('L1', [block('L2', [block('L3', [block('L4')])])])]);
			});
		});
		await expect.poll(() => readRootTexts(page)).toEqual(['L1', 'Hello', 'After']);
		const ids = await page.evaluate(() =>
			Object.fromEntries(
				Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]')).map((node) => [
					node.textContent,
					node.closest<HTMLElement>('[data-edytor-block]')!.dataset.edytorBlock!
				])
			)
		);
		const deepest = (await page.locator(`[data-edytor-block="${ids.L4}"]`).boundingBox())!;
		const lower = deepest.y + deepest.height * 0.8;
		const source = await hoverBlockGrip(page, ids.After!);
		const indicator = page.locator('[data-edytor-drop-indicator]');

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(deepest.x + 12, lower, { steps: 12 });
		for (const level of ['L4', 'L3', 'L2', 'L1'] as const) {
			const { x, blockX } = await textColumn(page, level);
			await page.mouse.move(x + 2, lower, { steps: 8 });
			await expect(indicator).toHaveAttribute('data-position', 'after');
			await expect(indicator).toHaveAttribute('data-edytor-drop-target', ids[level]!);
			const levelBox = (await page.locator(`[data-edytor-block="${ids[level]}"]`).boundingBox())!;
			const bar = (await indicator.boundingBox())!;
			expect(Math.abs(bar.x - blockX)).toBeLessThanOrEqual(2);
			expect(Math.abs(bar.y + bar.height / 2 - (levelBox.y + levelBox.height))).toBeLessThanOrEqual(
				4
			);
		}
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['L1', 'After', 'Hello']);
		issues.assertClean();
	});

	test('the last nested block released over its own row stays put: no drop indicator shown', async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const before = await readBlocks(page);
		expect(before[0].children?.map(textOf)).toEqual(['Nested child', 'Nested tail']);

		const tailId = await blockIdAt(page, 2);
		const tail = (await page.locator(`[data-edytor-block="${tailId}"]`).boundingBox())!;
		const source = await hoverBlockGrip(page, tailId);
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		for (const [x, y] of [
			[tail.x + 40, tail.y + tail.height * 0.25],
			[tail.x + 40, tail.y + tail.height * 0.75]
		]) {
			await page.mouse.move(x, y, { steps: 8 });
			await expect(page.locator('[data-edytor-drop-indicator]')).toHaveCount(0);
		}
		await page.mouse.up();

		expect(await readBlocks(page)).toEqual(before);
		issues.assertClean();
	});

	test('offers a keyboard outdent and hides handles when readonly changes', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		// Click inside "Nested child" and press Alt+ArrowLeft to outdent via dndPlugin keymap.
		await page.locator('[data-edytor-block]').nth(1).locator('[data-edytor-content]').click();
		await page.keyboard.press('Alt+ArrowLeft');
		await expect.poll(() => readRootTexts(page)).toEqual(['Hello', 'Nested child', 'After']);

		const firstId = await blockIdAt(page, 0);
		await hoverBlockGrip(page, firstId);
		await page.evaluate(() => {
			(window as Window & { __EDYTOR__?: any }).__EDYTOR__.readonly = true;
		});
		await expect(page.getByTestId('block-handle')).toHaveCount(0);

		await page.evaluate(() => {
			(window as Window & { __EDYTOR__?: any }).__EDYTOR__.readonly = false;
		});
		await hoverBlockGrip(page, firstId);
		await expect(page.getByTestId('block-handle')).toBeVisible();
		issues.assertClean();
	});

	test('shows the active drop position and clears it after dropping', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const firstId = await blockIdAt(page, 0);
		const secondId = await blockIdAt(page, 1);
		const target = (await page.locator('[data-edytor-block]').first().boundingBox())!;
		const source = await hoverBlockGrip(page, secondId);

		const expectIndicator = async (position: 'before' | 'after') => {
			const indicator = page.locator(`[data-edytor-drop-indicator][data-position="${position}"]`);
			await expect(indicator).toHaveCount(1);
			await expect(indicator).toHaveAttribute('data-edytor-drop-target', firstId);
			const height = await indicator.evaluate((node) => node.getBoundingClientRect().height);
			expect(height).toBe(4);
		};

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(target.x + 48, target.y + 4, { steps: 10 });
		await expectIndicator('before');
		await page.mouse.move(target.x + 12, target.y + target.height - 4, { steps: 10 });
		await expectIndicator('after');
		await page.mouse.up();

		await expect(page.locator('[data-edytor-drop-indicator]')).toHaveCount(0);
		issues.assertClean();
	});

	test('centers one indicator in the gap from either adjacent block', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page
			.locator('[data-edytor-block]')
			.nth(1)
			.evaluate((node) => {
				(node as HTMLElement).style.marginTop = '24px';
			});
		const thirdId = await blockIdAt(page, 2);
		const first = (await page.locator('[data-edytor-block]').nth(0).boundingBox())!;
		const second = (await page.locator('[data-edytor-block]').nth(1).boundingBox())!;
		const gapCenter = (first.y + first.height + second.y) / 2;
		expect(second.y).toBeGreaterThan(first.y + first.height);

		const source = await hoverBlockGrip(page, thirdId);
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(first.x + 12, first.y + first.height - 2, { steps: 10 });
		await expect(page.locator('[data-edytor-drop-indicator][data-position="after"]')).toHaveCount(
			1
		);
		const after = (await page.locator('[data-edytor-drop-indicator]').boundingBox())!;
		await page.mouse.move(second.x + 64, second.y + 2, { steps: 10 });
		await expect(page.locator('[data-edytor-drop-indicator][data-position="before"]')).toHaveCount(
			1
		);
		const before = (await page.locator('[data-edytor-drop-indicator]').boundingBox())!;
		expect(after.y + after.height / 2).toBeCloseTo(gapCenter, 1);
		expect(before.y).toBeCloseTo(after.y, 1);
		expect(before.x).toBeCloseTo(after.x, 1);
		expect(before.width).toBeCloseTo(after.width, 1);
		await page.mouse.up();
		await expect.poll(() => readRootTexts(page)).toEqual(['lead', '', 'note']);
		issues.assertClean();
	});

	test('keeps the drop placement through a small gap beside a block', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page
			.locator('[data-edytor-block]')
			.nth(1)
			.evaluate((node) => {
				(node as HTMLElement).style.marginTop = '24px';
			});
		const secondId = await blockIdAt(page, 1);
		const thirdId = await blockIdAt(page, 2);
		const target = (await page.locator('[data-edytor-block]').nth(1).boundingBox())!;
		const previous = (await page.locator('[data-edytor-block]').first().boundingBox())!;
		const gapY = target.y - 6;
		expect(gapY).toBeGreaterThan(previous.y + previous.height);

		const source = await hoverBlockGrip(page, thirdId);
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(target.x + 48, target.y + 2, { steps: 10 });
		const indicator = page.locator('[data-edytor-drop-indicator]');
		await expect(indicator).toHaveAttribute('data-position', 'before');
		await expect(indicator).toHaveAttribute('data-edytor-drop-target', secondId);
		await page.mouse.move(target.x + 64, gapY, { steps: 8 });
		await expect(indicator).toHaveAttribute('data-position', 'before');
		await expect(indicator).toHaveAttribute('data-edytor-drop-target', secondId);
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['lead', '', 'note']);
		await expect(indicator).toHaveCount(0);
		issues.assertClean();
	});

	test('drags multiple selected sibling blocks together', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await selectRootBlocks(page, [0, 1]);
		await dragHandleToBlock(page, 0, 2, 0.85, { horizontalOffset: 8 });

		await expect.poll(() => readRootTexts(page)).toEqual(['', 'lead', 'note']);
		await expectSelection(page, { selectedBlockPaths: [[1], [2]] });
		issues.assertClean();
	});

	test('drags the blocks a text range spans by the first handle', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=navigation&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const [startId, parentId] = ed.doc.children(null);
			const childId = ed.doc.children(parentId)[0];
			ed.setSelection({
				kind: 'range',
				anchor: { block: startId, offset: 1 },
				focus: { block: childId, offset: 3 }
			});
		});
		const startId = await blockIdAt(page, 0);
		const source = await hoverBlockGrip(page, startId);
		const target = (await page.locator('[data-edytor-block]').last().boundingBox())!;

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(target.x + 12, target.y + target.height - 2, { steps: 12 });
		await expect(page.locator('[data-edytor-drop-indicator][data-position="after"]')).toHaveCount(
			1
		);
		await page.mouse.up();

		const blocks = await readBlocks(page);
		expect(blocks.map(textOf)).toEqual(['image caption', 'Finish', 'Start', 'Parent']);
		expect(blocks[3]?.children?.map(textOf)).toEqual(['Nested middle']);
		await expectSelection(page, { selectedBlockPaths: [[2], [3]] });
		await page.evaluate(() => (window as Window & { __EDYTOR__?: any }).__EDYTOR__.undo());
		await expect
			.poll(() => readRootTexts(page))
			.toEqual(['Start', 'Parent', 'image caption', 'Finish']);
		issues.assertClean();
	});

	test("Notion's zones: the lower half is after near the left, inside past one nesting step", async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=basic&empty=last&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		const secondId = await blockIdAt(page, 1);
		const target = page.locator('[data-edytor-block]').first();
		const box = (await target.boundingBox())!;
		const textLeft = await target
			.locator('[data-edytor-content]')
			.first()
			.evaluate((node) => node.getClientRects()[0]!.left);
		const lower = box.y + box.height * 0.75;
		const indicator = page.locator('[data-edytor-drop-indicator]');
		const backdrop = page.locator('[data-edytor-drop-backdrop][data-shown="true"]');
		const source = await hoverBlockGrip(page, secondId);

		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(textLeft + 120, box.y + box.height * 0.25, { steps: 10 });
		await expect(indicator).toHaveAttribute('data-position', 'before');

		await page.mouse.move(textLeft + 8, lower, { steps: 10 });
		await expect(indicator).toHaveAttribute('data-position', 'after');
		await expect(backdrop).toHaveCount(0);

		await page.mouse.move(textLeft + 48, lower, { steps: 8 });
		await expect(indicator).toHaveAttribute('data-position', 'inside');
		await expect(backdrop).toHaveCount(1);

		await page.mouse.move(textLeft + 12, lower, { steps: 8 });
		await expect(indicator).toHaveAttribute('data-position', 'after');

		await page.mouse.move(textLeft + 48, lower, { steps: 8 });
		await expect(indicator).toHaveAttribute('data-position', 'inside');
		await page.mouse.up();

		await expect.poll(() => readRootTexts(page)).toEqual(['lead', '']);
		expect((await readBlocks(page))[0].children?.map(textOf)).toEqual(['note']);
		issues.assertClean();
	});

	test('guards against dropping a block into its own descendant', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=nested&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await dragHandleToBlock(page, 0, 1, 0.5, { horizontalOffset: 48 });

		await expect.poll(() => readRootTexts(page)).toEqual(['Hello', 'After']);
		const firstBlock = (await readBlocks(page))[0];
		expect(firstBlock.children?.map(textOf)).toEqual(['Nested child', 'Nested tail']);
		issues.assertClean();
	});

	test('uses the upper half of a void block for a before drop', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=divider&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.locator('[data-edytor-type="divider"]').evaluate((node) => {
			(node as HTMLElement).style.height = '32px';
		});
		await dragHandleToBlock(page, 2, 1, 0.25);

		await expect.poll(() => readRootTexts(page)).toEqual(['before divider', 'after divider', '']);
		issues.assertClean();
	});

	test('uses the lower half of a void block for an after drop', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=divider&handles=true');
		await waitForEditorReady(page, { requireRuntime: true });
		await page.locator('[data-edytor-type="divider"]').evaluate((node) => {
			(node as HTMLElement).style.height = '32px';
		});
		await dragHandleToBlock(page, 0, 1, 0.75);

		await expect.poll(() => readRootTexts(page)).toEqual(['', 'before divider', 'after divider']);
		issues.assertClean();
	});
});

test.describe('the handle column: a drag straight down or up it reorders (R2)', () => {
	const paragraphs = ['one paragraph', 'two paragraph', 'three paragraph', 'four', 'five'];
	const openParagraphs = async (page: Page) => {
		const doc = {
			children: paragraphs.map((text, index) => ({
				id: `P${index + 1}`,
				type: 'paragraph',
				content: [{ text }]
			}))
		};
		await page.goto(
			`/test/dom?scenario=dst&handles=true&dst=${encodeURIComponent(JSON.stringify(doc))}`
		);
		await waitForEditorReady(page, { requireRuntime: true });
	};
	const shownPosition = (page: Page) =>
		page.evaluate(
			() =>
				document.querySelector<HTMLElement>('[data-edytor-drop-indicator]')?.dataset.position ??
				null
		);
	const barCenter = async (page: Page) => {
		const bar = (await page.locator('[data-edytor-drop-indicator]').boundingBox())!;
		return bar.y + bar.height / 2;
	};
	const pressGrip = async (page: Page, id: string) => {
		const g = await hoverBlockGrip(page, id);
		const at = { x: g.x + g.width / 2, y: g.y + g.height / 2 };
		await page.mouse.move(at.x, at.y);
		await page.mouse.down();
		return at;
	};
	const box = async (page: Page, id: string) =>
		(await page.locator(`[data-edytor-block="${id}"]`).boundingBox())!;

	for (const slow of [false, true])
		test(`down the grip column, row by row: before/after bars, never a beside band${slow ? ' (slow main thread)' : ''}`, async ({
			page,
			browserName
		}) => {
			test.skip(slow && browserName !== 'chromium', 'CPU throttling is a Chromium protocol call');
			const issues = trackPageIssues(page);
			await openParagraphs(page);
			const restore = slow ? await throttleCpu(page) : null;
			const at = await pressGrip(page, 'P1');
			const [p2, p3] = [await box(page, 'P2'), await box(page, 'P3')];
			const seen: Array<[number, string | null]> = [];
			for (let y = at.y + 4; y <= p3.y + p3.height - 3; y += 4) {
				await page.mouse.move(at.x, y);
				seen.push([y, await shownPosition(page)]);
			}
			await page.mouse.move(at.x, p3.y + p3.height - 3);
			expect(seen.filter(([, position]) => position === 'left' || position === 'right')).toEqual(
				[]
			);
			expect(
				seen.filter(
					([y, position]) => y >= p2.y + 1 && position !== 'before' && position !== 'after'
				)
			).toEqual([]);
			expect(await shownPosition(page)).toBe('after');
			expect(Math.abs((await barCenter(page)) - (p3.y + p3.height))).toBeLessThanOrEqual(4);
			await page.mouse.up();
			await restore?.();
			await expect
				.poll(() => readRootTexts(page))
				.toEqual(['two paragraph', 'three paragraph', 'one paragraph', 'four', 'five']);
			issues.assertClean();
		});

	test('up the grip column to a row’s upper half: before it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await openParagraphs(page);
		const at = await pressGrip(page, 'P5');
		const p2 = await box(page, 'P2');
		const seen: Array<string | null> = [];
		for (let y = at.y - 4; y >= p2.y + 3; y -= 4) {
			await page.mouse.move(at.x, y);
			seen.push(await shownPosition(page));
		}
		await page.mouse.move(at.x, p2.y + 3);
		expect(seen.filter((position) => position === 'left' || position === 'right')).toEqual([]);
		expect(await shownPosition(page)).toBe('before');
		expect(Math.abs((await barCenter(page)) - p2.y)).toBeLessThanOrEqual(4);
		await page.mouse.up();
		await expect
			.poll(() => readRootTexts(page))
			.toEqual(['one paragraph', 'five', 'two paragraph', 'three paragraph', 'four']);
		issues.assertClean();
	});
});
