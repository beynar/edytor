import { expect, test, type Page } from './editorTest';
import { trackPageIssues, waitForEditorReady } from './helpers';

/**
 * The pointer drag ghost (`src/lib/plugins/dnd.ts`): dragging a block's grip
 * mounts a live `[data-edytor-drag-preview="true"]` clone of the dragged block(s)
 * on `document.body` (scaled, non-editable, pointer-events: none), and removes
 * it on release or Escape.
 */

type Recorded = {
	types: string[];
	text: string;
	editableCount: number;
	draggingAttrCount: number;
	transform: string;
	opacity: string;
	pointerEvents: string;
	ariaHidden: string | null;
	width: number;
	height: number;
	hasNestedChild: boolean;
};

const kid = (id: string) => ({ id, type: 'paragraph', content: [{ text: id }] });
const children = [
	{ id: 'T', type: 'heading', data: { level: 1 }, content: [{ text: 'Title' }] },
	{ id: 'a', type: 'paragraph', content: [{ text: 'alpha' }], children: [kid('nested')] },
	{ id: 'b', type: 'paragraph', content: [{ text: 'beta' }] },
	{ id: 'c', type: 'paragraph', content: [{ text: 'gamma' }] }
];

const open = async (page: Page) => {
	await page.goto(
		`/test/dom?scenario=dst&handles=true&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
	await page.addStyleTag({
		content: '[data-edytor] { width: 640px; margin-inline-start: 96px }'
	});
};

/** Hover `id`, grab its grip, drag far enough to mount the preview, inspect it, then release. */
const dragGripAndReadPreview = async (page: Page, id: string): Promise<Recorded> => {
	await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first().hover();
	const grip = page.locator(`[data-testid="block-handle"][data-block-id="${id}"]`);
	await expect(grip).toBeVisible();
	const box = (await grip.boundingBox())!;
	const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

	await page.mouse.move(at.x, at.y);
	await page.mouse.down();
	await page.mouse.move(at.x + 6, at.y + 8, { steps: 3 });
	await page.mouse.move(at.x + 12, at.y + 30, { steps: 4 });

	const preview = page.locator('[data-edytor-drag-preview="true"]');
	await expect(preview).toHaveCount(1);

	const recorded = await preview.evaluate((node) => {
		const el = node as HTMLElement;
		const clones = [...el.children] as HTMLElement[];
		const style = getComputedStyle(el);
		const rect = el.getBoundingClientRect();
		return {
			types: clones.map((c) => c.dataset.edytorType ?? ''),
			text: [...el.querySelectorAll('*')]
				.flatMap((n) => [...n.childNodes])
				.filter((n) => n.nodeType === Node.TEXT_NODE)
				.map((n) => n.textContent?.replace(/[\s\u200B]+/g, ' ').trim())
				.filter(Boolean)
				.join(' '),
			editableCount: el.querySelectorAll('[contenteditable]').length,
			draggingAttrCount: el.querySelectorAll('[data-edytor-dragging]').length,
			transform: style.transform,
			opacity: style.opacity,
			pointerEvents: style.pointerEvents,
			ariaHidden: el.getAttribute('aria-hidden'),
			width: rect.width,
			height: rect.height,
			hasNestedChild: Boolean(
				clones[0]?.querySelector('[data-edytor-children] [data-edytor-block="nested"]')
			)
		};
	});

	await page.mouse.up();
	await expect(preview).toHaveCount(0);
	return recorded;
};

test.describe('the drag ghost', () => {
	test('one block: its cloned copy with its children, scaled, non-editable', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const preview = await dragGripAndReadPreview(page, 'a');
		expect(preview).toMatchObject({
			types: ['paragraph'],
			text: 'alpha nested',
			editableCount: 0,
			draggingAttrCount: 0,
			transform: 'matrix(0.85, 0, 0, 0.85, 0, 0)',
			opacity: '0.65',
			pointerEvents: 'none',
			ariaHidden: 'true'
		});
		expect(preview.width).toBeGreaterThan(100);
		expect(preview.height).toBeGreaterThan(20);
		expect(preview.hasNestedChild).toBe(true);
		issues.assertClean();
	});

	test('one selected block: shows its preview', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['b'] });
		});
		const preview = await dragGripAndReadPreview(page, 'b');
		expect(preview).toMatchObject({
			types: ['paragraph'],
			text: 'beta',
			editableCount: 0
		});
		issues.assertClean();
	});

	test('heading block preserves its heading type and text in the preview', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		const preview = await dragGripAndReadPreview(page, 'T');
		expect(preview).toMatchObject({
			types: ['heading'],
			text: 'Title',
			editableCount: 0
		});
		issues.assertClean();
	});

	test('several selected blocks: copied in document order', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page);
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			ed.setSelection({ kind: 'blocks', ids: ['c', 'b'] });
		});
		const preview = await dragGripAndReadPreview(page, 'b');
		expect(preview).toMatchObject({
			types: ['paragraph', 'paragraph'],
			text: 'beta gamma',
			editableCount: 0,
			transform: 'matrix(0.85, 0, 0, 0.85, 0, 0)'
		});
		issues.assertClean();
	});
});
