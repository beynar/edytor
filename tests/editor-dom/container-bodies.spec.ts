import { expect, test, type Page } from './editorTest';
import {
	modKey,
	pageClock,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

/**
 * Container bodies (toggle & callout) in real browsers:
 * - an open toggle's empty body shows a hint whose click starts the body;
 * - `>> ` creates an open toggle and Enter at the end of a toggle/callout title goes into its body;
 * - dropping a block inside a toggle/callout nests it;
 * - a callout's icon is picked in a popover by mouse or keyboard as one undo step.
 */

type V9Editor = {
	doc: {
		toJSON: () => {
			children: Array<{
				id?: string;
				type: string;
				runs?: Array<{ text?: string; atom?: true }>;
				children?: unknown[];
			}>;
		};
		block: (id: string) => { type: string; data?: Record<string, unknown> } | undefined;
		parentOf: (id: string) => string | null;
		positionOf: (id: string) => { parent: string | null; index: number } | undefined;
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

const open = async (page: Page, children: unknown[], params = '') => {
	await page.goto(
		`/test/dom?scenario=dst${params}&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
};

type Outline = string | [string, Outline[]];

/** The document as `type "text"` lines, children nested. */
const outline = (page: Page) =>
	page.evaluate(() => {
		const walk = (block: any): unknown => {
			const text = (block.runs ?? [])
				.map((r: any) => ('atom' in r ? '@' : (r.text ?? '')))
				.join('');
			const self = text ? `${block.type} "${text}"` : block.type;
			return block.children?.length ? [self, block.children.map(walk)] : self;
		};
		return (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.doc
			.toJSON()
			.children.map(walk);
	}) as Promise<Outline[]>;

const caret = (page: Page) =>
	page.evaluate(() => {
		const ed = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		const sel = ed.selection;
		if (sel?.kind !== 'range') return [null, null, null];
		const pos = ed.doc.positionOf(sel.focus.block);
		return [pos?.parent ?? null, pos?.index ?? null, sel.focus.offset];
	});

const iconOf = (page: Page, id: string) =>
	page.evaluate(
		(blockId) =>
			String(
				(window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.doc.block(blockId)?.data?.icon ??
					''
			),
		id
	);

/** The caret at the end of the toggle's title. */
const titleEnd = async (page: Page) => {
	await setSelectionByTextIndex(page, 0, 'Title'.length);
	await expect.poll(() => caret(page)).toEqual([null, 0, 5]);
};

const toggle = [
	{ id: 't', type: 'toggle', content: [{ text: 'Title' }] },
	{ id: 'p', type: 'paragraph', content: [{ text: 'after' }] }
];
const callout = [
	{ id: 'c', type: 'callout', data: { icon: '💡' }, content: [{ text: 'Note' }] },
	{ id: 'p', type: 'paragraph', content: [{ text: 'after' }] }
];

/** Click at the end of block `id`'s own text. */
const endOf = async (page: Page, id: string) => {
	const text = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();
	const box = (await text.boundingBox())!;
	await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
	await expect.poll(() => caret(page)).toEqual([null, 0, 4]);
};

test.describe('container bodies', () => {
	test("an open toggle's hint: a click starts the body, typing goes there, undo takes it back", async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		const clock = await pageClock(page);
		await open(page, toggle);
		const block = page.locator('[data-edytor-block="t"]');
		const hint = block.locator('[data-edytor-empty-body]');
		// Closed: the hint is hidden.
		await expect(hint).toBeHidden();
		await block.locator('[data-edytor-toggle-btn]').click();
		await expect(hint).toBeVisible();
		await expect(hint).toHaveText('Empty toggle. Click or drop blocks inside.');
		await hint.click();
		await expect
			.poll(() => outline(page))
			.toEqual([['toggle "Title"', ['paragraph']], 'paragraph "after"']);
		await expect.poll(() => caret(page)).toEqual(['t', 0, 0]);
		await expect(hint).toBeHidden();

		await clock.hold();
		await page.keyboard.type('Inside');
		await clock.release();
		await expect
			.poll(() => outline(page))
			.toEqual([['toggle "Title"', ['paragraph "Inside"']], 'paragraph "after"']);

		await page.keyboard.press(`${modKey}+z`);
		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(() => outline(page)).toEqual(['toggle "Title"', 'paragraph "after"']);
		issues.assertClean();
	});

	test("ArrowDown from a closed toggle's title goes to the block after it", async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, toggle);
		await titleEnd(page);
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => caret(page)).toEqual([null, 1, expect.any(Number)]);
		await expect.poll(() => outline(page)).toEqual(['toggle "Title"', 'paragraph "after"']);
		issues.assertClean();
	});

	test('`>> ` makes an open toggle; Enter after its title goes into its body', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, [{ id: 'a', type: 'paragraph', content: [] }]);
		await page.locator('[data-edytor-block="a"]').click();
		await expect.poll(() => caret(page)).toEqual([null, 0, 0]);
		await page.keyboard.type('>> Title');
		await expect.poll(() => outline(page)).toEqual(['toggle "Title"']);
		const block = page.locator('[data-edytor-block="a"]');
		await expect(block).toHaveAttribute('data-open', 'true');
		await expect(block.locator('[data-edytor-empty-body]')).toBeVisible();
		await page.keyboard.press('Enter');
		await page.keyboard.type('Body');
		await expect.poll(() => outline(page)).toEqual([['toggle "Title"', ['paragraph "Body"']]]);
		issues.assertClean();
	});

	test("Enter at the end of a callout's title goes into its content", async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, callout);
		const title = page.locator('[data-edytor-block="c"] [data-edytor-callout-title]');
		await expect(title).toHaveCSS('font-weight', '600');
		await endOf(page, 'c');
		await page.keyboard.press('Enter');
		await page.keyboard.type('Body');
		await expect
			.poll(() => outline(page))
			.toEqual([['callout "Note"', ['paragraph "Body"']], 'paragraph "after"']);
		issues.assertClean();
	});

	test('a block dropped inside an open toggle nests inside it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, toggle, '&handles=true');
		const toggleBlock = page.locator('[data-edytor-block="t"]');
		await toggleBlock.locator('[data-edytor-toggle-btn]').click();
		const box = (await toggleBlock.boundingBox())!;

		await page.locator('[data-edytor-block="p"]').hover();
		const grip = page.locator('[data-testid="block-handle"][data-block-id="p"]');
		await expect(grip).toBeVisible();
		const g = (await grip.boundingBox())!;

		await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + 60, box.y + box.height * 0.75, { steps: 10 });
		await expect(page.locator('[data-edytor-drop-indicator]')).toHaveAttribute(
			'data-position',
			'inside'
		);
		await page.mouse.up();

		await expect.poll(() => outline(page)).toEqual([['toggle "Title"', ['paragraph "after"']]]);
		issues.assertClean();
	});

	test('a block dropped inside a callout nests inside it', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, callout, '&handles=true');
		const calloutBlock = page.locator('[data-edytor-block="c"]');
		const box = (await calloutBlock.boundingBox())!;

		await page.locator('[data-edytor-block="p"]').hover();
		const grip = page.locator('[data-testid="block-handle"][data-block-id="p"]');
		await expect(grip).toBeVisible();
		const g = (await grip.boundingBox())!;

		await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + 60, box.y + box.height * 0.75, { steps: 10 });
		await expect(page.locator('[data-edytor-drop-indicator]')).toHaveAttribute(
			'data-position',
			'inside'
		);
		await page.mouse.up();

		await expect.poll(() => outline(page)).toEqual([['callout "Note"', ['paragraph "after"']]]);
		issues.assertClean();
	});

	test('the icon picker by mouse: a choice is one undo step', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, callout);
		await endOf(page, 'c');
		const icon = page.locator('[data-edytor-block="c"] [data-edytor-callout-icon]');
		await icon.click();
		const picker = page.getByRole('listbox', { name: 'Callout icons' });
		await expect(picker).toBeVisible();
		await picker.getByRole('option', { name: '🔥' }).click();
		await expect(picker).toHaveCount(0);
		await expect.poll(() => iconOf(page, 'c')).toBe('🔥');
		await expect(icon).toHaveText('🔥');

		await page.locator('[data-edytor]').focus();
		await page.keyboard.press(`${modKey}+z`);
		await expect.poll(() => iconOf(page, 'c')).toBe('💡');
		issues.assertClean();
	});

	test('the icon picker by keyboard: the arrows walk, Enter picks, Escape closes, Remove clears', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, callout);
		await endOf(page, 'c');
		const icon = page.locator('[data-edytor-block="c"] [data-edytor-callout-icon]');
		await icon.click();
		const picker = page.getByRole('listbox', { name: 'Callout icons' });
		await expect(picker).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(picker).toHaveCount(0);
		await expect.poll(() => iconOf(page, 'c')).toBe('💡');

		// Re-open and pick 3rd icon (`❗`) with ArrowRight × 2 + Enter.
		await icon.click();
		await expect(picker).toBeFocused();
		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('ArrowRight');
		await expect(picker.getByRole('option', { name: '❗' })).toHaveAttribute(
			'data-selected',
			'true'
		);
		await page.keyboard.press('Enter');
		await expect(picker).toHaveCount(0);
		await expect.poll(() => iconOf(page, 'c')).toBe('❗');

		// Remove icon via the remove option.
		await icon.click();
		await picker.locator('[data-edytor-callout-icon-remove]').click();
		await expect(picker).toHaveCount(0);
		await expect.poll(() => iconOf(page, 'c')).toBe('');
		await expect(icon).toHaveAttribute('data-empty', '');
		issues.assertClean();
	});
});
