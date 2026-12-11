import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';

type PageIssues = {
	pageErrors: string[];
	consoleErrors: string[];
	assertClean: () => void;
};

export const trackPageIssues = (
	page: Page,
	options: { ignoreConsoleErrors?: RegExp[]; ignorePageErrors?: RegExp[] } = {}
): PageIssues => {
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];

	page.on('pageerror', (error) => {
		const text = error.stack ?? error.message;
		if (options.ignorePageErrors?.some((pattern) => pattern.test(text))) {
			return;
		}
		pageErrors.push(text);
	});

	page.on('console', (message) => {
		if (message.type() === 'error') {
			const text = message.text();
			if (options.ignoreConsoleErrors?.some((pattern) => pattern.test(text))) {
				return;
			}
			consoleErrors.push(text);
		}
	});

	return {
		pageErrors,
		consoleErrors,
		assertClean: () => {
			expect(pageErrors).toEqual([]);
			expect(consoleErrors).toEqual([]);
		}
	};
};

/**
 * Canonicalize `edytor.value` payloads for assertion. Serialized text
 * values may arrive segmented at CRDT-item or normalization boundaries
 * even when marks match (see `stripAttribution`/`canonicalValue` in
 * `src/tests/test.utils.ts`, which apply the same normalization to the
 * DOM/model fixture harness). Browser specs assert the canonical merged
 * shape — they verify *which text landed*, not how it is segmented — so
 * re-merge adjacent same-marks text parts here.
 * Ids, marks, types, and data are preserved.
 */
const partMarksKey = (marks: unknown): string =>
	marks == null
		? ''
		: JSON.stringify(
				Object.entries(marks as Record<string, unknown>)
					.filter(([, value]) => value !== undefined)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			);

const canonicalizeContentParts = (items: unknown[]): unknown[] => {
	const out: Record<string, unknown>[] = [];
	for (const item of items) {
		const { attribution: _attribution, ...rest } = item as Record<string, unknown>;
		const prev = out[out.length - 1];
		if (
			prev !== undefined &&
			'text' in rest &&
			'text' in prev &&
			partMarksKey(prev.marks) === partMarksKey(rest.marks)
		) {
			prev.text = String(prev.text) + String(rest.text);
			continue;
		}
		out.push(rest);
	}
	return out;
};

const canonicalizeBlocks = (blocks: unknown[]): unknown[] =>
	blocks.map((block) => {
		const record = block as Record<string, unknown>;
		return {
			...record,
			content: Array.isArray(record.content)
				? canonicalizeContentParts(record.content)
				: record.content,
			children: Array.isArray(record.children)
				? canonicalizeBlocks(record.children)
				: record.children
		};
	});

const canonicalizeDocPayload = (payload: unknown): unknown => {
	const record = payload as Record<string, unknown> | null;
	if (record && typeof record === 'object' && Array.isArray(record.children)) {
		return { ...record, children: canonicalizeBlocks(record.children) };
	}
	return payload;
};

export const readJsonByTestId = async <T>(page: Page, testId: string): Promise<T> => {
	const raw = await page.getByTestId(testId).textContent();
	if (!raw) {
		throw new Error(`Missing JSON payload for test id "${testId}"`);
	}

	return canonicalizeDocPayload(JSON.parse(raw)) as T;
};

export const waitForEditorReady = async (
	page: Page,
	options: { requireRuntime?: boolean } = {}
) => {
	await expect(page.locator('[data-edytor][role="textbox"]').first()).toBeVisible();
	await expect(page.locator('[data-edytor-block]').first()).toBeVisible();
	await expect(page.locator('[data-edytor-content]').first()).toBeAttached();
	if (!options.requireRuntime) {
		return;
	}

	await expect
		.poll(() =>
			page.evaluate(() => {
				const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
				return Boolean(edytor?.doc || (edytor?.synced && edytor.root));
			})
		)
		.toBe(true);
};

export const gotoEditorRoute = async (
	page: Page,
	path: string,
	options: { requireRuntime?: boolean } = {}
) => {
	const response = await page.request.get(path);
	const isOk = response.ok();
	const status = response.status();
	const statusText = response.statusText();
	await response.dispose();

	if (!isOk) {
		throw new Error(`Failed to load editor route "${path}": ${status} ${statusText}`);
	}

	await page.goto(path, { waitUntil: 'domcontentloaded' });
	await waitForEditorReady(page, options);
};

export const getTextLocators = (page: Page) => page.locator('[data-edytor-content]');

export const getBlockLocators = (page: Page) => page.locator('[data-edytor-block]');

/**
 * Empty content rows (in v9, an empty content block contains only the trailing
 * `<br data-edytor-trailing-br="true">` until text or an atom is inserted).
 */
export const getPlaceholderLocators = (page: Page) =>
	page.locator('[data-edytor-content]:has(> br:only-child)');

