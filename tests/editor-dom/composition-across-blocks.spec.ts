import { expect, test, type Page } from './editorTest';
import { readJsonByTestId, trackPageIssues, waitForEditorReady } from './helpers';
import { setDom } from './probe-helpers';

/**
 * A composition over a text range across blocks (`Composition.start`): the
 * range is replaced at `compositionstart` and the IME writes at a parked
 * caret in one text, as over a block selection. Firefox's `insertText` is a
 * composition whose own delete across the blocks joins their elements and
 * removes the render's anchors between them before the change renders (the
 * DST's `dom-block-count` and `dom-text-projection` rows): a dead block's
 * element stayed in the host, or the host's text went missing. Chromium and
 * WebKit send a plain `insertText`, the same document. Expected
 * (hand-authored): the blocks the range spans merge around the text, the
 * DOM holds one element per block, the host is its cells' projection (the
 * fixture's truth check).
 */
const open = async (page: Page, children: unknown[]) => {
	await page.goto(
		`/test/dom?${new URLSearchParams({ scenario: 'dst', dst: JSON.stringify({ children }) })}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
};
/** Each block's text, an atom as `@`. */
const readBlockTexts = async (page: Page) =>
	(
		await readJsonByTestId<{
			children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
		}>(page, 'value')
	).children.map((block) => (block.content ?? []).map((part) => part.text ?? '@').join(''));
const blockCounts = (page: Page) =>
	page.evaluate(() => ({
		dom: document.querySelectorAll('[data-edytor] [data-edytor-block]').length,
		model: (window as Window & { __EDYTOR__?: any }).__EDYTOR__.doc.order().length
	}));

const two = [
	{ id: 'b0', type: 'paragraph', content: [{ text: 'ab' }] },
	{ id: 'b1', type: 'paragraph', content: [{ text: 'cd' }] }
];
const withAtom = [
	{ id: 'b0', type: 'paragraph', content: [{ text: 'ab' }] },
	{
		id: 'b1',
		type: 'paragraph',
		content: [{ text: 'cd' }, { type: 'mention', data: {} }, { text: 'ef' }]
	}
];

const cases = [
	{
		name: 'two lines',
		doc: two,
		anchor: ['b0', 1] as [string, number],
		focus: ['b1', 1] as [string, number],
		texts: ['a漢d']
	},
	{
		name: 'two lines, backward',
		doc: two,
		anchor: ['b1', 1] as [string, number],
		focus: ['b0', 1] as [string, number],
		texts: ['a漢d']
	},
	{
		name: 'over an atom',
		doc: withAtom,
		anchor: ['b0', 1] as [string, number],
		focus: ['b1', 4] as [string, number],
		texts: ['a漢f']
	},
	{
		name: 'before an atom',
		doc: withAtom,
		anchor: ['b0', 1] as [string, number],
		focus: ['b1', 1] as [string, number],
		texts: ['a漢d@ef']
	}
] as const;

test.describe('composition over a range across blocks', () => {
	for (const { name, doc, anchor, focus, texts } of cases) {
		test(`insertText: ${name}`, async ({ page }) => {
			const issues = trackPageIssues(page);
			await open(page, [...doc]);
			await setDom(page, anchor, focus);
			await page.keyboard.insertText('漢');
			await expect.poll(() => readBlockTexts(page)).toEqual(texts);
			await expect.poll(() => blockCounts(page)).toEqual({ dom: 1, model: 1 });
			issues.assertClean();
		});
	}
});
