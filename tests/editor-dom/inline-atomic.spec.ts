import { expect, test, type Page } from './editorTest';

import {
	pageClock,
	expectSelection,
	modKey,
	readJsonByTestId,
	readSelectedInlineBlockState,
	trackPageIssues,
	waitForEditorReady
} from './helpers';

const setCaret = async (page: Page, blockIndex: number, offset: number) => {
	await page.evaluate(
		([bi, off]) => {
			const ed = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
			const id = ed.doc.children(null)[bi];
			ed.setSelection({
				kind: 'range',
				anchor: { block: id, offset: off },
				focus: { block: id, offset: off }
			});
			document.querySelector<HTMLElement>('[data-edytor]')?.focus();
		},
		[blockIndex, offset] as const
	);
};

const dragAcrossAtomInBlock = async (
	page: Page,
	blockIndex: number,
	startNodeSide: 'before' | 'after',
	startCharOffset: number,
	endNodeSide: 'before' | 'after',
	endCharOffset: number
) => {
	const points = await page.evaluate(
		([bi, fromSide, fromOff, toSide, toOff]) => {
			const content = document.querySelectorAll<HTMLElement>('[data-edytor-content]')[bi];
			const atom = content?.querySelector<HTMLElement>('[data-edytor-atom]');
			if (!content || !atom) throw new Error(`Missing content or atom in block ${bi}`);
			const textNodes: Text[] = [];
			for (const child of Array.from(content.childNodes)) {
				if (child.nodeType === Node.TEXT_NODE) textNodes.push(child as Text);
			}
			const beforeText = textNodes.find((n) =>
				Boolean(n.compareDocumentPosition(atom) & Node.DOCUMENT_POSITION_FOLLOWING)
			);
			const afterText = textNodes.find((n) =>
				Boolean(atom.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)
			);
			const pointFor = (side: 'before' | 'after', off: number) => {
				const node = side === 'before' ? beforeText : afterText;
				if (!node) throw new Error(`Missing ${side} text node`);
				const range = document.createRange();
				range.setStart(node, off);
				range.collapse(true);
				const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
				return { x: rect.left + 0.5, y: rect.top + Math.max(1, rect.height / 2) };
			};
			return {
				from: pointFor(fromSide, fromOff),
				to: pointFor(toSide, toOff)
			};
		},
		[blockIndex, startNodeSide, startCharOffset, endNodeSide, endCharOffset] as const
	);
	await page.mouse.move(points.from.x, points.from.y);
	await page.mouse.down();
	await page.mouse.move(points.to.x, points.to.y, { steps: 6 });
	await page.mouse.up();
};

const stripIds = <T>(value: T): T => {
	return JSON.parse(
		JSON.stringify(value, (key, current) => {
			return key === 'id' ? undefined : current;
		})
	) as T;
};

const selectInlineBlockByIndex = async (page: Page, index: number) => {
	await page.evaluate((inlineIndex) => {
		const inlineBlocks = Array.from(
			document.querySelectorAll<HTMLElement>('[data-edytor-atom]')
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
		const target = inlineBlocks[inlineIndex];
		const editor = document.querySelector<HTMLElement>('[data-edytor]');
		if (!target || !editor) {
			throw new Error(`Missing inline block at index ${inlineIndex}`);
		}

		editor.focus();
		const range = document.createRange();
		range.selectNode(target);
		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
		document.dispatchEvent(new Event('selectionchange'));
		editor.focus();
	}, index);
};

const insertBogusLineBreakAroundInlineBlock = async (page: Page, placement: 'before' | 'after') => {
	await page.evaluate((lineBreakPlacement) => {
		const inlineBlocks = Array.from(
			document.querySelectorAll<HTMLElement>('[data-edytor-atom]')
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
		const target = inlineBlocks[1];
		const parent = target?.parentNode;
		if (!target || !parent) {
			throw new Error('Missing inline mention target');
		}

		const lineBreak = document.createElement('br');
		lineBreak.setAttribute('data-test-inline-bogus-br', lineBreakPlacement);
		parent.insertBefore(lineBreak, lineBreakPlacement === 'before' ? target : target.nextSibling);
	}, placement);
};

const readTopLevelInlineBlockCount = (page: Page) =>
	page.evaluate(
		() =>
			Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-atom]')).filter(
				(element) => !element.parentElement?.closest('[data-edytor-atom]')
			).length
	);

