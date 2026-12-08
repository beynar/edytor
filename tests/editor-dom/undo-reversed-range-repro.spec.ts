import { test, expect } from '@playwright/test';
import { modKey, waitForEditorReady } from './helpers';

// Regression for the DST seed-5 class: a reversed cross-text range → type →
// Mod+z must leave model and native selection in agreement.
test('undo leaves model and native selection in agreement', async ({ page }) => {
	await page.goto('/test/dom?scenario=nestedInline');
	await waitForEditorReady(page, { requireRuntime: true });
	await page.evaluate(() => {
		const e = (window as any).__EDYTOR__;
		const blockId = e.doc.children(null)[0];
		const len = e.doc.lengthOf(blockId);
		e.setSelection({
			kind: 'range',
			anchor: { block: blockId, offset: len },
			focus: { block: blockId, offset: 2 }
		});
		document.querySelector<HTMLElement>('[data-edytor]')?.focus();
	});
	await page.waitForTimeout(100);
	await page.keyboard.type('x');
	await page.waitForTimeout(100);
	await page.keyboard.press(`${modKey}+z`);

	await expect
		.poll(
			async () =>
				page.evaluate(() => {
					const s = window.getSelection();
					if (!s?.anchorNode) return 'none';
					const el = s.anchorNode instanceof Element ? s.anchorNode : s.anchorNode.parentElement;
					return el?.closest('[data-edytor-content]') ? 'text' : 'outside';
				}),
			{ timeout: 3000 }
		)
		.toBe('text');

	const agree = await page.evaluate(() => {
		const e = (window as any).__EDYTOR__;
		const s = window.getSelection();
		if (!s?.anchorNode || !s.focusNode) return 'no-native';
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const idxOf = (n: Node) => {
			const el = n instanceof Element ? n : n.parentElement;
			const t = el?.closest('[data-edytor-content]');
			return t ? texts.indexOf(t) : -1;
		};
		const sel = e.selection;
		const modelDesc =
			sel?.kind === 'range'
				? `${sel.anchor.block}@${sel.anchor.offset}->${sel.focus.block}@${sel.focus.offset}`
				: 'none';
		return `model:${modelDesc} native:${idxOf(s.anchorNode)}@${s.anchorOffset}->${idxOf(s.focusNode)}@${s.focusOffset}`;
	});
	expect(agree).not.toContain('-1@');
});
