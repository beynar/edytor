/**
 * P8 — a 5,000-block page with the long-page switch, the `edytor-long-page`
 * class (`components/Edytor.svelte`): top-level blocks
 * carry `content-visibility: auto`, so the browser skips rendering the
 * blocks off screen. What must keep working over skipped
 * blocks, in every engine:
 *
 * - the rule applies to top-level blocks only;
 * - the native caret reaches the last block (Cmd/Ctrl+End) and typing lands
 *   there, in view (scroll-to-caret);
 * - a text selection across thousands of skipped blocks deletes them;
 * - find-in-page (`window.find`) reaches a skipped block's text;
 * - a far block's handle mounts once it nears the viewport (the handles'
 *   near band, one screen above and below, measured on the overlay's
 *   frames), aligned with its block, and drags it; only the band's blocks
 *   have one;
 * - a remote caret in a skipped block shows at its text once scrolled to.
 *
 * IME over a skipped block is the cdp lane's (`large-page.cdp.spec.ts`).
 */
import { expect, test, type Page } from './editorTest';
import { dragTo, recordDrag } from './helpers';

const open = async (page: Page, query = '') => {
	await page.goto(`/test/large?${query}`);
	await page.waitForFunction(() => '__large' in window, null, { timeout: 60_000 });
};

/** The visible view's block (a `peer=1` page holds a hidden second view). */
const block = (page: Page, id: string) =>
	page.locator(`main > [data-edytor] [data-edytor-block="${id}"]`);
const textOf = (page: Page, id: string) =>
	block(page, id).locator('[data-edytor-content]').first();

/** The top-level block ids, read through the editor. */
const rootIds = (page: Page) =>
	page.evaluate(() =>
		(window as unknown as { __edytor: { doc: { children(parent: null): string[] } } }).__edytor.doc.children(
			null
		)
	);

/** The block the editor's selection value focuses. */
const focusBlock = (page: Page) =>
	page.evaluate(() => {
		const sel = (window as unknown as { __edytor: any }).__edytor.selection;
		return sel?.kind === 'range' ? (sel.focus.block as string) : null;
	});

const inViewport = (page: Page, id: string) =>
	page.evaluate((id) => {
		const rect = document
			.querySelector(`main > [data-edytor] [data-edytor-block="${id}"]`)!
			.getBoundingClientRect();
		return rect.top >= 0 && rect.bottom <= window.innerHeight && rect.height > 0;
	}, id);