const installInlineTypingStabilityProbe = async (page: Page) => {
	await page.evaluate(() => {
		const parent = document.querySelectorAll<HTMLElement>('[data-edytor-type="paragraph"]')[1];
		const content = parent?.querySelector<HTMLElement>('[data-edytor-content]');
		const inlineBlock = content?.querySelector<HTMLElement>('[data-edytor-atom]');
		if (!parent || !content || !inlineBlock) {
			throw new Error('Missing inline stability probe targets');
		}

		const removedTargets: string[] = [];
		const isTargetRemoved = (removedNode: Node, target: Node) =>
			removedNode === target || (removedNode instanceof Element && removedNode.contains(target));
		const observer = new MutationObserver((records) => {
			for (const record of records) {
				for (const removedNode of record.removedNodes) {
					if (isTargetRemoved(removedNode, content)) {
						removedTargets.push('content');
					}
					if (isTargetRemoved(removedNode, inlineBlock)) {
						removedTargets.push('inline-block');
					}
				}
			}
		});

		observer.observe(parent, { childList: true, subtree: true });
		(
			window as Window & {
				__INLINE_TYPING_STABILITY_PROBE__?: {
					content: HTMLElement;
					inlineBlock: HTMLElement;
					observer: MutationObserver;
					removedTargets: string[];
				};
			}
		).__INLINE_TYPING_STABILITY_PROBE__ = {
			content,
			inlineBlock,
			observer,
			removedTargets
		};
	});
};

const readInlineTypingStabilityProbe = (page: Page) =>
	page.evaluate(() => {
		const probe = (
			window as Window & {
				__INLINE_TYPING_STABILITY_PROBE__?: {
					content: HTMLElement;
					inlineBlock: HTMLElement;
					removedTargets: string[];
				};
			}
		).__INLINE_TYPING_STABILITY_PROBE__;
		if (!probe) {
			throw new Error('Missing inline stability probe');
		}

		const parent = document.querySelectorAll<HTMLElement>('[data-edytor-type="paragraph"]')[1];
		const currentContent = parent?.querySelector<HTMLElement>('[data-edytor-content]');
		const currentInlineBlock = parent?.querySelector<HTMLElement>('[data-edytor-atom]');

		return {
			removedTargets: probe.removedTargets,
			sameContent: currentContent === probe.content,
			sameInlineBlock: currentInlineBlock === probe.inlineBlock
		};
	});