export const readSelection = (page: Page) =>
	page.evaluate(() => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		const empty = {
			startBlockPath: null,
			endBlockPath: null,
			startTextPath: null,
			endTextPath: null,
			yStart: 0,
			yEnd: 0,
			isCollapsed: true,
			isReversed: false,
			selectedBlockPaths: [] as number[][],
			focusedBlockPaths: [] as number[][]
		};
		if (!edytor?.doc) return empty;
		const doc = edytor.doc;
		const sel = edytor.selection;
		if (!sel) return empty;

		const pathOf = (id: string): number[] => {
			const p: number[] = [];
			let cur: string | null = id;
			while (cur) {
				const pos = doc.positionOf(cur);
				if (!pos) break;
				p.unshift(pos.index);
				cur = pos.parent;
			}
			return p;
		};

		if (sel.kind === 'blocks') {
			const paths = (sel.ids as string[]).map(pathOf);
			return { ...empty, isCollapsed: false, selectedBlockPaths: paths, focusedBlockPaths: paths };
		}

		const a = sel.anchor as { block: string; offset: number };
		const f = sel.focus as { block: string; offset: number };
		const ord = doc.order() as readonly string[];
		const ai = ord.indexOf(a.block);
		const fi = ord.indexOf(f.block);
		const isReversed = ai > fi || (ai === fi && a.offset > f.offset);
		const start = isReversed ? f : a;
		const end = isReversed ? a : f;
		const isCollapsed = start.block === end.block && start.offset === end.offset;
		const startBlockPath = pathOf(start.block);
		const endBlockPath = pathOf(end.block);
		const runSegment = (blockId: string, offset: number) => {
			const blk = doc.block(blockId);
			if (!blk) return { segIndex: 0, segOffset: offset };
			let segIndex = 0;
			let segOffset = 0;
			let pos = 0;
			for (const run of blk.runs as Array<{ atom?: true; text?: string }>) {
				if ('atom' in run) {
					if (offset <= pos) return { segIndex, segOffset };
					pos += 1;
					segIndex += 2;
					segOffset = 0;
				} else {
					const len = run.text?.length ?? 0;
					if (offset <= pos + len) return { segIndex, segOffset: segOffset + (offset - pos) };
					pos += len;
					segOffset += len;
				}
			}
			return { segIndex, segOffset };
		};
		const sSeg = runSegment(start.block, start.offset);
		const eSeg = runSegment(end.block, end.offset);
		const focused: number[][] = [];
		const sIdx = ord.indexOf(start.block);
		const eIdx = ord.indexOf(end.block);
		if (sIdx >= 0 && eIdx >= sIdx) {
			for (let i = sIdx; i <= eIdx; i++) focused.push(pathOf(ord[i]!));
		}

		return {
			startBlockPath,
			endBlockPath,
			startTextPath: [...startBlockPath, sSeg.segIndex],
			endTextPath: [...endBlockPath, eSeg.segIndex],
			yStart: sSeg.segOffset,
			yEnd: eSeg.segOffset,
			isCollapsed,
			isReversed,
			selectedBlockPaths: [],
			focusedBlockPaths: focused
		};
	});

export const readSelectedInlineBlockState = (page: Page) =>
	page.evaluate(() => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		const sel = edytor?.selection;
		if (!edytor?.doc || sel?.kind !== 'range') {
			return { selectedCount: 0, deletionTargetType: null };
		}
		const doc = edytor.doc;
		const ord = doc.order() as readonly string[];
		const a = sel.anchor as { block: string; offset: number };
		const f = sel.focus as { block: string; offset: number };
		const ai = ord.indexOf(a.block);
		const fi = ord.indexOf(f.block);
		const rev = ai > fi || (ai === fi && a.offset > f.offset);
		const start = rev ? f : a;
		const end = rev ? a : f;
		let selectedCount = 0;
		let deletionTargetType: string | null = null;
		const sIdx = ord.indexOf(start.block);
		const eIdx = ord.indexOf(end.block);
		for (let i = Math.max(0, sIdx); i <= eIdx; i++) {
			const id = ord[i]!;
			const blk = doc.block(id);
			if (!blk) continue;
			const from = id === start.block ? start.offset : 0;
			const to = id === end.block ? end.offset : doc.lengthOf(id);
			let off = 0;
			for (const run of blk.runs as Array<{ atom?: true; type?: string; text?: string }>) {
				if ('atom' in run) {
					if (off >= from && off + 1 <= to) {
						selectedCount++;
						deletionTargetType ??= run.type ?? null;
					}
					off += 1;
				} else {
					off += run.text?.length ?? 0;
				}
			}
		}
		return { selectedCount, deletionTargetType };
	});

export const expectSelection = async (
	page: Page,
	expected: Record<string, unknown>,
	message?: string
) => {
	await expect.poll(async () => readSelection(page), { message }).toMatchObject(expected);
};

