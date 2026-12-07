import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Columns, Notion parity, the round-4 review (2026-10-04), with a person's
 * mouse: every path moves in 2–12px steps, never a jump. Desktop engines.
 */

type Block = { id: string; type: string; data?: { width?: number }; children?: Block[] };
type Edytor = {
	value: { children: Block[] };
	idToBlock: Map<string, { data: { width?: number } }>;
	selection: { value: { kind: string }; selectedBlocks: Set<{ id: string }> };
};

const fit = (page: Page, width = 800) =>
	page.getByTestId('editor-shell').evaluate((shell, px) => (shell.style.width = `${px}px`), width);

/** Two animation frames: the overlay draws on the second. */
const frames = (page: Page) =>
	page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			)
	);

/** A doc of `children`, the editor 160px in from the page's left. */
const openDoc = async (page: Page, children: unknown[]) => {
	await page.goto(
		`/test/dom?scenario=dst&handles=true&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await fit(page);
	await page.getByTestId('editor-shell').evaluate((shell) => (shell.style.marginLeft = '160px'));
	await frames(page);
};
const para = (id: string, text: string) => ({ id, type: 'paragraph', content: [{ text }] });
/** Three rows per column (the review's "full" layout). */
const FULL = [
	para('P', 'before'),
	{
		id: 'C',
		type: 'columns',
		children: [
			{
				id: 'K1',
				type: 'column',
				children: [para('A', 'left one'), para('A2', 'left two'), para('A3', 'left three')]
			},
			{
				id: 'K2',
				type: 'column',
				children: [para('B', 'right one'), para('B2', 'right two'), para('B3', 'right three')]
			}
		]
	},
	para('Z', 'after')
];

const box = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"]`).first().boundingBox())!;
const textBox = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().boundingBox())!;

type Point = { x: number; y: number };

/** The pointer from `from` to `to` in `step` px moves (a person's path), a frame every third. */
const walk = async (
	page: Page,
	from: Point,
	to: Point,
	step = 4,
	each?: (at: Point) => unknown
) => {
	const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / step));
	for (let i = 1; i <= n; i++) {
		const at = { x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n };
		await page.mouse.move(at.x, at.y);
		if (each) {
			await frames(page);
			await each(at);
		} else if (i % 3 === 0) await frames(page);
	}
	await frames(page);
	return to;
};

const host = (page: Page, id: string) =>
	page.locator(`[data-edytor-block-handle-host][data-block-id="${id}"]`);
const grip = (page: Page, id: string) =>
	page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);
const plus = (page: Page, id: string) => host(page, id).getByTestId('block-add');

/** What takes the pointer at a point: a block's handle, a column's resize band, or else. */
const hitAt = (page: Page, x: number, y: number) =>
	page.evaluate(
		([x, y]) => {
			const hit = document.elementFromPoint(x, y);
			const handle = hit?.closest<HTMLElement>('[data-edytor-block-handle-host]');
			if (handle) return `handle:${handle.dataset.blockId}`;
			if (hit?.closest('[data-edytor-column-resize]')) return 'resize';
			const block = hit?.closest<HTMLElement>('[data-edytor-block]');
			return block ? `block:${block.dataset.edytorBlock}` : 'page';
		},
		[x, y]
	);

/** Whether the gray hover guide shows: the band under the pointer is hovered, its guide drawn. */
const guide = (page: Page) =>
	page.evaluate(() => {
		const band = document.querySelector<HTMLElement>('[data-edytor-column-resize]:hover');
		return band ? getComputedStyle(band, '::after').content !== 'none' : false;
	});

const widths = async (page: Page) => [
	Math.round((await box(page, 'K1')).width),
	Math.round((await box(page, 'K2')).width)
];

const gapOf = async (page: Page) => {
	const [k1, k2, c] = [await box(page, 'K1'), await box(page, 'K2'), await box(page, 'C')];
	// The resize band is centered in the gap: `band` is its middle.
	return { left: k1.x + k1.width, right: k2.x, band: (k1.x + k1.width + k2.x) / 2, c };
};