const installMarkedInlineTypingStabilityProbe = async (page: Page) => {
	await page.evaluate(() => {
		const parent = document.querySelector<HTMLElement>('[data-edytor-type="paragraph"]');
		const content = parent?.querySelector<HTMLElement>('[data-edytor-content]');
		const inlineBlocks = Array.from(
			parent?.querySelectorAll<HTMLElement>('[data-edytor-atom]') ?? []
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
		const secondInlineBlock = inlineBlocks[1];
		if (!parent || !content || !secondInlineBlock) {
			throw new Error('Missing marked inline stability probe targets');
		}

		const removedTargets: string[] = [];
		const isTargetRemoved = (removedNode: Node, target: Node) =>
			removedNode === target || (removedNode instanceof Element && removedNode.contains(target));
		const observer = new MutationObserver((records) => {
			for (const record of records) {
				for (const removedNode of record.removedNodes) {
					if (isTargetRemoved(removedNode, content)) {
						removedTargets.push('content');
					}
					if (isTargetRemoved(removedNode, secondInlineBlock)) {
						removedTargets.push('inline-block');
					}
				}
			}
		});

		observer.observe(parent, { childList: true, subtree: true });
		(
			window as Window & {
				__MARKED_INLINE_TYPING_STABILITY_PROBE__?: {
					content: HTMLElement;
					inlineBlock: HTMLElement;
					observer: MutationObserver;
					removedTargets: string[];
				};
			}
		).__MARKED_INLINE_TYPING_STABILITY_PROBE__ = {
			content,
			inlineBlock: secondInlineBlock,
			observer,
			removedTargets
		};
	});
};

const readMarkedInlineTypingStabilityProbe = (page: Page) =>
	page.evaluate(() => {
		const probe = (
			window as Window & {
				__MARKED_INLINE_TYPING_STABILITY_PROBE__?: {
					content: HTMLElement;
					inlineBlock: HTMLElement;
					removedTargets: string[];
				};
			}
		).__MARKED_INLINE_TYPING_STABILITY_PROBE__;
		if (!probe) {
			throw new Error('Missing marked inline stability probe');
		}

		const parent = document.querySelector<HTMLElement>('[data-edytor-type="paragraph"]');
		const currentContent = parent?.querySelector<HTMLElement>('[data-edytor-content]');
		const inlineBlocks = Array.from(
			parent?.querySelectorAll<HTMLElement>('[data-edytor-atom]') ?? []
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));

		return {
			removedTargets: probe.removedTargets,
			sameContent: currentContent === probe.content,
			sameInlineBlock: inlineBlocks[1] === probe.inlineBlock
		};
	});

