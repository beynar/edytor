/**
 * arch-v2 — checkpoint V6 rows, browser lane (three engines): one ordered
 * stream of caret stops for the horizontal navigation keys (R9, §2.4, §4.3
 * `session/navigation`, L53). The dom lane holds the model rows
 * (`src/tests/fixtures/dom/caret-navigation.test.tsx`); these need a
 * real engine: its computed direction (RTL), its native in-text movement,
 * and the display of the value the stream selected.
 *
 * - RTL rows: arrows and word keys resolve their logical direction once, from
 *   the focus text's computed direction — a word key moves visually like an
 *   arrow (the reference moved word keys logically: red).
 * - Skipping non-displayable content: a collapsed toggle's body is no stop.
 * - Atoms at block edges: a selected atom that ends a block extends across
 *   the edge.
 *
 * Expected values come from the plan rows and the key contract (K9, K10),
 * never from running the code.
 */
import { expect, test, type Page } from './editorTest';
import {
	getWordKey,
	setReverseSelectionByTextIndex,
	setSelectionByTextIndex,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

type Part = string | '@';
const p = (...content: Part[]) => ({
	type: 'paragraph',
	content: content.map((part) => (part === '@' ? { type: 'mention', data: {} } : { text: part }))
});

const open = async (page: Page, children: unknown[], dir: 'ltr' | 'rtl' = 'ltr') => {
	await page.goto(
		`/test/dom?scenario=v6&dir=${dir}&dst=${encodeURIComponent(JSON.stringify({ children }))}`
	);
	await waitForEditorReady(page, { requireRuntime: true });
};

/** The selection as [block index in document order, display offset] (the plan's coordinates). */
const readStops = (page: Page) =>
	page.evaluate(() => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		const sel = edytor.selection;
		const ids: string[] = [...edytor.doc.order()];
		if (!sel) return { kind: 'none', start: null, end: null, collapsed: true, reversed: false };
		if (sel.kind === 'blocks') {
			return { kind: 'blocks', start: null, end: null, collapsed: false, reversed: false };
		}
		const ai = ids.indexOf(sel.anchor.block);
		const fi = ids.indexOf(sel.focus.block);
		const reversed = ai > fi || (ai === fi && sel.anchor.offset > sel.focus.offset);
		const start = reversed ? sel.focus : sel.anchor;
		const end = reversed ? sel.anchor : sel.focus;
		const collapsed = start.block === end.block && start.offset === end.offset;
		return {
			kind: 'text',
			start: [ids.indexOf(start.block), start.offset],
			end: [ids.indexOf(end.block), end.offset],
			collapsed,
			reversed
		};
	});

const expectStops = (page: Page, expected: Record<string, unknown>) =>
	expect.poll(() => readStops(page)).toMatchObject(expected);

const caretAt = (block: number, offset: number) => ({
	kind: 'text',
	start: [block, offset],
	end: [block, offset],
	collapsed: true
});

/** Two RTL paragraphs: `אבג דהו` (words of 3 at 0–3 and 4–7), then `זחט`. */
const RTL = [p('אבג דהו'), p('זחט')];

test.describe('V6 — RTL: one logical direction per key, from the focus text', () => {
	test('a word key moves visually in an RTL paragraph (Left = forward)', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, RTL, 'rtl');
		const word = await getWordKey(page);
		await setSelectionByTextIndex(page, 0, 3);
		await expectStops(page, caretAt(0, 3));
		await page.keyboard.press(`${word}+ArrowLeft`);
		await expectStops(page, caretAt(0, 7));
		await page.keyboard.press(`${word}+ArrowRight`);
		await expectStops(page, caretAt(0, 4));
		issues.assertClean();
	});

	test('ArrowLeft at an RTL block end crosses forward; ArrowRight comes back', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, RTL, 'rtl');
		await setSelectionByTextIndex(page, 0, 7);
		await page.keyboard.press('ArrowLeft');
		await expectStops(page, caretAt(1, 0));
		await page.keyboard.press('ArrowRight');
		await expectStops(page, caretAt(0, 7));
		issues.assertClean();
	});

	test('Shift+ArrowLeft at an RTL range focus at the block end extends forward', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, RTL, 'rtl');
		await setSelectionByTextIndex(page, 0, 4, 0, 7);
		await expectStops(page, { start: [0, 4], end: [0, 7], collapsed: false });
		await page.keyboard.press('Shift+ArrowLeft');
		await expectStops(page, { kind: 'text', start: [0, 4], end: [1, 0], reversed: false });
		issues.assertClean();
	});
});

test.describe('V6 — the stream skips non-displayable content', () => {
	const TOGGLE = [
		p('before'),
		{ type: 'toggle', content: [{ text: 'sum' }], children: [p('one'), p('two')] },
		p('after')
	];

	test('ArrowRight at a collapsed toggle summary end lands after the toggle', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, TOGGLE);
		// Text elements in DOM order: before 0, sum 1, one 2, two 3, after 4.
		await setSelectionByTextIndex(page, 1, 3);
		await page.keyboard.press('ArrowRight');
		// Document order: before 0, toggle 1, one 2, two 3, after 4.
		await expectStops(page, caretAt(4, 0));
		await page.keyboard.press('ArrowLeft');
		await expectStops(page, caretAt(1, 3));
		issues.assertClean();
	});
});