const overlap = (a: { x: number; width: number }, b: { x: number; width: number }) =>
	a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5;

test.describe('the resize guide is where a press resizes (round 4, issue 1)', () => {
	for (const step of [3, 8])
		test(`straight down the band (the gap’s left part), ${step}px steps: the guide at every height, block rows included`, async ({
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
					inside = y > g.c.y + 1 && y < g.c.y + g.c.height - 1;
					if (!inside) return;
					const hit = await hitAt(page, x, y);
					// The guide is a hover style: WebKit restyles it at the next move over a band
					// that appeared under a still pointer (the layout's first one shows it).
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
			await expect.poll(() => widths(page)).toEqual([before[0]! + 60, before[1]! - 60]);
			await page.mouse.up();
			await expect.poll(() => widths(page)).toEqual([before[0]! + 60, before[1]! - 60]);
			issues.assertClean();
		});

	test('the band sits in the gap’s middle, above the handles; the grip right of it, the + reaching under it', async ({
		page
	}) => {
		await openDoc(page, FULL);
		const g = await gapOf(page);
		for (const id of ['B', 'B2', 'B3']) {
			const t = await textBox(page, id);
			const row = t.y + t.height / 2;
			await walk(page, { x: t.x + 30, y: row }, { x: t.x + 6, y: row });
			await expect(host(page, id)).toHaveAttribute('data-visible', 'true');
			const band = (await page.locator('[data-edytor-column-resize]').boundingBox())!;
			expect(band.width).toBeGreaterThanOrEqual(8);
			expect(band.width).toBeLessThanOrEqual(10);
			expect(Math.abs(band.x + band.width / 2 - g.band)).toBeLessThanOrEqual(1);
			expect(Math.abs(band.y - g.c.y)).toBeLessThanOrEqual(1);
			expect(Math.abs(band.height - g.c.height)).toBeLessThanOrEqual(1);
			const [add, move] = [
				(await plus(page, id).boundingBox())!,
				(await grip(page, id).boundingBox())!
			];
			for (const button of [add, move]) {
				expect(button.x).toBeGreaterThanOrEqual(g.left - 0.5);
				expect(button.x + button.width).toBeLessThanOrEqual(g.right + 0.5);
			}
			expect(overlap(move, band)).toBe(false);
			expect(await hitAt(page, move.x + move.width / 2, row)).toBe(`handle:${id}`);
			expect(await hitAt(page, add.x + 4, row)).toBe(`handle:${id}`);
			// Together, flush with the block (Notion's "+ ⋮⋮"); the guide between the + and the grip's left edge.
			expect(move.x).toBeGreaterThanOrEqual(band.x + band.width - 0.5);
			expect(move.x).toBeGreaterThanOrEqual(add.x + add.width - 0.5);
			expect(Math.abs(move.x + move.width - g.right)).toBeLessThanOrEqual(1);
			expect(await hitAt(page, g.band, row)).toBe('resize');
		}
	});

	test('from B2’s text left over the grip to the +: the + opens the insert menu', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await openDoc(page, FULL);
		const t = await textBox(page, 'B2');
		const row = t.y + t.height / 2;
		await page.mouse.move(t.x + 30, row);
		await frames(page);
		const add = (await plus(page, 'B2').boundingBox())!;
		const at = await walk(page, { x: t.x + 30, y: row }, { x: add.x + 4, y: row }, 3);
		expect(await hitAt(page, at.x, at.y)).toBe('handle:B2');
		await expect(host(page, 'B2')).toHaveAttribute('data-visible', 'true');
		await page.mouse.down();
		await page.mouse.up();
		await expect(page.locator('[data-testid="slash-menu-item"]').first()).toBeVisible();
		issues.assertClean();
	});
});