const setSelectionByTextIndexDirection = async (
	page: Page,
	startIndex: number,
	startOffset: number,
	endIndex: number,
	endOffset: number,
	direction: 'forward' | 'backward'
) => {
	await page.evaluate(
		([fromIndex, fromOffset, toIndex, toOffset, selectionDirection]) => {
			const getEditorQueryRoot = () =>
				document.querySelector<HTMLElement>('[data-edytor]')?.getRootNode() ??
				document.querySelector<HTMLElement>('[data-testid="shadow-editor-host"]')?.shadowRoot ??
				document;
			const queryRoot = getEditorQueryRoot() as Document | ShadowRoot;
			const texts = Array.from(queryRoot.querySelectorAll<HTMLElement>('[data-edytor-content]'));
			const start = texts[fromIndex];
			const end = texts[toIndex];

			if (!start || !end) {
				throw new Error(`Missing text node at index ${fromIndex} or ${toIndex}`);
			}
			const resolveLeaf = (node: HTMLElement, offset: number) => {
				const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
				let current = walker.nextNode();
				let currentOffset = 0;
				while (current) {
					const length = current.textContent?.length ?? 0;
					const endOffset = currentOffset + length;
					if (offset >= currentOffset && offset <= endOffset) {
						return {
							node: current,
							offset: offset - currentOffset
						};
					}
					currentOffset = endOffset;
					current = walker.nextNode();
				}
				return {
					node,
					offset: Math.min(offset, node.childNodes.length)
				};
			};

			const startLeaf = resolveLeaf(start, fromOffset);
			const endLeaf = resolveLeaf(end, toOffset);
			const selectionRoot = start.getRootNode();
			const shadowSelection =
				selectionRoot instanceof ShadowRoot && typeof selectionRoot.getSelection === 'function'
					? selectionRoot.getSelection()
					: null;
			const range = document.createRange();
			range.setStart(startLeaf.node, startLeaf.offset);
			range.setEnd(endLeaf.node, endLeaf.offset);

			let selection =
				shadowSelection ?? (selectionRoot instanceof ShadowRoot ? null : window.getSelection());
			if (!selection && selectionRoot instanceof ShadowRoot) {
				const composedRange =
					typeof StaticRange === 'function'
						? new StaticRange({
								startContainer: startLeaf.node,
								startOffset: startLeaf.offset,
								endContainer: endLeaf.node,
								endOffset: endLeaf.offset
							})
						: {
								startContainer: startLeaf.node,
								startOffset: startLeaf.offset,
								endContainer: endLeaf.node,
								endOffset: endLeaf.offset
							};
				const fakeSelection = {
					anchorNode: null,
					anchorOffset: 0,
					focusNode: null,
					focusOffset: 0,
					isCollapsed: range.collapsed,
					rangeCount: 0,
					addRange: () => {},
					getComposedRanges: ({ shadowRoots }: GetComposedRangesOptions = {}) =>
						shadowRoots?.includes(selectionRoot) ? [composedRange] : [],
					removeAllRanges: () => {},
					toString: () => range.toString()
				} as unknown as Selection;

				Object.defineProperty(window, 'getSelection', {
					value: () => fakeSelection,
					configurable: true
				});
				Object.defineProperty(document, 'getSelection', {
					value: () => fakeSelection,
					configurable: true
				});
				selection = fakeSelection;
			}

			// A DOM-first placement is a user decision — mark the gesture so
			// the drift guard doesn't revert this echo as render churn.
			(window as { __EDYTOR__?: { markUserGesture?: () => void } }).__EDYTOR__?.markUserGesture?.();
			const host = start.closest<HTMLElement>('[data-edytor]');
			(host ?? startLeaf.node.parentElement ?? start).focus();
			selection?.removeAllRanges();
			if (selectionDirection === 'backward' && selection) {
				if (typeof selection.setBaseAndExtent === 'function') {
					selection.setBaseAndExtent(
						endLeaf.node,
						endLeaf.offset,
						startLeaf.node,
						startLeaf.offset
					);
				} else if (typeof selection.extend === 'function') {
					selection.collapse(endLeaf.node, endLeaf.offset);
					selection.extend(startLeaf.node, startLeaf.offset);
				} else {
					selection.addRange(range);
				}
			} else {
				selection?.addRange(range);
			}
			document.dispatchEvent(new Event('selectionchange'));
		},
		[startIndex, startOffset, endIndex, endOffset, direction] as const
	);
};

export const setSelectionByTextIndex = async (
	page: Page,
	startIndex: number,
	startOffset: number,
	endIndex = startIndex,
	endOffset = startOffset
) =>
	setSelectionByTextIndexDirection(page, startIndex, startOffset, endIndex, endOffset, 'forward');

export const setReverseSelectionByTextIndex = async (
	page: Page,
	startIndex: number,
	startOffset: number,
	endIndex = startIndex,
	endOffset = startOffset
) =>
	setSelectionByTextIndexDirection(page, startIndex, startOffset, endIndex, endOffset, 'backward');

export const readNativeSelectionDirection = (page: Page) =>
	page.evaluate(() => {
		const root =
			document.querySelector<HTMLElement>('[data-edytor]')?.getRootNode() ??
			document.querySelector<HTMLElement>('[data-testid="shadow-editor-host"]')?.shadowRoot ??
			document;
		const selection =
			root instanceof ShadowRoot && typeof root.getSelection === 'function'
				? root.getSelection()
				: window.getSelection();

		if (!selection?.anchorNode || !selection.focusNode) {
			return {
				isBackward: false,
				isCollapsed: true,
				text: ''
			};
		}

		const isBackward =
			selection.anchorNode === selection.focusNode
				? selection.focusOffset < selection.anchorOffset
				: Boolean(
						selection.anchorNode.compareDocumentPosition(selection.focusNode) &
						Node.DOCUMENT_POSITION_PRECEDING
					);

		return {
			anchorOffset: selection.anchorOffset,
			focusOffset: selection.focusOffset,
			isBackward,
			isCollapsed: selection.isCollapsed,
			text: selection.toString()
		};
	});

