import { expect, test, type Page } from './editorTest';
import { waitForEditorReady } from './helpers';

/**
 * Leaving a code block by keyboard in real browsers. Enter in the code
 * block's empty last line leaves it (the line goes); ArrowDown in its last
 * line goes below it, creating a paragraph when nothing follows
 * (`nav.trailing.exit`, navigation's rule for every kind). The jsdom rows
 * are `src/tests/fixtures/dom/code-exit.test.tsx`.
 */
const code = (...lines: string[]) => ({
	id: 'c',
	type: 'code',
	content: [{ text: lines.join('\n') }]
});

const open = async (page: Page, children: unknown[]) => {
	await page.goto(`/test/dom?scenario=dst&dst=${encodeURIComponent(JSON.stringify({ children }))}`);
	await waitForEditorReady(page, { requireRuntime: true });
};

/** The type of the block holding the model caret. */
const caretKind = (page: Page) =>
	page.evaluate(() => {
		const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
		const sel = ed.selection;
		return sel?.kind === 'range' ? ed.doc.block(sel.anchor.block)?.type : null;
	});

const shape = (page: Page) =>
	page.evaluate(() => {
		const edytor = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
		return edytor.doc.toJSON().children.map((block: any) => {
			const text = (block.runs ?? [])
				.map((p: any) => ('atom' in p ? '@' : (p.text ?? '')))
				.join('');
			return block.type === 'code' ? `code[${text.replace(/\n/g, '|')}]` : `${block.type}:${text}`;
		});
	});

/** Click at the end of block `id` and wait until the model holds that caret. */
const endOf = async (page: Page, id: string) => {
	const length = await page.evaluate((blockId) => {
		const ed = (window as unknown as { __EDYTOR__: any }).__EDYTOR__;
		const len = ed.doc.lengthOf(blockId);
		ed.setSelection({
			kind: 'range',
			anchor: { block: blockId, offset: len },
			focus: { block: blockId, offset: len }
		});
		document.querySelector<HTMLElement>('[data-edytor]')?.focus();
		return len;
	}, id);
	await expect
		.poll(() =>
			page.evaluate(() => {
				const sel = (window as unknown as { __EDYTOR__: any }).__EDYTOR__.selection;
				if (sel?.kind !== 'range') return null;
				return [
					sel.anchor.block,
					sel.anchor.offset,
					sel.anchor.block === sel.focus.block && sel.anchor.offset === sel.focus.offset
				];
			})
		)
		.toEqual([id, length, true]);
};

test.describe('leaving a code block', () => {
	test('Enter twice at the end of the code leaves it; typing goes below', async ({ page }) => {
		await open(page, [code('let a = 1;')]);
		await endOf(page, 'c');
		await page.keyboard.press('Enter');
		await expect.poll(() => shape(page)).toEqual(['code[let a = 1;|]']);
		await page.keyboard.press('Enter');
		await page.keyboard.type('after');
		await expect.poll(() => shape(page)).toEqual(['code[let a = 1;]', 'paragraph:after']);
	});

	test('ArrowDown on the last line with nothing after creates a paragraph', async ({ page }) => {
		await open(page, [code('a', 'bc')]);
		await endOf(page, 'c');
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => caretKind(page)).toBe('paragraph');
		await page.keyboard.type('x');
		await expect.poll(() => shape(page)).toEqual(['code[a|bc]', 'paragraph:x']);
	});

	test('ArrowDown on the last line goes to the block after', async ({ page }) => {
		await open(page, [
			code('a', 'bc'),
			{ id: 'p', type: 'paragraph', content: [{ text: 'next' }] }
		]);
		await endOf(page, 'c');
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => caretKind(page)).toBe('paragraph');
		await page.keyboard.type('x');
		await expect
			.poll(() => shape(page))
			.toEqual(expect.arrayContaining(['code[a|bc]', expect.stringMatching(/^paragraph:.*x/)]));
		expect((await shape(page)).length).toBe(2);
	});
});
