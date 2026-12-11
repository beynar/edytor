import { expect, test, type Page } from './editorTest';
import { modKey, trackPageIssues, waitForEditorReady } from './helpers';

/**
 * Native rectangular multi-cell selection in real browsers:
 * pointer drag across cells, Shift+Click, Shift+Arrow expansion/contraction,
 * `data-edytor-selected="true"` on selected cells, Delete/Backspace clearing
 * text while keeping the grid + 1-step Undo, Mod+B bolding across the rect,
 * Escape collapse, and lossless 2×2 copy/paste.
 */

type V9Editor = {
	doc: {
		block: (id: string) =>
			| {
					type: string;
					data?: Record<string, unknown>;
					runs: readonly ({ text: string; marks?: Record<string, unknown> } | { atom: true })[];
			  }
			| undefined;
		children: (id: string | null) => readonly string[];
		textOf: (id: string) => string;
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

const make3x3Doc = () => ({
	children: [
		{ id: 'P', type: 'paragraph', content: [{ text: 'before' }] },
		{
			id: 'T',
			type: 'table',
			data: { columns: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
			children: [
				{
					id: 'R1',
					type: 'tableRow',
					children: [
						{ id: 'A1', type: 'tableCell', data: { column: 'c1' }, content: [{ text: 'a1' }] },
						{ id: 'B1', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'b1' }] },
						{ id: 'C1', type: 'tableCell', data: { column: 'c3' }, content: [{ text: 'c1' }] }
					]
				},
				{
					id: 'R2',
					type: 'tableRow',
					children: [
						{ id: 'A2', type: 'tableCell', data: { column: 'c1' }, content: [{ text: 'a2' }] },
						{ id: 'B2', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'b2' }] },
						{ id: 'C2', type: 'tableCell', data: { column: 'c3' }, content: [{ text: 'c2' }] }
					]
				},
				{
					id: 'R3',
					type: 'tableRow',
					children: [
						{ id: 'A3', type: 'tableCell', data: { column: 'c1' }, content: [{ text: 'a3' }] },
						{ id: 'B3', type: 'tableCell', data: { column: 'c2' }, content: [{ text: 'b3' }] },
						{ id: 'C3', type: 'tableCell', data: { column: 'c3' }, content: [{ text: 'c3' }] }
					]
				}
			]
		},
		{ id: 'Z', type: 'paragraph', content: [{ text: 'after' }] }
	]
});

const open = async (page: Page) => {
	const dst = encodeURIComponent(JSON.stringify(make3x3Doc()));
	await page.goto(`/test/dom?scenario=table&dst=${dst}`);
	await waitForEditorReady(page, { requireRuntime: true });
};

const grid = (page: Page) =>
	page.evaluate(() => {
		const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
		if (!doc.block('T')) return null;
		return doc.children('T').map((r) => doc.children(r).map((c) => doc.textOf(c)));
	});

const sel = (page: Page) =>
	page.evaluate(() => (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__.selection);

const selectedCellIds = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll('[data-edytor-type="tableCell"][data-edytor-selected="true"]')]
			.map((el) => el.getAttribute('data-edytor-block'))
			.filter(Boolean)
	);

const cellBox = async (page: Page, id: string) =>
	(await page.locator(`[data-edytor-block="${id}"]`).first().boundingBox())!;

const clickCellEnd = async (page: Page, id: string) => {
	const content = page.locator(`[data-edytor-block="${id}"] [data-edytor-content]`).first();
	const r = (await content.boundingBox())!;
	await page.mouse.click(r.x + r.width - 1, r.y + r.height / 2);
	await expect
		.poll(async () => {
			const s = await sel(page);
			return s?.kind === 'range' ? s.focus.block : null;
		})
		.toBe(id);
	await page.keyboard.press('End');
};