test.describe('V6 — atoms at block edges', () => {
	const EDGES = [p('ab'), p('y', '@', ''), p('cd')];

	test('a selected atom that ends a block extends across the edge with Shift+ArrowRight', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, EDGES);
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const id = ed.doc.children(null)[1];
			ed.setSelection({
				kind: 'range',
				anchor: { block: id, offset: 1 },
				focus: { block: id, offset: 1 }
			});
			document.querySelector<HTMLElement>('[data-edytor]')?.focus();
		});
		await page.keyboard.press('Shift+ArrowRight');
		await expectStops(page, { kind: 'text', start: [1, 1], end: [1, 2] });
		await page.keyboard.press('Shift+ArrowRight');
		await expectStops(page, { kind: 'text', start: [1, 1], end: [2, 0], reversed: false });
		issues.assertClean();
	});

	test('a reversed range focus after an atom that starts a block steps over it', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		await open(page, [p('ab'), p('', '@', 'xy')]);
		await page.evaluate(() => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const id = ed.doc.children(null)[1];
			ed.setSelection({
				kind: 'range',
				anchor: { block: id, offset: 3 },
				focus: { block: id, offset: 1 }
			});
			document.querySelector<HTMLElement>('[data-edytor]')?.focus();
		});
		await expectStops(page, { start: [1, 1], end: [1, 3], reversed: true });
		await page.keyboard.press('Shift+ArrowLeft');
		await expectStops(page, { kind: 'text', start: [1, 0], end: [1, 3], reversed: true });
		await page.keyboard.press('Shift+ArrowLeft');
		await expectStops(page, { kind: 'text', start: [0, 2], end: [1, 3], reversed: true });
		issues.assertClean();
	});
});

/** V6 follow-up: vertical extension moves the focus; an atom selection keeps its anchor side. */
test.describe('V6 follow-up — focus-moving vertical extension, anchored atom selection', () => {
	test('Shift+ArrowDown then Shift+ArrowUp returns to the original caret', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, [p('abcdef'), p('ghijkl'), p('mnopqr')]);
		await page.addStyleTag({ content: '[data-edytor] { font-family: monospace; }' });
		await setSelectionByTextIndex(page, 1, 3);
		await page.keyboard.press('Shift+ArrowDown');
		await expectStops(page, { start: [1, 3], end: [2, 3], reversed: false });
		await page.keyboard.press('Shift+ArrowUp');
		await expectStops(page, caretAt(1, 3));
		await page.keyboard.press('Shift+ArrowUp');
		await expectStops(page, { start: [0, 3], end: [1, 3], reversed: true });
		issues.assertClean();
	});

	for (const [first, second, offset] of [
		['ArrowRight', 'ArrowLeft', 2],
		['ArrowLeft', 'ArrowRight', 3]
	] as const)
		test(`caret ${offset === 2 ? 'before' : 'after'} an atom: Shift+${first} selects it, Shift+${second} shrinks back`, async ({
			page
		}) => {
			const issues = trackPageIssues(page);
			await open(page, [p('ab', '@', 'cd')]);
			await page.evaluate((off) => {
				const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				const id = ed.doc.children(null)[0];
				ed.setSelection({
					kind: 'range',
					anchor: { block: id, offset: off },
					focus: { block: id, offset: off }
				});
				document.querySelector<HTMLElement>('[data-edytor]')?.focus();
			}, offset);
			await expectStops(page, caretAt(0, offset));
			await page.keyboard.press(`Shift+${first}`);
			await expectStops(page, { kind: 'text', start: [0, 2], end: [0, 3] });
			await page.keyboard.press(`Shift+${second}`);
			await expectStops(page, caretAt(0, offset));
			issues.assertClean();
		});
});

/**
 * A soft break (`\n`) that ends a mark run (DST seed 29, Firefox
 * `move-produced-no-effect`): the caret after it sits at the end of the break's
 * DOM text node, and the next run starts the next line in another node. Both
 * DOM positions are the same visual caret, so a native step from there only
 * changes node and the key moves nothing. The K9 contract holds on every
 * engine: an arrow moves the caret one grapheme, its Shift variant moves the
 * focus one grapheme and keeps the anchor.
 */
test.describe('V6 — a grapheme step after a soft break that ends a mark run', () => {
	// One text `A\n.x` (display offsets 0–4): `A\n` plain, `.x` italic.
	const BREAK = [
		{
			type: 'paragraph',
			content: [{ text: 'A\n' }, { text: '.x', marks: { italic: true } }]
		}
	];

	test('Shift+ArrowRight extends past the first character of the next line', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, BREAK);
		await setSelectionByTextIndex(page, 0, 2);
		await expectStops(page, caretAt(0, 2));
		await page.keyboard.press('Shift+ArrowRight');
		await expectStops(page, { kind: 'text', start: [0, 2], end: [0, 3], reversed: false });
		await page.keyboard.press('Shift+ArrowRight');
		await expectStops(page, { kind: 'text', start: [0, 2], end: [0, 4], reversed: false });
		await page.keyboard.press('Shift+ArrowLeft');
		await page.keyboard.press('Shift+ArrowLeft');
		await expectStops(page, caretAt(0, 2));
		await page.keyboard.press('Shift+ArrowLeft');
		await expectStops(page, { kind: 'text', start: [0, 1], end: [0, 2], reversed: true });
		issues.assertClean();
	});

	test('ArrowRight moves past the first character of the next line', async ({ page }) => {
		const issues = trackPageIssues(page);
		await open(page, BREAK);
		await setSelectionByTextIndex(page, 0, 2);
		await expectStops(page, caretAt(0, 2));
		await page.keyboard.press('ArrowRight');
		await expectStops(page, caretAt(0, 3));
		await page.keyboard.press('ArrowLeft');
		await expectStops(page, caretAt(0, 2));
		await page.keyboard.press('ArrowLeft');
		await expectStops(page, caretAt(0, 1));
		issues.assertClean();
	});
});