export const moveEditorIntoShadowRoot = async (page: Page) => {
	return page.evaluate(() => {
		const shell = document.querySelector<HTMLElement>('[data-testid="editor-shell"]');
		const editor = document.querySelector<HTMLElement>('[data-edytor]');
		if (!shell || !editor) {
			throw new Error('Missing editor shell or editor root');
		}

		const host = document.createElement('div');
		host.setAttribute('data-testid', 'shadow-editor-host');
		shell.append(host);

		const shadowRoot = host.attachShadow({ mode: 'open' });
		shadowRoot.append(editor);

		return typeof shadowRoot.getSelection === 'function';
	});
};

export const setSelectionAtInlineElementBoundary = async (
	page: Page,
	payload: {
		boundary: 'before' | 'after';
		blockIndex: number;
		inlineIndex?: number;
	}
) => {
	await page.evaluate(({ blockIndex, boundary, inlineIndex = 0 }) => {
		const blocks = Array.from(
			document.querySelectorAll<HTMLElement>('[data-edytor-type="paragraph"]')
		);
		const block = blocks[blockIndex];
		const inline = block?.querySelectorAll<HTMLElement>('[data-edytor-atom]')[inlineIndex];
		if (!block || !inline) {
			throw new Error(`Missing block ${blockIndex} or inline block ${inlineIndex}`);
		}

		const selectionContainer = inline.closest('p') ?? block;
		let boundaryNode: Node = inline;
		while (boundaryNode.parentNode && boundaryNode.parentNode !== selectionContainer) {
			boundaryNode = boundaryNode.parentNode;
		}

		if (boundaryNode.parentNode !== selectionContainer) {
			throw new Error('Inline block is not contained by a direct selection-container child');
		}

		const blockChildren = Array.from(selectionContainer.childNodes);
		const inlineChildIndex = blockChildren.indexOf(boundaryNode);
		const offset = inlineChildIndex + (boundary === 'after' ? 1 : 0);
		const range = document.createRange();
		range.setStart(selectionContainer, offset);
		range.collapse(true);

		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
		document.dispatchEvent(new Event('selectionchange'));
	}, payload);
};

export const getCaretPoint = async (page: Page, textIndex: number, offset: number) => {
	return page.evaluate(
		([index, targetOffset]) => {
			const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
			const text = texts[index];

			if (!text) {
				throw new Error(`Missing text node at index ${index}`);
			}

			const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
			let current = walker.nextNode();
			let currentOffset = 0;
			let targetNode: Node = text;
			let nodeOffset = Math.min(targetOffset, text.childNodes.length);

			while (current) {
				const length = current.textContent?.length ?? 0;
				const endOffset = currentOffset + length;
				if (targetOffset >= currentOffset && targetOffset <= endOffset) {
					targetNode = current;
					nodeOffset = targetOffset - currentOffset;
					break;
				}
				currentOffset = endOffset;
				current = walker.nextNode();
			}

			const getVisibleRect = (range: Range) => {
				const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
				return rect.width || rect.height ? rect : null;
			};

			if (targetNode.nodeType === Node.TEXT_NODE) {
				const textLength = targetNode.textContent?.length ?? 0;
				const characterRange = document.createRange();
				const previousCharacterStart = nodeOffset > 0 ? nodeOffset - 1 : null;
				const nextCharacterEnd = nodeOffset < textLength ? nodeOffset + 1 : null;

				if (previousCharacterStart !== null) {
					characterRange.setStart(targetNode, previousCharacterStart);
					characterRange.setEnd(targetNode, nodeOffset);
					const rect = getVisibleRect(characterRange);
					if (rect) {
						return {
							x: rect.right + 0.5,
							y: rect.top + rect.height / 2
						};
					}
				}

				if (nextCharacterEnd !== null) {
					characterRange.setStart(targetNode, nodeOffset);
					characterRange.setEnd(targetNode, nextCharacterEnd);
					const rect = getVisibleRect(characterRange);
					if (rect) {
						return {
							x: rect.left + 0.5,
							y: rect.top + rect.height / 2
						};
					}
				}
			}

			const range = document.createRange();
			range.setStart(targetNode, nodeOffset);
			range.collapse(true);
			const rect = range.getBoundingClientRect();
			const fallback = text.getBoundingClientRect();

			const x =
				rect.width || rect.height
					? rect.left + rect.width / 2
					: fallback.left +
						Math.min(Math.max(targetOffset * 4, 2), Math.max(fallback.width - 2, 2));
			const y =
				rect.width || rect.height ? rect.top + rect.height / 2 : fallback.top + fallback.height / 2;

			return { x, y };
		},
		[textIndex, offset] as const
	);
};

export const dragSelectionByTextIndex = async (
	page: Page,
	startIndex: number,
	startOffset: number,
	endIndex: number,
	endOffset: number
) => {
	const start = await getCaretPoint(page, startIndex, startOffset);
	const end = await getCaretPoint(page, endIndex, endOffset);

	await page.mouse.move(start.x, start.y);
	await page.mouse.down();
	await page.waitForTimeout(30);
	await page.mouse.move(start.x + Math.sign(end.x - start.x || 1), start.y, { steps: 3 });
	await page.mouse.move(end.x, end.y, { steps: 24 });
	await page.waitForTimeout(30);
	await page.mouse.up();
};