test.describe('table: rectangular multi-cell selection', () => {
	test('pointer drag across cells selects rectangle with data-edytor-selected="true" and Shift+Click extends it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);

		const a1 = await cellBox(page, 'A1');
		const b2 = await cellBox(page, 'B2');
		await page.mouse.move(a1.x + a1.width / 2, a1.y + a1.height / 2);
		await page.mouse.down();
		await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2, { steps: 6 });
		await page.mouse.up();

		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'A2', 'B2']);
		await expect.poll(() => sel(page)).toEqual({ kind: 'blocks', ids: ['A1', 'B1', 'A2', 'B2'] });

		// Shift+Click on C2 extends rectangle to 2×3 (A1..C2)
		const c2 = await cellBox(page, 'C2');
		await page.keyboard.down('Shift');
		await page.mouse.click(c2.x + c2.width / 2, c2.y + c2.height / 2);
		await page.keyboard.up('Shift');

		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'C1', 'A2', 'B2', 'C2']);
		issues.assertClean();
	});

	test('Shift+Arrow creates/expands/contracts rectangle, Delete clears text keeping grid, Undo restores, and Escape collapses', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);
		await clickCellEnd(page, 'A1');

		await page.keyboard.press('Shift+ArrowDown');
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'A2']);

		await page.keyboard.press('Shift+ArrowRight');
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'A2', 'B2']);

		// Contract back left
		await page.keyboard.press('Shift+ArrowLeft');
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'A2']);

		// Expand right again to 2×2
		await page.keyboard.press('Shift+ArrowRight');
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'A2', 'B2']);

		// Delete clears all 4 cells while keeping 3×3 grid and selection
		await page.keyboard.press('Backspace');
		await expect
			.poll(() => grid(page))
			.toEqual([
				['', '', 'c1'],
				['', '', 'c2'],
				['a3', 'b3', 'c3']
			]);
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'A2', 'B2']);

		// Single Undo restores all 4 cells atomically
		await page.keyboard.press(`${modKey}+z`);
		await expect
			.poll(() => grid(page))
			.toEqual([
				['a1', 'b1', 'c1'],
				['a2', 'b2', 'c2'],
				['a3', 'b3', 'c3']
			]);

		// Escape collapses back to caret in A1
		await clickCellEnd(page, 'A1');
		await page.keyboard.press('Shift+ArrowDown');
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'A2']);
		await page.keyboard.press('Escape');
		await expect.poll(() => selectedCellIds(page)).toEqual([]);
		await expect
			.poll(() => sel(page))
			.toEqual({
				kind: 'range',
				anchor: { block: 'A1', offset: 0 },
				focus: { block: 'A1', offset: 0 }
			});
		issues.assertClean();
	});

	test('Mod+B bolds every cell in a 2×2 rectangle and copy/paste duplicates it with marks into B2', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page);

		// Drag A1 -> B2 to select 2×2 rectangle
		const a1 = await cellBox(page, 'A1');
		const b2 = await cellBox(page, 'B2');
		await page.mouse.move(a1.x + a1.width / 2, a1.y + a1.height / 2);
		await page.mouse.down();
		await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2, { steps: 6 });
		await page.mouse.up();
		await expect.poll(() => selectedCellIds(page)).toEqual(['A1', 'B1', 'A2', 'B2']);

		// Mod+B bolds all 4 cells in one step
		await page.keyboard.press(`${modKey}+b`);
		const allBold = () =>
			page.evaluate(() => {
				const { doc } = (window as unknown as { __EDYTOR__: V9Editor }).__EDYTOR__;
				return ['A1', 'B1', 'A2', 'B2'].every((id) =>
					(doc.block(id)?.runs ?? []).every((r) => 'atom' in r || r.marks?.bold === true)
				);
			});
		await expect.poll(allBold).toBe(true);
		await expect(page.locator('[data-edytor-block="B2"] strong')).toHaveText('b2');

		// Dispatch copy event to capture TSV, HTML, and lossless Edytor fragment
		const copied = await page.evaluate(() => {
			const host = document.querySelector<HTMLElement>('[data-edytor]')!;
			const data: Record<string, string> = {};
			const ev = new Event('copy', { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(ev, 'clipboardData', {
				value: {
					setData: (k: string, v: string) => {
						data[k] = v;
					}
				}
			});
			host.dispatchEvent(ev);
			return data;
		});
		expect(copied['text/plain']).toBe('a1\tb1\na2\tb2');
		expect(copied['text/html']).toContain('<table>');
		expect(copied['application/x-edytor-fragment']).toBeTruthy();

		// Click B2 and paste the 2×2 rectangle starting at (1, 1) -> overwrites B2, C2, B3, C3
		await clickCellEnd(page, 'B2');
		await page.evaluate((payload) => {
			const host = document.querySelector<HTMLElement>('[data-edytor]')!;
			const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(ev, 'clipboardData', {
				value: {
					files: [],
					types: Object.keys(payload),
					getData: (k: string) => payload[k] ?? ''
				}
			});
			host.dispatchEvent(ev);
		}, copied);

		await expect
			.poll(() => grid(page))
			.toEqual([
				['a1', 'b1', 'c1'],
				['a2', 'a1', 'b1'],
				['a3', 'a2', 'b2']
			]);
		// Bold marks survived lossless fragment paste into C3!
		await expect(page.locator('[data-edytor-block="C3"] strong')).toHaveText('b2');
		issues.assertClean();
	});
});