const clickJustAfterInlineBlock = async (page: Page, inlineIndex: number) => {
	const point = await page.evaluate((targetIndex) => {
		const inlineBlocks = Array.from(
			document.querySelectorAll<HTMLElement>('[data-edytor-atom]')
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
		const inlineBlock = inlineBlocks[targetIndex];
		if (!inlineBlock) {
			throw new Error(`Missing inline block at index ${targetIndex}`);
		}

		const rect = inlineBlock.getBoundingClientRect();
		return {
			x: rect.right + 1,
			y: rect.top + Math.max(1, rect.height / 3)
		};
	}, inlineIndex);

	await page.mouse.click(point.x, point.y);
};

const clickJustBeforeInlineBlock = async (page: Page, inlineIndex: number) => {
	const point = await page.evaluate((targetIndex) => {
		const inlineBlocks = Array.from(
			document.querySelectorAll<HTMLElement>('[data-edytor-atom]')
		).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
		const inlineBlock = inlineBlocks[targetIndex];
		if (!inlineBlock) {
			throw new Error(`Missing inline block at index ${targetIndex}`);
		}

		const rect = inlineBlock.getBoundingClientRect();
		const prev = inlineBlock.previousSibling;
		if (
			prev &&
			prev.nodeType === Node.TEXT_NODE &&
			prev.textContent &&
			prev.textContent.length > 0
		) {
			const r = document.createRange();
			r.setStart(prev, prev.textContent.length);
			r.setEnd(prev, prev.textContent.length);
			const pr = r.getBoundingClientRect();
			if (pr.height > 0) {
				return {
					x: Math.min(pr.right, Math.floor(rect.left) - 2),
					y: pr.top + pr.height / 2
				};
			}
		}
		return {
			x: Math.floor(rect.left) - 2,
			y: rect.top + Math.max(1, rect.height / 3)
		};
	}, inlineIndex);

	await page.mouse.click(point.x, point.y);
};

test.describe('browser inline atomic behavior', () => {
	test('keeps inline-boundary DOM stable while typing before an inline mention', async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page, { requireRuntime: true });
		await setCaret(page, 1, 'lead '.length);
		await installInlineTypingStabilityProbe(page);

		await page.keyboard.type('X');

		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead X' }, { type: 'mention' }, { text: ' end' }]);
		await expect
			.poll(() => readInlineTypingStabilityProbe(page))
			.toEqual({
				removedTargets: [],
				sameContent: true,
				sameInlineBlock: true
			});

		issues.assertClean();
	});

	test('keeps marked inline-boundary content after undo redo before typing again', async ({
		page
	}) => {
		const issues = trackPageIssues(page);
		const clock = await pageClock(page);

		await page.goto('/test/dom?scenario=nestedInline');
		await waitForEditorReady(page);
		await clickJustBeforeInlineBlock(page, 1);
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});
		await expectSelection(page, {
			startBlockPath: [0],
			endBlockPath: [0],
			startTextPath: [0, 2],
			endTextPath: [0, 2],
			yStart: 'World'.length,
			yEnd: 'World'.length,
			isCollapsed: true
		});
		// One typing burst: one step (page time held inside the capture window).
		await clock.hold();
		await page.keyboard.type('eza ');
		await clock.release();

		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{
						content?: Array<{ data?: object; marks?: object; text?: string; type?: string }>;
					}>;
				}>(page, 'value');
				return stripIds(value.children[0]?.content);
			})
			.toEqual([
				{ text: 'hello', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Worldeza ', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Prout', marks: { bold: true } }
			]);

		await page.keyboard.press(`${modKey}+Z`);
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{
						content?: Array<{ data?: object; marks?: object; text?: string; type?: string }>;
					}>;
				}>(page, 'value');
				return stripIds(value.children[0]?.content);
			})
			.toEqual([
				{ text: 'hello', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'World', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Prout', marks: { bold: true } }
			]);

		await page.keyboard.press(`${modKey}+Shift+Z`);
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{
						content?: Array<{ data?: object; marks?: object; text?: string; type?: string }>;
					}>;
				}>(page, 'value');
				return stripIds(value.children[0]?.content);
			})
			.toEqual([
				{ text: 'hello', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Worldeza ', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Prout', marks: { bold: true } }
			]);

		await installMarkedInlineTypingStabilityProbe(page);
		await page.keyboard.type('ez ');

		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{
						content?: Array<{ data?: object; marks?: object; text?: string; type?: string }>;
					}>;
				}>(page, 'value');
				return stripIds(value.children[0]?.content);
			})
			.toEqual([
				{ text: 'hello', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Worldeza ez ', marks: { bold: true } },
				{ type: 'mention' },
				{ text: 'Prout', marks: { bold: true } }
			]);
		await expect
			.poll(() => readMarkedInlineTypingStabilityProbe(page))
			.toEqual({
				removedTargets: [],
				sameContent: true,
				sameInlineBlock: true
			});

		issues.assertClean();
	});

	test('moves the caret horizontally across inline mentions without entering atomic DOM', async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page, { requireRuntime: true });
		await setCaret(page, 1, 5);

		await page.keyboard.press('ArrowRight');
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 2],
			endTextPath: [1, 2],
			yStart: 0,
			yEnd: 0,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		await page.keyboard.press('ArrowLeft');
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 0],
			endTextPath: [1, 0],
			yStart: 5,
			yEnd: 5,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		issues.assertClean();
	});

	test('moves the caret visually across inline mentions in RTL paragraphs', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=rtlInline&dir=rtl');
		await waitForEditorReady(page, { requireRuntime: true });
		await setCaret(page, 0, 'שלום '.length);

		await page.keyboard.press('ArrowLeft');
		await expectSelection(page, {
			startBlockPath: [0],
			endBlockPath: [0],
			startTextPath: [0, 2],
			endTextPath: [0, 2],
			yStart: 0,
			yEnd: 0,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		await page.keyboard.press('ArrowRight');
		await expectSelection(page, {
			startBlockPath: [0],
			endBlockPath: [0],
			startTextPath: [0, 0],
			endTextPath: [0, 0],
			yStart: 'שלום '.length,
			yEnd: 'שלום '.length,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		issues.assertClean();
	});

	test('selects inline mentions atomically with shift-horizontal arrows', async ({ page }) => {
		for (const { key, offset, expectedSegOffset } of [
			{ key: 'Shift+ArrowRight', offset: 5, expectedSegOffset: 5 },
			{ key: 'Shift+ArrowLeft', offset: 6, expectedSegOffset: 0 }
		]) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=inline');
			await waitForEditorReady(page, { requireRuntime: true });
			await setCaret(page, 1, offset);
			// Let the model derive settle before the key press — under load a
			// stray selectionchange can still be in flight and the shift+arrow
			// would extend from a stale anchor instead of the placed caret.
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				yStart: expectedSegOffset,
				yEnd: expectedSegOffset,
				isCollapsed: true
			});

			await page.keyboard.press(key);
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 1,
					deletionTargetType: 'mention'
				});

			await page.keyboard.press(key === 'Shift+ArrowRight' ? 'Backspace' : 'Delete');
			await expect
				.poll(async () => {
					const value = await readJsonByTestId<{
						children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
					}>(page, 'value');
					return stripIds(value.children[1]?.content);
				})
				.toEqual([{ text: 'lead  end' }]);

			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				yStart: 5,
				yEnd: 5,
				isCollapsed: true
			});

			issues.assertClean();
		}
	});

	test('collapses selected inline mentions to either side with horizontal arrows', async ({
		page
	}) => {
		for (const { selectKey, collapseKey, expectedTextPath, expectedOffset } of [
			{
				selectKey: 'Shift+ArrowRight',
				collapseKey: 'ArrowRight',
				expectedTextPath: [1, 2],
				expectedOffset: 0
			},
			{
				selectKey: 'Shift+ArrowRight',
				collapseKey: 'ArrowLeft',
				expectedTextPath: [1, 0],
				expectedOffset: 'lead '.length
			},
			{
				selectKey: 'Shift+ArrowLeft',
				collapseKey: 'ArrowLeft',
				expectedTextPath: [1, 0],
				expectedOffset: 'lead '.length
			},
			{
				selectKey: 'Shift+ArrowLeft',
				collapseKey: 'ArrowRight',
				expectedTextPath: [1, 2],
				expectedOffset: 0
			}
		]) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=inline');
			await waitForEditorReady(page, { requireRuntime: true });
			const startOffset = selectKey === 'Shift+ArrowRight' ? 'lead '.length : 'lead '.length + 1;
			const startSegOffset = selectKey === 'Shift+ArrowRight' ? 'lead '.length : 0;
			await setCaret(page, 1, startOffset);
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				yStart: startSegOffset,
				yEnd: startSegOffset,
				isCollapsed: true
			});

			await page.keyboard.press(selectKey);
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 1,
					deletionTargetType: 'mention'
				});

			await page.keyboard.press(collapseKey);
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				startTextPath: expectedTextPath,
				endTextPath: expectedTextPath,
				yStart: expectedOffset,
				yEnd: expectedOffset,
				isCollapsed: true
			});
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 0,
					deletionTargetType: null
				});

			issues.assertClean();
		}
	});

	test('selects inline mentions atomically with shift-horizontal arrows in RTL paragraphs', async ({
		page
	}) => {
		for (const { key, offset, expectedSegOffset } of [
			{ key: 'Shift+ArrowLeft', offset: 'שלום '.length, expectedSegOffset: 'שלום '.length },
			{ key: 'Shift+ArrowRight', offset: 'שלום '.length + 1, expectedSegOffset: 0 }
		]) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=rtlInline&dir=rtl');
			await waitForEditorReady(page, { requireRuntime: true });
			await setCaret(page, 0, offset);
			await expectSelection(page, {
				startBlockPath: [0],
				endBlockPath: [0],
				yStart: expectedSegOffset,
				yEnd: expectedSegOffset,
				isCollapsed: true
			});

			await page.keyboard.press(key);
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 1,
					deletionTargetType: 'mention'
				});

			await page.keyboard.press(key === 'Shift+ArrowLeft' ? 'Backspace' : 'Delete');
			await expect
				.poll(async () => {
					const value = await readJsonByTestId<{
						children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
					}>(page, 'value');
					return stripIds(value.children[0]?.content);
				})
				.toEqual([{ text: 'שלום  סוף' }]);

			await expectSelection(page, {
				startBlockPath: [0],
				endBlockPath: [0],
				yStart: 'שלום '.length,
				yEnd: 'שלום '.length,
				isCollapsed: true
			});

			issues.assertClean();
		}
	});

	test('collapses selected inline mentions visually in RTL paragraphs', async ({ page }) => {
		for (const { selectKey, collapseKey, expectedTextPath, expectedOffset } of [
			{
				selectKey: 'Shift+ArrowLeft',
				collapseKey: 'ArrowLeft',
				expectedTextPath: [0, 2],
				expectedOffset: 0
			},
			{
				selectKey: 'Shift+ArrowLeft',
				collapseKey: 'ArrowRight',
				expectedTextPath: [0, 0],
				expectedOffset: 'שלום '.length
			},
			{
				selectKey: 'Shift+ArrowRight',
				collapseKey: 'ArrowRight',
				expectedTextPath: [0, 0],
				expectedOffset: 'שלום '.length
			},
			{
				selectKey: 'Shift+ArrowRight',
				collapseKey: 'ArrowLeft',
				expectedTextPath: [0, 2],
				expectedOffset: 0
			}
		]) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=rtlInline&dir=rtl');
			await waitForEditorReady(page, { requireRuntime: true });
			await setCaret(
				page,
				0,
				selectKey === 'Shift+ArrowLeft' ? 'שלום '.length : 'שלום '.length + 1
			);

			await page.keyboard.press(selectKey);
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 1,
					deletionTargetType: 'mention'
				});

			await page.keyboard.press(collapseKey);
			await expectSelection(page, {
				startBlockPath: [0],
				endBlockPath: [0],
				startTextPath: expectedTextPath,
				endTextPath: expectedTextPath,
				yStart: expectedOffset,
				yEnd: expectedOffset,
				isCollapsed: true
			});
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 0,
					deletionTargetType: null
				});

			issues.assertClean();
		}
	});

	test('selects inline mentions atomically with a real pointer click', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);

		await page
			.locator('[data-edytor-type="paragraph"]')
			.nth(1)
			.locator('[data-edytor-atom]')
			.first()
			.click();
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 1,
				deletionTargetType: 'mention'
			});

		await page.keyboard.press('Backspace');
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead  end' }]);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			yStart: 5,
			yEnd: 5,
			isCollapsed: true
		});

		issues.assertClean();
	});

	test('keeps a clicked inline mention selected once the browser settles the press', async ({
		page
	}) => {
		// Chromium parks a caret at the host's start for the press the atom took,
		// and reports it a frame later, after the release: that caret is the
		// browser's, never the user's (`projector.parked`).
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);

		await page
			.locator('[data-edytor-type="paragraph"]')
			.nth(1)
			.locator('[data-edytor-atom]')
			.first()
			.click();
		// Let the press's late `selectionchange` arrive before reading.
		await page.evaluate(
			() =>
				new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50)))
				)
		);
		expect(await readSelectedInlineBlockState(page)).toEqual({
			selectedCount: 1,
			deletionTargetType: 'mention'
		});

		await page.keyboard.type('X');
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead X end' }]);

		issues.assertClean();
	});

	test('replaces a selected inline mention with typed text', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);

		await page
			.locator('[data-edytor-type="paragraph"]')
			.nth(1)
			.locator('[data-edytor-atom]')
			.first()
			.click();
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 1,
				deletionTargetType: 'mention'
			});

		await page.keyboard.type('X');
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead X end' }]);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			yStart: 6,
			yEnd: 6,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		issues.assertClean();
	});

	test('maps off-edge clicks after inline mentions to trailing editable text', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);

		await clickJustAfterInlineBlock(page, 1);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 2],
			endTextPath: [1, 2],
			yStart: 0,
			yEnd: 0,
			isCollapsed: true
		});

		await page.keyboard.type('X');
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead ' }, { type: 'mention' }, { text: 'X end' }]);

		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 2],
			endTextPath: [1, 2],
			yStart: 1,
			yEnd: 1,
			isCollapsed: true
		});
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});

		issues.assertClean();
	});

	test('clears selected inline mentions when clicking directly before them', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);

		await page
			.locator('[data-edytor-type="paragraph"]')
			.nth(1)
			.locator('[data-edytor-atom]')
			.first()
			.click();
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 1,
				deletionTargetType: 'mention'
			});

		await clickJustBeforeInlineBlock(page, 1);
		await expect
			.poll(() => readSelectedInlineBlockState(page))
			.toEqual({
				selectedCount: 0,
				deletionTargetType: null
			});
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			yStart: 'lead '.length,
			yEnd: 'lead '.length,
			isCollapsed: true
		});

		await page.keyboard.type('X');
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ text: 'lead X' }, { type: 'mention' }, { text: ' end' }]);

		issues.assertClean();
	});

	test('replaces only an inline-containing paragraph after a triple-click before an inline atom', async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);
		const texts = page.locator('[data-edytor-content]');
		await expect(texts).toHaveCount(2);

		await texts.nth(1).click({ position: { x: 8, y: 8 }, clickCount: 3 });
		await page.keyboard.type('X');

		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
				}>(page, 'value');
				return value.children.map((child) => stripIds(child.content ?? []));
			})
			.toEqual([[{ type: 'mention' }, { text: 'tail' }], [{ text: 'X' }]]);

		await expect.poll(() => readTopLevelInlineBlockCount(page)).toBe(1);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			yStart: 1,
			yEnd: 1,
			isCollapsed: true
		});

		issues.assertClean();
	});

	test('deletes a native-selected inline mention without relying on beforeinput', async ({
		page
	}) => {
		for (const key of ['Backspace', 'Delete']) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=inline');
			await waitForEditorReady(page);
			await selectInlineBlockByIndex(page, 1);
			await expect
				.poll(() => readSelectedInlineBlockState(page))
				.toEqual({
					selectedCount: 1,
					deletionTargetType: 'mention'
				});

			await page.keyboard.press(key);

			await expect
				.poll(async () => {
					const value = await readJsonByTestId<{
						children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
					}>(page, 'value');
					return stripIds(value.children[1]?.content);
				})
				.toEqual([{ text: 'lead  end' }]);

			await expect.poll(() => readTopLevelInlineBlockCount(page)).toBe(1);

			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				yStart: 5,
				yEnd: 5,
				isCollapsed: true
			});

			issues.assertClean();
		}
	});

	test('deletes browser drag-selected ranges across inline mentions atomically', async ({
		page
	}) => {
		for (const { key, fromSide, fromOffset, toSide, toOffset } of [
			{ key: 'Backspace', fromSide: 'before', fromOffset: 2, toSide: 'after', toOffset: 2 },
			{ key: 'Delete', fromSide: 'after', fromOffset: 2, toSide: 'before', toOffset: 2 }
		] as const) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=inline');
			await waitForEditorReady(page);
			await dragAcrossAtomInBlock(page, 1, fromSide, fromOffset, toSide, toOffset);
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				startTextPath: [1, 0],
				endTextPath: [1, 2],
				yStart: 2,
				yEnd: 2,
				isCollapsed: false
			});

			await page.keyboard.press(key);
			await expect
				.poll(async () => {
					const value = await readJsonByTestId<{
						children: Array<{ content?: Array<{ text?: string; type?: string }> }>;
					}>(page, 'value');
					return stripIds(value.children[1]?.content);
				})
				.toEqual([{ text: 'lend' }]);
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				yStart: 2,
				yEnd: 2,
				isCollapsed: true
			});

			issues.assertClean();
		}
	});

	test('drag-selected inline mention range can be mark-formatted', async ({ page }) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page);
		await dragAcrossAtomInBlock(page, 1, 'before', 2, 'after', 2);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 0],
			endTextPath: [1, 2],
			yStart: 2,
			yEnd: 2,
			isCollapsed: false
		});

		await page.keyboard.press(`${modKey}+B`);
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{
						content?: Array<{
							data?: object;
							marks?: Record<string, unknown>;
							text?: string;
							type?: string;
						}>;
					}>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([
				{ text: 'le' },
				{ text: 'ad ', marks: { bold: true } },
				{ type: 'mention' },
				{ text: ' e', marks: { bold: true } },
				{ text: 'nd' }
			]);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			startTextPath: [1, 0],
			endTextPath: [1, 2],
			yStart: 2,
			yEnd: 2,
			isCollapsed: false
		});
		await expect
			.poll(() =>
				page.evaluate(() => {
					const block = document.querySelectorAll<HTMLElement>('[data-edytor-type="paragraph"]')[1];
					if (!block) {
						throw new Error('Missing inline paragraph');
					}

					const inlineAtoms = Array.from(
						block.querySelectorAll<HTMLElement>('[data-edytor-atom]')
					).filter((element) => !element.parentElement?.closest('[data-edytor-atom]'));
					return {
						boldText: Array.from(block.querySelectorAll<HTMLElement>('[data-edytor-mark="bold"]'))
							.map((element) => element.textContent)
							.join('|'),
						inlineCount: inlineAtoms.length
					};
				})
			)
			.toEqual({
				boldText: 'ad | e',
				inlineCount: 1
			});

		issues.assertClean();
	});

	test('removes bogus browser line breaks adjacent to inline mentions', async ({ page }) => {
		for (const { placement, offset, expectedTextPath, expectedSegOffset } of [
			{ placement: 'before', offset: 5, expectedTextPath: [1, 0], expectedSegOffset: 5 },
			{ placement: 'after', offset: 6, expectedTextPath: [1, 2], expectedSegOffset: 0 }
		] as const) {
			const issues = trackPageIssues(page);

			await page.goto('/test/dom?scenario=inline');
			await waitForEditorReady(page, { requireRuntime: true });
			await setCaret(page, 1, offset);
			await insertBogusLineBreakAroundInlineBlock(page, placement);

			await expect(page.locator('[data-test-inline-bogus-br]')).toHaveCount(0);
			await expect
				.poll(async () => {
					const value = await readJsonByTestId<{
						children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
					}>(page, 'value');
					return stripIds(value.children[1]?.content);
				})
				.toEqual([{ text: 'lead ' }, { type: 'mention' }, { text: ' end' }]);
			await expectSelection(page, {
				startBlockPath: [1],
				endBlockPath: [1],
				startTextPath: expectedTextPath,
				endTextPath: expectedTextPath,
				yStart: expectedSegOffset,
				yEnd: expectedSegOffset,
				isCollapsed: true
			});

			issues.assertClean();
		}
	});

	test('does not leave browser-created line breaks when backspacing text before an inline mention', async ({
		page
	}) => {
		const issues = trackPageIssues(page);

		await page.goto('/test/dom?scenario=inline');
		await waitForEditorReady(page, { requireRuntime: true });
		await setCaret(page, 1, 'lead '.length);

		for (let index = 0; index < 'lead '.length; index += 1) {
			await page.keyboard.press('Backspace');
		}

		await expect(page.locator('[data-edytor] br')).toHaveCount(0);
		await expect
			.poll(async () => {
				const value = await readJsonByTestId<{
					children: Array<{ content?: Array<{ data?: object; text?: string; type?: string }> }>;
				}>(page, 'value');
				return stripIds(value.children[1]?.content);
			})
			.toEqual([{ type: 'mention' }, { text: ' end' }]);
		await expectSelection(page, {
			startBlockPath: [1],
			endBlockPath: [1],
			yStart: 0,
			yEnd: 0,
			isCollapsed: true
		});
		await expect.poll(() => readTopLevelInlineBlockCount(page)).toBe(2);

		issues.assertClean();
	});
});