export const dispatchBeforeInput = async (
	page: Page,
	payload: {
		inputType: string;
		data?: string;
		text?: string;
		cancelable?: boolean;
		targetRange?: {
			startIndex: number;
			startOffset: number;
			endIndex?: number;
			endOffset?: number;
		};
	}
) => {
	return page.evaluate(({ inputType, data, text, cancelable, targetRange }) => {
		const target = document.querySelector<HTMLElement>('[data-edytor]');
		if (!target) {
			throw new Error('Missing [data-edytor] root');
		}

		const resolveTextPoint = (textIndex: number, textOffset: number) => {
			const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
			const textElement = texts[textIndex];
			if (!textElement) {
				throw new Error(`Missing text node at index ${textIndex}`);
			}

			const walker = document.createTreeWalker(textElement, NodeFilter.SHOW_TEXT);
			let current = walker.nextNode();
			let currentOffset = 0;
			while (current) {
				const length = current.textContent?.length ?? 0;
				const endOffset = currentOffset + length;
				if (textOffset >= currentOffset && textOffset <= endOffset) {
					return {
						node: current,
						offset: textOffset - currentOffset
					};
				}
				currentOffset = endOffset;
				current = walker.nextNode();
			}

			return {
				node: textElement,
				offset: Math.min(textOffset, textElement.childNodes.length)
			};
		};

		const targetRanges = targetRange
			? (() => {
					const start = resolveTextPoint(targetRange.startIndex, targetRange.startOffset);
					const end = resolveTextPoint(
						targetRange.endIndex ?? targetRange.startIndex,
						targetRange.endOffset ?? targetRange.startOffset
					);
					return [
						typeof StaticRange === 'function'
							? new StaticRange({
									startContainer: start.node,
									startOffset: start.offset,
									endContainer: end.node,
									endOffset: end.offset
								})
							: {
									startContainer: start.node,
									startOffset: start.offset,
									endContainer: end.node,
									endOffset: end.offset,
									collapsed: start.node === end.node && start.offset === end.offset
								}
					];
				})()
			: [];

		const event = new Event('beforeinput', {
			bubbles: true,
			cancelable: cancelable ?? true
		}) as InputEvent;
		Object.defineProperties(event, {
			inputType: {
				value: inputType,
				configurable: true
			},
			data: {
				value: data ?? null,
				configurable: true
			},
			dataTransfer: {
				value:
					text === undefined
						? null
						: ({
								getData: (type: string) => (type === 'text/plain' ? text : '')
							} satisfies Pick<DataTransfer, 'getData'>),
				configurable: true
			},
			getTargetRanges: {
				value: () => targetRanges,
				configurable: true
			}
		});
		target.dispatchEvent(event);
		return event.defaultPrevented;
	}, payload);
};

const applyDomTextMutation = async (
	page: Page,
	payload: {
		textIndex: number;
		value: string;
		caretOffset?: number;
		inputType?: string;
		data?: string | null;
		dispatchInput?: boolean;
	}
) => {
	await page.evaluate(({ textIndex, value, caretOffset, inputType, data, dispatchInput }) => {
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const text = texts[textIndex];
		if (!text) {
			throw new Error(`Missing text node at index ${textIndex}`);
		}
		const textNode =
			Array.from(text.childNodes).find((node) => node.nodeType === Node.TEXT_NODE) ??
			text.firstChild;
		if (textNode?.nodeType === Node.TEXT_NODE) {
			textNode.textContent = value;
		} else {
			text.textContent = value;
		}

		const target = textNode ?? text;
		const offset = Math.min(caretOffset ?? value.length, target.textContent?.length ?? 0);
		const range = document.createRange();
		if (target.nodeType === Node.TEXT_NODE) {
			range.setStart(target, offset);
		} else {
			range.setStart(text, Math.min(offset, text.childNodes.length));
		}
		range.collapse(true);
		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
		(target.parentElement ?? text).focus();
		if (!dispatchInput) {
			return;
		}
		const event =
			typeof InputEvent === 'function'
				? new InputEvent('input', {
						bubbles: true,
						inputType: inputType ?? 'insertText',
						data: data ?? null
					})
				: (new Event('input', { bubbles: true }) as InputEvent);

		if (typeof InputEvent !== 'function' || event.inputType !== (inputType ?? 'insertText')) {
			Object.defineProperties(event, {
				inputType: {
					value: inputType ?? 'insertText',
					configurable: true
				},
				data: {
					value: data ?? null,
					configurable: true
				}
			});
		}

		text.dispatchEvent(event);
	}, payload);
};

export const mutateDomTextWithoutInput = async (
	page: Page,
	payload: {
		textIndex: number;
		value: string;
		caretOffset?: number;
	}
) => applyDomTextMutation(page, payload);