test.describe('P8 — a large page with content-visibility', () => {
	test.setTimeout(120_000);

	test('the long-page switch: top-level blocks skip rendering off screen and remember their height; without it, neither', async ({
		page
	}) => {
		await open(page);
		const styleOf = (id: string) =>
			page.evaluate((id) => {
				const style = getComputedStyle(document.querySelector(`[data-edytor-block="${id}"]`)!);
				return [style.contentVisibility, style.containIntrinsicBlockSize];
			}, id);
		expect(await styleOf('b0')).toEqual(['auto', 'auto 32px']);
		expect(await styleOf('b4999')).toEqual(['auto', 'auto 32px']);
		expect(await page.locator('[data-edytor-block]').count()).toBe(5000);
		// Without the switch: rendered as usual, and no remembered height for the browser to track.
		await open(page, 'cv=0');
		expect(await styleOf('b4999')).toEqual(['visible', 'none']);
	});

	test('the native caret reaches the last block; typing lands there, in view', async ({ page }) => {
		await open(page, process.env.P8_CV === '0' ? 'cv=0' : '');
		await textOf(page, 'b1').click();
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
		// The editor adopts the browser's caret move (its selectionchange) before the key.
		await expect.poll(() => focusBlock(page)).toBe('b4999');
		await page.keyboard.type('!');
		await expect
			.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-edytor')))
			.toBe(true);
		// (WebKit's Cmd+ArrowDown stops at the last line's start, the others at its end.)
		await expect(textOf(page, 'b4999')).toHaveText(/^!|!$/);
		// Scroll-to-caret: the caret's line is on screen, to a subpixel (the block may run past the bottom edge).
		await expect
			.poll(() =>
				page.evaluate(() => {
					const rect = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
					return rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight + 1;
				})
			)
			.toBe(true);
	});

	test('a text selection across 4,000 skipped blocks deletes them', async ({ page }) => {
		await open(page, process.env.P8_CV === '0' ? 'cv=0' : '');
		await textOf(page, 'b2').click();
		await page.keyboard.press('End');
		await block(page, 'b4002').scrollIntoViewIfNeeded();
		const target = (await textOf(page, 'b4002').boundingBox())!;
		await page.keyboard.down('Shift');
		await page.mouse.click(target.x + 2, target.y + target.height / 2);
		await page.keyboard.up('Shift');
		// The editor adopts the native range (its selectionchange), from b2 to a block 4,000 below.
		const focus = await expect
			.poll(() =>
				page.evaluate(() => {
					const sel = (window as unknown as { __edytor: any }).__edytor.selection;
					return sel?.kind === 'range' && sel.anchor.block === 'b2' ? sel.focus.block : null;
				})
			)
			.toMatch(/^b40\d\d$/)
			.then(() =>
				page.evaluate(
					() => (window as unknown as { __edytor: any }).__edytor.selection.focus.block as string
				)
			);
		await page.keyboard.press('Backspace');
		const gone = Number(focus.slice(1)) - 3;
		await expect.poll(async () => (await rootIds(page)).length).toBe(5000 - gone - 1);
		const ids = await rootIds(page);
		expect(ids.slice(0, 3)).toEqual(['b0', 'b1', 'b2']);
		expect(ids).not.toContain('b3');
		expect(ids).not.toContain(focus);
		expect(ids).toContain(`b${Number(focus.slice(1)) + 1}`);
	});

	test('find-in-page reaches a skipped block’s text', async ({ page }) => {
		await open(page);
		const found = await page.evaluate(() => {
			const find = (window as unknown as { find?: (s: string) => boolean }).find;
			if (typeof find !== 'function') return null;
			return find.call(window, 'Block 4321 ');
		});
		test.skip(found === null, 'this engine has no window.find');
		expect(found).toBe(true);
		const where = await page.evaluate(() => {
			const node = window.getSelection()?.anchorNode;
			return (node instanceof Element ? node : node?.parentElement)
				?.closest('[data-edytor-block]')
				?.getAttribute('data-edytor-block');
		});
		expect(where).toBe('b4321');
		// The match is shown: its block is rendered and on screen.
		await expect.poll(() => inViewport(page, 'b4321')).toBe(true);
	});

	test('a far block’s handle mounts on hover, aligned with it, and drags it', async ({ page }) => {
		await open(page);
		// Mid-viewport: a drag near an edge would auto-scroll the page under the pointer.
		await block(page, 'b3001').evaluate((node) => node.scrollIntoView({ block: 'center' }));
		const box = (await textOf(page, 'b3001').boundingBox())!;
		await page.mouse.move(box.x + 10, box.y + box.height / 2);
		const handle = page.locator('[data-testid="block-handle"][data-block-id="b3001"]');
		await expect(handle).toBeVisible();
		// The hovered block's handle sits on its first text row.
		const aligned = () =>
			page.evaluate(() => {
				const text = document
					.querySelector('[data-edytor-block="b3001"] [data-edytor-content]')!
					.getBoundingClientRect();
				const h = document.querySelector('[data-testid="block-handle"][data-block-id="b3001"]');
				if (!h) return false;
				const r = h.getBoundingClientRect();
				return (
					r.width > 0 &&
					Math.abs(r.top + r.height / 2 - (text.top + 12)) <= 6 &&
					r.right <= text.left
				);
			});
		await expect.poll(aligned).toBe(true);
		// Drag b3001 below b3003.
		const gripBox = (await handle.boundingBox())!;
		const grip = { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 };
		const below = (await block(page, 'b3003').boundingBox())!;
		await recordDrag(page);
		await page.mouse.move(grip.x, grip.y);
		await page.mouse.down();
		// Each move waits for the page to handle it (Chromium answers a drag move first):
		// a release right after the last move would drop at an earlier placement.
		const to = { x: below.x + 8, y: below.y + below.height * 0.8 };
		for (let step = 1; step <= 12; step++)
			await dragTo(
				page,
				grip.x + ((to.x - grip.x) * step) / 12,
				grip.y + ((to.y - grip.y) * step) / 12
			);
		// Released over b3003's lower part (left of the 24px nest zone) as it is laid out now.
		const now = (await block(page, 'b3003').boundingBox())!;
		await dragTo(page, now.x + 8, now.y + now.height * 0.8);
		await page.mouse.up();
		await expect
			.poll(async () => {
				const ids = await rootIds(page);
				return ids.slice(ids.indexOf('b3000'), ids.indexOf('b3000') + 4);
			})
			.toEqual(['b3000', 'b3002', 'b3003', 'b3001']);
	});

	test('only one floating handle mounts on hover even on a 5,000-block page', async ({ page }) => {
		await open(page);
		await textOf(page, 'b1').hover();
		await expect(page.locator('[data-testid="block-handle"][data-block-id="b1"]')).toBeVisible();
		expect(await page.locator('[data-testid="block-handle"]').count()).toBeLessThanOrEqual(1);

		await block(page, 'b2500').evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await textOf(page, 'b2500').hover();
		await expect(page.locator('[data-testid="block-handle"][data-block-id="b2500"]')).toBeVisible();
		expect(await page.locator('[data-testid="block-handle"]').count()).toBeLessThanOrEqual(1);
	});

	test('a remote caret in a skipped block shows at its text once scrolled to', async ({ page }) => {
		await open(page, 'peer=1');
		await page.evaluate(() => {
			const peer = (window as unknown as { __peer: any }).__peer;
			peer.setSelection({
				kind: 'range',
				anchor: { block: 'b4000', offset: 6 },
				focus: { block: 'b4000', offset: 6 }
			});
		});
		const cursor = page.locator('[data-edytor-remote-caret]');
		await expect.poll(() => cursor.count()).toBeGreaterThan(0);
		await block(page, 'b4000').scrollIntoViewIfNeeded();
		await expect
			.poll(() =>
				page.evaluate(() => {
					const caret = document
						.querySelector('[data-edytor-remote-caret]')!
						.getBoundingClientRect();
					const text = document
						.querySelector(
							'main > [data-edytor] [data-edytor-block="b4000"] [data-edytor-content]'
						)!
						.getBoundingClientRect();
					return (
						caret.height > 0 &&
						caret.top >= text.top - 4 &&
						caret.bottom <= text.bottom + 4 &&
						caret.left > text.left &&
						caret.left < text.right
					);
				})
			)
			.toBe(true);
	});
});