/** The document's texts in order. */
const texts = (page: Page) =>
	page.evaluate(() => {
		const out: string[] = [];
		const walk = (blocks: { content?: { text?: string }[]; children?: unknown[] }[] = []) => {
			for (const b of blocks) {
				out.push((b.content ?? []).map((part) => part.text ?? '').join(''));
				walk(b.children as never);
			}
		};
		walk((window as unknown as { __EDYTOR__: Edytor }).__EDYTOR__.value.children as never);
		return out.filter(Boolean);
	});
const valueKind = (page: Page) =>
	page.evaluate(
		() => (window as unknown as { __EDYTOR__: Edytor }).__EDYTOR__.selection.value.kind
	);
const TEXTS = [
	'before',
	'left one',
	'left two',
	'left three',
	'right one',
	'right two',
	'right three',
	'after'
];

/** From `id`'s text straight left to its grip; answers the grip's center. */
const reachGrip = async (page: Page, id: string, step = 4) => {
	const text = await textBox(page, id);
	const start = { x: text.x + 20, y: text.y + Math.min(text.height, 24) / 2 };
	await page.mouse.move(start.x, start.y);
	await expect(host(page, id)).toHaveAttribute('data-visible', 'true');
	const g = (await grip(page, id).boundingBox())!;
	const at = { x: g.x + g.width / 2, y: g.y + g.height / 2 };
	await walk(page, start, { x: start.x, y: at.y }, step);
	return walk(page, { x: start.x, y: at.y }, at, step);
};

test.describe('typing with no caret does nothing (round 4, issue 2)', () => {
	test('fresh page: B dragged below Z, Mod+Z, then typing: nothing is written', async ({
		page
	}) => {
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
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		await expect.poll(() => valueKind(page)).toBe('none');
		await page.keyboard.type('k');
		await page.keyboard.press('Enter');
		await page.keyboard.press('Backspace');
		await frames(page);
		expect(await texts(page)).toEqual(TEXTS);
		expect(await valueKind(page)).toBe('none');
		// Mod+Z still answers: the keys stay the editor's.
		await page.keyboard.press('ControlOrMeta+Shift+z');
		await expect.poll(() => texts(page)).not.toEqual(TEXTS);
		issues.assertClean();
	});

	test('fresh page: a resize, then typing: nothing is written; a click then places the caret and types', async ({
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
		// A click places the caret: typing goes there.
		const b = await textBox(page, 'B');
		await page.mouse.click(b.x + b.width - 1, b.y + b.height / 2);
		await page.keyboard.type('k');
		await expect
			.poll(() => texts(page))
			.toEqual(TEXTS.map((t) => (t === 'right one' ? 'right onek' : t)));
		issues.assertClean();
	});
});

test.describe('typing after a resize is its own undo step (round 4, issue 3)', () => {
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
		await expect.poll(() => widths(page)).toEqual([before[0]! + 40, before[1]! - 40]);
		await page.keyboard.type('k');
		await expect.poll(() => texts(page)).toContain('right onek');
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => texts(page)).toEqual(TEXTS);
		expect(await widths(page)).toEqual([before[0]! + 40, before[1]! - 40]);
		await page.keyboard.press('ControlOrMeta+z');
		await expect.poll(() => widths(page)).toEqual(before);
		expect(await texts(page)).toEqual(TEXTS);
		issues.assertClean();
	});
});

test.describe('a resize stops when the view turns readonly (round 4, issue 4)', () => {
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
		await expect.poll(() => widths(page)).toEqual([before[0]! + 40, before[1]! - 40]);
		await page.evaluate(
			() =>
				((window as unknown as { __EDYTOR__: { readonly: boolean } }).__EDYTOR__.readonly = true)
		);
		await expect.poll(() => widths(page)).toEqual(before);
		await expect(page.locator('[data-edytor-column-resize-guide]')).toHaveCount(0);
		await walk(page, { x: at.x + 40, y: row }, { x: at.x + 80, y: row });
		expect(await widths(page)).toEqual(before);
		await page.mouse.up();
		await frames(page);
		expect(await widths(page)).toEqual(before);
		const stored = await page.evaluate(() => {
			const edytor = (window as unknown as { __EDYTOR__: Edytor }).__EDYTOR__;
			return ['K1', 'K2'].map((id) => edytor.idToBlock.get(id)!.data.width ?? null);
		});
		expect(stored).toEqual([null, null]);
		issues.assertClean();
	});
});