export const replaceManagedTextWithUnmanagedWrapper = async (
	page: Page,
	payload: {
		textIndex: number;
		value: string;
		caretOffset?: number;
	}
) => {
	await page.evaluate(({ textIndex, value, caretOffset }) => {
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const text = texts[textIndex];
		if (!text?.parentNode) {
			throw new Error(`Missing replaceable text node at index ${textIndex}`);
		}

		const wrapper = document.createElement('span');
		wrapper.dataset.testUnmanagedReplacement = 'true';
		wrapper.textContent = value;
		text.parentNode.replaceChild(wrapper, text);

		const replacementText = wrapper.firstChild ?? wrapper;
		const offset = Math.min(caretOffset ?? value.length, replacementText.textContent?.length ?? 0);
		const range = document.createRange();
		if (replacementText.nodeType === Node.TEXT_NODE) {
			range.setStart(replacementText, offset);
		} else {
			range.setStart(wrapper, Math.min(offset, wrapper.childNodes.length));
		}
		range.collapse(true);

		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
		wrapper.focus();
	}, payload);
};

export const insertUnmanagedDomNode = async (
	page: Page,
	payload: {
		textIndex: number;
		text?: string;
	}
) => {
	await page.evaluate(({ textIndex, text: insertedText }) => {
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const text = texts[textIndex];
		const paragraph = text?.closest('p');
		if (!text || !paragraph) {
			throw new Error(`Missing paragraph for text node at index ${textIndex}`);
		}
		const injected = document.createElement('span');
		injected.dataset.testUnmanaged = 'true';
		injected.textContent = insertedText ?? ' injected';
		paragraph.append(injected);
	}, payload);
};

export const insertUnmanagedLineBreak = async (
	page: Page,
	payload: {
		textIndex: number;
	}
) => {
	await page.evaluate(({ textIndex }) => {
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const text = texts[textIndex];
		if (!text) {
			throw new Error(`Missing text node at index ${textIndex}`);
		}
		const lineBreak = document.createElement('br');
		lineBreak.dataset.testUnmanagedBr = 'true';
		text.append(lineBreak);
	}, payload);
};

export const removeManagedTextNode = async (
	page: Page,
	payload: {
		textIndex: number;
	}
) => {
	await page.evaluate(({ textIndex }) => {
		const texts = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-content]'));
		const text = texts[textIndex];
		if (!text) {
			throw new Error(`Missing text node at index ${textIndex}`);
		}

		text.remove();
	}, payload);
};

export const removeManagedBlockNode = async (
	page: Page,
	payload: {
		blockIndex: number;
	}
) => {
	await page.evaluate(({ blockIndex }) => {
		const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-edytor-block]'));
		const block = blocks[blockIndex];
		if (!block) {
			throw new Error(`Missing block node at index ${blockIndex}`);
		}

		block.remove();
	}, payload);
};

export const dispatchDomTextInputMutation = async (
	page: Page,
	payload: {
		textIndex: number;
		value: string;
		caretOffset?: number;
		inputType?: string;
		data?: string | null;
	}
) => applyDomTextMutation(page, { ...payload, dispatchInput: true });

export const dispatchPaste = async (
	page: Page,
	payload: {
		text?: string;
		html?: string;
		data?: Record<string, string>;
	}
) => {
	await page.evaluate(({ text, html, data }) => {
		const target =
			document.querySelector<HTMLElement>('[data-edytor]') ??
			document
				.querySelector<HTMLElement>('[data-testid="shadow-editor-host"]')
				?.shadowRoot?.querySelector<HTMLElement>('[data-edytor]');
		if (!target) {
			throw new Error('Missing [data-edytor] root');
		}

		const event = new Event('paste', {
			bubbles: true,
			cancelable: true
		}) as ClipboardEvent;

		Object.defineProperty(event, 'clipboardData', {
			value: {
				getData: (type: string) => {
					if (data?.[type] !== undefined) {
						return data[type];
					}
					if (type === 'text/html') {
						return html ?? '';
					}
					if (type === 'text/plain') {
						return text ?? '';
					}
					return '';
				}
			} satisfies Pick<DataTransfer, 'getData'>,
			configurable: true
		});

		target.dispatchEvent(event);
	}, payload);
};

/**
 * Pin the model caret to a `[data-edytor-content]` element offset and
 * dispatch the paste SYNCHRONOUSLY in the same task.
 *
 * The paste pipeline resolves its insertion point from
 * `selection.state` — but a `selectionchange` queued behind a selection
 * wait can still revert the model caret to wherever the browser last
 * put the native selection before the dispatch runs (Gecko/WebKit
 * relocate a caret at the end of a '\n' text into a ZWSP placeholder,
 * which resolves to the NEXT text — across an inline atom). Setting the
 * model caret and dispatching in one task leaves no event-loop turn for
 * a stray derive to interleave. Use when the test's contract is "paste
 * lands at the caret", not native caret placement itself.
 */
