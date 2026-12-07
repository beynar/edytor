/**
 * Contract `doc.empty.virtual` (2026-09-28) in real browsers: an emptied
 * document shows a virtual paragraph with the caret in it; nothing is written
 * for it; the first keystrokes create a real block holding them, in one
 * update. In one editor (the last block deleted by a write the view did not
 * issue) and across two contexts on one websocket room (each peer deletes one
 * of the last two blocks while the room is held). Expected values are the
 * contract's, hand-written.
 */
import { expect, test, type Page } from './editorTest';
import { b, domSelection, model, open, openRoom } from './probe-helpers';

type EdytorWindow = Window & { __EDYTOR__?: any };

/** The document (not the view's lens): its blocks as written. */
const written = (page: Page) =>
	page.evaluate(() =>
		(window as EdytorWindow).__EDYTOR__.doc
			.toJSON()
			.children.map((block: { id?: string; runs?: { text?: string }[] }) => [
				block.id ?? '',
				(block.runs ?? []).map((c) => c.text ?? '').join('')
			])
	);

/** What the view shows: its block ids and whether the empty-document placeholder is shown. */
const view = (page: Page) =>
	page.evaluate(() => ({
		empty: Boolean(document.querySelector('[data-edytor-empty]')),
		blocks: Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-block]')).map(
			(node) => node.getAttribute('data-edytor-block')
		)
	}));

test.describe('doc.empty.virtual', () => {
	test('one editor: the emptied document shows an empty placeholder; typing materializes a real block', async ({
		page
	}) => {
		await open(page, [b('a', 'alpha')]);
		await page.locator('[data-edytor-block="a"] [data-edytor-content]').click();
		// A write this view did not issue (a peer's, an API call) deletes the last block.
		await page.evaluate(() =>
			(window as EdytorWindow).__EDYTOR__.transact((tx: any) => tx.remove(['a']), 'remote')
		);
		await expect.poll(() => written(page)).toEqual([]);
		await expect.poll(() => view(page)).toEqual({ empty: true, blocks: [] });
		await page.locator('[data-edytor-empty]').click();
		await page.keyboard.type('hi');
		await expect.poll(async () => (await written(page)).map(([, t]) => t)).toEqual(['hi']);
		const [[id]] = await written(page);
		expect((await view(page)).empty).toBe(false);
		expect(await model(page)).toMatchObject([{ id, text: 'hi' }]);
		expect((await domSelection(page))?.dom).toBe(`${id}@2->${id}@2`);
	});

	test('two contexts delete the last two blocks concurrently: both show empty placeholder; typing reaches the other', async ({
		browser,
		baseURL
	}) => {
		const room = await openRoom(browser, baseURL, [b('a', 'alpha'), b('z', 'omega')]);
		try {
			const [one, two] = room.pages as [Page, Page];
			for (const [page, id] of [
				[one, 'a'],
				[two, 'z']
			] as const)
				await page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).click();
			room.relay.hold(room.room);
			// Each peer deletes the block the other keeps (its block selection, Backspace).
			for (const [page, id] of [
				[one, 'z'],
				[two, 'a']
			] as const) {
				await page.evaluate((target) => {
					const edytor = (window as EdytorWindow).__EDYTOR__;
					edytor.setSelection({ kind: 'blocks', ids: [target] });
				}, id);
				await page.locator('[data-edytor]').press('Backspace');
			}
			await expect.poll(() => written(one)).toEqual([['a', 'alpha']]);
			await expect.poll(() => written(two)).toEqual([['z', 'omega']]);
			room.relay.release(room.room);
			for (const page of [one, two]) {
				await expect.poll(() => written(page)).toEqual([]);
				await expect.poll(() => view(page)).toEqual({ empty: true, blocks: [] });
			}
			await one.locator('[data-edytor-empty]').click();
			await one.keyboard.type('back');
			for (const page of [one, two])
				await expect.poll(async () => (await written(page)).map(([, t]) => t)).toEqual(['back']);
			await expect.poll(async () => (await view(two)).empty).toBe(false);
		} finally {
			await room.close();
		}
	});
});