const MIXED = [
	para('P1', 'first paragraph'),
	{
		id: 'UL',
		type: 'unordered-list',
		children: [
			{ id: 'I1', type: 'list-item', content: [{ text: 'container item one' }] },
			{ id: 'I2', type: 'list-item', content: [{ text: 'container item two' }] }
		]
	},
	para('Q', 'middle paragraph'),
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

/** The placement shown now: its position, the block it is relative to, and whether it is blocked. */
const placementShown = (page: Page) =>
	page.evaluate(() => {
		const bar = document.querySelector<HTMLElement>('[data-edytor-drop-indicator]');
		const at = document.querySelector<HTMLElement>('[data-edytor-block-drop-position]');
		if (!bar) return null;
		return `${bar.dataset.position} ${at?.dataset.edytorBlock}${bar.dataset.blocked === 'true' ? ' blocked' : ''}`;
	});

/** The root blocks' ids, a list with its items. */
const roots = (page: Page) =>
	page.evaluate(() =>
		(window as unknown as { __EDYTOR__: Edytor }).__EDYTOR__.value.children.map((b) =>
			b.type === 'unordered-list' ? [b.id, (b.children ?? []).map((c) => c.id)] : b.id
		)
	);

test.describe('the handle column over a container list (round 4, issue 5)', () => {
	for (const [source, from] of [
		['P1', 'down'],
		['Q', 'up']
	] as const)
		test(`${source} ${from} the handle column over the list: the list’s level, accepted, never blocked or inside`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await openDoc(page, MIXED);
			const at = await reachGrip(page, source);
			const x = (await textBox(page, source)).x - 12;
			await page.mouse.down();
			await walk(page, at, { x, y: at.y + (from === 'down' ? 6 : -6) });
			const [ul, i1, i2] = [await box(page, 'UL'), await box(page, 'I1'), await box(page, 'I2')];
			const seen: string[] = [];
			const ys: number[] = [];
			for (let y = ul.y + 2; y <= ul.y + ul.height - 2; y += 4) ys.push(y);
			if (from === 'up') ys.reverse();
			const start = { x, y: at.y + (from === 'down' ? 6 : -6) };
			await walk(page, start, { x, y: ys[0]! }, 4);
			for (const y of ys) {
				await page.mouse.move(x, y);
				await frames(page);
				seen.push(`${Math.round(y - ul.y)}:${await placementShown(page)}`);
			}
			const bad = seen.filter((s) => !/:(before|after) UL$/.test(s));
			expect(bad).toEqual([]);
			// The list's upper half is before it, its lower half after it.
			const half = (y: number) => (y < ul.y + ul.height / 2 ? 'before' : 'after');
			for (const [y, s] of ys.map((y, k) => [y, seen[k]!] as const))
				if (Math.abs(y - (ul.y + ul.height / 2)) > 4) expect(s).toContain(`${half(y)} UL`);
			// Released over the first item's lower half: before the list.
			const low = i1.y + i1.height * 0.75;
			await walk(page, { x, y: ys.at(-1)! }, { x, y: low }, 4);
			await expect.poll(() => placementShown(page)).toBe('before UL');
			await page.mouse.up();
			await expect
				.poll(() => roots(page))
				.toEqual(
					source === 'P1'
						? ['P1', ['UL', ['I1', 'I2']], 'Q', 'C', 'Z']
						: ['P1', 'Q', ['UL', ['I1', 'I2']], 'C', 'Z']
				);
			void i2;
			issues.assertClean();
		});
});