export const dispatchPasteAtCaret = async (
	page: Page,
	payload: {
		blockIndex: number;
		contentIndex: number;
		yStart: number;
		text?: string;
		html?: string;
	}
) => {
	await page.evaluate(({ blockIndex, contentIndex, yStart, text, html }) => {
		const edytor = (window as Window & { __EDYTOR__?: any }).__EDYTOR__;
		const target =
			document.querySelector<HTMLElement>('[data-edytor]') ??
			document
				.querySelector<HTMLElement>('[data-testid="shadow-editor-host"]')
				?.shadowRoot?.querySelector<HTMLElement>('[data-edytor]');
		if (!edytor || !target) {
			throw new Error('Missing editor root');
		}

		const blockId = edytor.doc?.children(null)?.[blockIndex];
		const blk = blockId ? edytor.doc.block(blockId) : null;
		if (!blockId || !blk) {
			throw new Error(`Missing block at index ${blockIndex}`);
		}
		let seg = 0;
		let off = 0;
		for (const run of blk.runs as Array<{ atom?: true; text?: string }>) {
			if (seg === contentIndex) break;
			if ('atom' in run) {
				off += 1;
				seg += 2;
			} else {
				off += run.text?.length ?? 0;
			}
		}
		const pt = { block: blockId, offset: off + yStart };
		edytor.setSelection({ kind: 'range', anchor: pt, focus: pt });

		const event = new Event('paste', {
			bubbles: true,
			cancelable: true
		}) as ClipboardEvent;
		Object.defineProperty(event, 'clipboardData', {
			value: {
				getData: (type: string) => {
					if (type === 'text/html') {
						return html ?? '';
					}
					if (type === 'text/plain') {
						return text ?? '';
					}
					return '';
				}
			} satisfies Pick<DataTransfer, 'getData'>,
			configurable: true
		});
		target.dispatchEvent(event);
	}, payload);
};

export const dispatchClipboardEvent = async (page: Page, type: 'copy' | 'cut') => {
	return page.evaluate((eventType) => {
		const target =
			document.querySelector<HTMLElement>('[data-edytor]') ??
			document
				.querySelector<HTMLElement>('[data-testid="shadow-editor-host"]')
				?.shadowRoot?.querySelector<HTMLElement>('[data-edytor]');
		if (!target) {
			throw new Error('Missing [data-edytor] root');
		}

		const clipboardData: Record<string, string> = {};
		const event = new Event(eventType, {
			bubbles: true,
			cancelable: true
		}) as ClipboardEvent;

		Object.defineProperty(event, 'clipboardData', {
			value: {
				getData: (type: string) => clipboardData[type] ?? '',
				setData: (type: string, value: string) => {
					clipboardData[type] = value;
					return true;
				}
			},
			configurable: true
		});

		const dispatched = target.dispatchEvent(event);
		return {
			defaultPrevented: event.defaultPrevented || !dispatched,
			clipboardData
		};
	}, type);
};

/**
 * The page's clock, held where a row asserts a named browser window (the
 * composition tail, the IME post-commit jump, the history's capture window, a
 * native input's repair deadline). Install it before the page loads; `hold()`
 * stops page time (`Date`, `performance.now`, the page's timers) where the
 * row's window opens, `run(ms)` lets `ms` of page time pass (the timers due
 * fire), `release()` lets it flow again. Inside a hold the runner's latency
 * between two commands is no page time: the windows are the row's, never the
 * machine's (a CI runner several times slower than a laptop).
 */
export const pageClock = async (page: Page) => {
	await page.clock.install();
	return {
		// Page time jumps a little ahead (past one command's round trip, firing
		// the timers due: the page was at rest) and stops there.
		hold: async () => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 5_000),
		run: (ms: number) => page.clock.runFor(ms),
		release: () => page.clock.resume()
	};
};

export const dispatchComposition = async (
	page: Page,
	steps: Array<
		| {
				type: 'compositionstart' | 'compositionupdate' | 'compositionend';
				data?: string;
		  }
		| {
				type: 'beforeinput';
				inputType: string;
				data?: string;
				cancelable?: boolean;
		  }
	>,
	/** `held`: the page clock is held (`pageClock`): each event's turn is a message task, no timer. */
	options: { held?: boolean } = {}
) => {
	await page.evaluate(
		async ({ sequence, held }) => {
			const target = document.querySelector<HTMLElement>('[data-edytor]');
			if (!target) {
				throw new Error('Missing [data-edytor] root');
			}

			const flushEventTurn = () =>
				new Promise<void>((resolve) => {
					if (!held) return void setTimeout(resolve, 0);
					const channel = new MessageChannel();
					channel.port1.onmessage = () => resolve();
					channel.port2.postMessage(0);
				});

			for (const step of sequence) {
				if (step.type === 'beforeinput') {
					const event =
						typeof InputEvent === 'function'
							? new InputEvent('beforeinput', {
									bubbles: true,
									cancelable: step.cancelable ?? true,
									inputType: step.inputType,
									data: step.data ?? ''
								})
							: (new Event('beforeinput', {
									bubbles: true,
									cancelable: step.cancelable ?? true
								}) as InputEvent);

					if (typeof InputEvent !== 'function' || event.inputType !== step.inputType) {
						Object.defineProperties(event, {
							inputType: {
								value: step.inputType,
								configurable: true
							},
							data: {
								value: step.data ?? '',
								configurable: true
							}
						});
					}

					target.dispatchEvent(event);
					await flushEventTurn();
					continue;
				}

				const event =
					typeof CompositionEvent === 'function'
						? new CompositionEvent(step.type, {
								bubbles: true,
								cancelable: true,
								data: step.data ?? ''
							})
						: (new Event(step.type, {
								bubbles: true,
								cancelable: true
							}) as CompositionEvent);

				if (typeof CompositionEvent !== 'function' || event.data !== (step.data ?? '')) {
					Object.defineProperty(event, 'data', {
						value: step.data ?? '',
						configurable: true
					});
				}

				target.dispatchEvent(event);
				await flushEventTurn();
			}
		},
		{ sequence: steps, held: options.held ?? false }
	);
};

export const blurEditor = async (page: Page) => {
	await page.evaluate(() => {
		const target = document.querySelector<HTMLElement>('[data-edytor]');
		target?.blur();
	});
};

export const resetNativeEditingState = async (page: Page) => {
	for (const key of [
		'Meta',
		'MetaLeft',
		'MetaRight',
		'Control',
		'ControlLeft',
		'ControlRight',
		'Shift',
		'ShiftLeft',
		'ShiftRight',
		'Alt',
		'AltLeft',
		'AltRight',
		'AltGraph'
	]) {
		try {
			await page.keyboard.up(key);
		} catch {
			// Firefox rejects some physical key aliases when no matching key is pressed.
		}
	}

	await page.evaluate(() => {
		const selections = new Set<Selection>();
		const windowSelection = window.getSelection?.();
		const documentSelection = document.getSelection?.();

		if (windowSelection) {
			selections.add(windowSelection);
		}
		if (documentSelection) {
			selections.add(documentSelection);
		}

		for (const selection of selections) {
			selection.removeAllRanges();
		}

		if (document.activeElement instanceof HTMLElement) {
			document.activeElement.blur();
		}

		document.dispatchEvent(new Event('selectionchange'));
	});
	await page.waitForTimeout(0);
};

export const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';

/**
 * Hold back every `selectionchange` from the editor (a capture listener on the
 * window stops it), as a busy main thread delays the task the browser queued
 * for it, so the keys after a press run first. Returns the release, which
 * dispatches one `selectionchange` for what was held.
 */
export const holdSelectionChange = async (page: Page) => {
	await page.evaluate(() => {
		const stop = (event: Event) => event.stopImmediatePropagation();
		window.addEventListener('selectionchange', stop, { capture: true });
		(window as unknown as { __releaseSelectionChange: () => void }).__releaseSelectionChange =
			() => {
				window.removeEventListener('selectionchange', stop, { capture: true });
				document.dispatchEvent(new Event('selectionchange'));
			};
	});
	return () =>
		page.evaluate(() =>
			(window as unknown as { __releaseSelectionChange: () => void }).__releaseSelectionChange()
		);
};

/**
 * Slow the page's main thread `rate` times (Chromium only, through the
 * DevTools protocol), as on a loaded CI runner, where a queued task such as a
 * press's `selectionchange` can run after the next input event. Returns the undo.
 */
export const throttleCpu = async (page: Page, rate = 4) => {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Emulation.setCPUThrottlingRate', { rate });
	return async () => {
		await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
		await cdp.detach();
	};
};

export const getWordKey = (page: Page) =>
	page.evaluate(() => (/Mac|iPod|iPhone|iPad/.test(window.navigator.platform) ? 'Alt' : 'Control'));

/** The image block's native link field, opened from "Add an image" when it is closed. */
export const imageLinkField = async (page: import('@playwright/test').Page) => {
	const field = page.locator('[data-edytor-type="image"] input[aria-label="Image link"]');
	if (!(await field.count()))
		await page.locator('[data-edytor-type="image"] [data-edytor-image-add]').click();
	return field;
};

/**
 * Note the drag events the page receives (`dragTo`): in Chromium the
 * protocol's drag move is answered before the page handled it, so a read or a
 * release right after it can act on the previous move's placement on a busy
 * runner. Call once after the page loaded, before the drag.
 */
export const recordDrag = (page: Page) =>
	page.evaluate(() => {
		const record = window as unknown as { __dragStarted?: boolean; __dragY?: number };
		window.addEventListener('dragstart', () => (record.__dragStarted = true), { capture: true });
		for (const type of ['dragenter', 'dragover'])
			window.addEventListener(type, (event) => (record.__dragY = (event as DragEvent).clientY), {
				capture: true
			});
	});

/** Move the pointer; in Chromium, wait until the page handled the drag event at that height. */
export const dragTo = async (page: Page, x: number, y: number) => {
	await page.mouse.move(x, y);
	if (page.context().browser()?.browserType().name() !== 'chromium') return;
	await page.waitForFunction((y) => {
		const record = window as unknown as { __dragStarted?: boolean; __dragY?: number };
		return !record.__dragStarted || Math.abs((record.__dragY ?? -Infinity) - y) <= 1;
	}, y);
};

/**
 * Load the Notion theme and put its class on the editor itself (the theme's
 * documented alternative to an element around it): for a row that reads a
 * look, which is the theme's, never a plugin's.
 */
export const notionTheme = async (page: Page) => {
	await page.addStyleTag({
		content: readFileSync(new URL('../../src/lib/themes/notion.css', import.meta.url), 'utf8')
	});
	await page
		.locator('[data-edytor]')
		.first()
		.evaluate((node) => node.classList.add('edytor-notion'));
};
