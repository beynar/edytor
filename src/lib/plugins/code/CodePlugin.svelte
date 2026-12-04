<script module lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	import { codeForms } from '$lib/export/forms.js';
	import './code.css';
	import type { Plugin, MarkSnippetPayload, BlockSnippetPayload } from '$lib/plugins.js';
	import { Text } from '$lib/text/text.svelte.js';
	import { runIntent } from '$lib/events/beforeInputCommands.js';

	import { shown } from '$lib/selection/visibility.js';
	import { caretBeside } from '$lib/selection/replaceSelection.js';
	import { siblingSlot } from '$lib/session/handles.js';
	import CodeHeader from './CodeHeader.svelte';
	import { createLanguageMenu, languageMenus } from './languageMenu.svelte.js';
	import { codeEnglish, keywordsOf, labelsOf } from '$lib/labels.js';
	import {
		DEFAULT_CODE_SETTINGS,
		languageOf,
		tokenizeCode,
		type CodePluginOptions,
		type CodeSettings
	} from './languages.js';

	export {
		CODE_LANGUAGES,
		loadCodeLanguage,
		type CodeLanguage,
		type CodePluginOptions
	} from './languages.js';

	/** Auto-pairs typed at a collapsed caret in a code line. */
	const PAIRS: Record<string, string> = { '{': '}', '[': ']', '(': ')', '"': '"', "'": "'" };
	const CLOSERS = new Set(Object.values(PAIRS));
	const QUOTES = new Set(['"', "'"]);

	/**
	 * Code blocks, in the languages `options` lists (`code.language`): the
	 * header names the block's language and picks another; each line is
	 * highlighted with its block's language, its grammar loaded the first
	 * time a line of it renders.
	 */
	export const createCodePlugin =
		(options: CodePluginOptions = {}): Plugin =>
		(edytor) => {
			const own: CodeSettings = {
				languages: options.languages ?? DEFAULT_CODE_SETTINGS.languages,
				defaultLanguage: options.defaultLanguage ?? DEFAULT_CODE_SETTINGS.defaultLanguage,
				header: options.header,
				menu: options.menu
			};
			// The view's code options and language list: the first code plugin
			// listed owns them, as it draws the kind (first listed wins); the
			// header reads them from it.
			if (edytor && !languageMenus.has(edytor))
				languageMenus.set(edytor, createLanguageMenu(edytor, own));
			const byId = (id?: string | null) => (id ? edytor.idToBlock.get(id) : undefined);
			const activeLine = () => {
				const r = edytor.selection.textRange();
				return r.startText?.parent.type === 'codeLine' ? r : null;
			};
			const langs = new SvelteMap<string, string>();
			/**
			 * A line's language: tracks only the code block's language (never the
			 * parent code block's `childIds`), so splitting or deleting one line
			 * never re-tokenizes the other lines.
			 */
			const lineLanguage = (id: string) => {
				const parent = edytor.facade.parentOf(id);
				const lang =
					(parent ? langs.get(parent) : undefined) ??
					languageOf(parent ? edytor.facade.blockDataOf(parent) : undefined, own);
				return own.languages.find((row) => row.id === lang);
			};
			/**
			 * The code lines a selection touches, when both its ends are lines of
			 * one code block. A range ending at a line's start leaves that line out,
			 * as code editors do.
			 */
			const touchedLines = () => {
				const { startText, endText, yEnd } = edytor.selection.textRange();
				const { isCollapsed } = edytor.selection.projection;
				const [from, to] = [startText?.parent, endText?.parent];
				if (from?.type !== 'codeLine' || to?.type !== 'codeLine' || from.parent !== to.parent)
					return null;
				const lines = from.parent!.children.slice(from.index, to.index + 1);
				return !isCollapsed && lines.length > 1 && yEnd === 0 ? lines.slice(0, -1) : lines;
			};

			/**
			 * Tab (`1`) or Shift+Tab (`-1`) over code lines, as one command over
			 * several parts (`dispatcher.each`): each line the selection touches
			 * gains a leading tab, or loses one leading tab or up to two spaces (the
			 * tab size); a line a plugin vetoes is skipped and the others still
			 * move. The selection keeps its characters.
			 */
			const indent = (step: 1 | -1) => {
				const { startText, endText, yStart, yEnd } = edytor.selection.textRange();
				const { isReversed } = edytor.selection.projection;
				const shifts = new Map<Text, number>();
				const kind = step > 0 ? 'indentLines' : 'dedentLines';
				edytor.dispatcher.each(kind, touchedLines() ?? [], (line) => {
					const text = line.firstText;
					if (!text) return;
					if (step > 0) {
						edytor.insertText(line.id, text.segStart, '\t');
						return shifts.set(text, 1);
					}
					const removed = /^(\t| {1,2})/.exec(text.stringContent)?.[0].length ?? 0;
					if (!removed) return;
					edytor.deleteText(line.id, text.segStart, removed);
					shifts.set(text, -removed);
				});
				const moved = (text: Text | null, offset: number) =>
					Math.max(0, offset + (text ? (shifts.get(text) ?? 0) : 0));
				if (startText && endText)
					edytor.selection.selectText(
						startText,
						moved(startText, yStart),
						endText,
						moved(endText, yEnd),
						isReversed
					);
			};

			const ownMenu = () => {
				const menu = languageMenus.get(edytor);
				return menu?.settings === own ? menu : undefined;
			};
			return {
				onDocChange: (c) => {
					for (const [id, m] of c.meta)
						if (m.type === 'code') langs.set(id, languageOf(m.data, own));
					for (const id of c.removed) langs.delete(id);
					for (const [id, b] of c.added)
						if (b.type === 'code' && langs.has(id)) langs.set(id, languageOf(b.data, own));
				},
				onEdytorAttached: ({ node }) => {
					const menu = ownMenu();
					const snippet = menu?.settings.menu;
					return snippet && menu.panel.mount(node, snippet, menu, () => menu.open !== null);
				},
				hotkeys: {
					'alt+f10': ({ prevent }) => {
						const button = ownMenu()?.buttonAtCaret();
						if (button) prevent(() => button.focus({ preventScroll: true }));
					},
					'mod+a': ({ prevent }) => {
						const r = activeLine();
						if (!r || edytor.selection.selectedBlocks.size) return;
						const code = byId(edytor.selection.projection.islandRoot);
						const [first, last] = [code?.firstEditableText, code?.lastEditableText];
						if (
							first &&
							last &&
							!(
								r.startText === first &&
								r.yStart === 0 &&
								r.endText === last &&
								r.yEnd === last.length
							)
						)
							prevent(() => edytor.selection.selectText(first, 0, last, last.length));
					},
					escape: () => {
						const r = activeLine();
						if (r) for (const g of edytor.suggestions.at(r.startText!.parent.id).end) g.discard();
					},
					tab: ({ prevent }) => {
						const r = activeLine();
						if (!r) return;
						const t = r.startText!;
						const ghost = edytor.suggestions.at(t.parent.id).end.at(-1);
						if (ghost) return prevent(() => ghost.accept());
						if (edytor.selection.projection.isCollapsed)
							return prevent(() => {
								edytor.insertText(t.parent.id, t.segStart + r.yStart, '\t');
								edytor.selection.selectText(t, r.yStart + 1);
							});
						if (touchedLines()) prevent(() => indent(1));
					},
					'shift+tab': ({ prevent }) => {
						if (touchedLines()) prevent(() => indent(-1));
					},
					'shift+enter': ({ prevent }) => {
						const r = activeLine();
						if (!r) return;
						const line = r.startText!.parent;
						if (edytor.selection.projection.isCollapsed && line.isEmpty) {
							const next = () =>
								byId(edytor.insertBlocks(siblingSlot(line), [{ type: 'codeLine' }]).ids[0]);
							return prevent(() => edytor.dispatcher.caretIn(next()?.firstText, 0));
						}
						prevent(() => runIntent(edytor, 'insertParagraph'));
					}
				},
				onBeforeOperation: ({ operation, payload, block, prevent }) => {
					// Delete before a code block: an empty block is removed, the caret at
					// the end of the text before it (else the start of the code); any other
					// is refused.
					const code = operation === 'mergeForward' ? shown(block, 'blockAfter') : null;
					if (code?.type === 'code') {
						if (!block.isEmpty) prevent();
						prevent(() => {
							const before = caretBeside(block, 'blockBefore', new Set([block]));
							edytor.deleteBlock(block.id);
							edytor.dispatcher.caretIn(
								before?.text ?? code.firstEditableText,
								before?.offset ?? 0
							);
						});
					}
					// Backspace in an empty block right after a code block removes it; the
					// caret goes to the end of the code (the merge would be refused).
					const previous =
						operation === 'mergeBackward' && block.type !== 'codeLine' && block.isEmpty
							? shown(block, 'blockBefore')
							: null;
					if (previous?.type === 'codeLine') {
						prevent(() => {
							edytor.deleteBlock(block.id);
							const text = previous.lastText;
							edytor.dispatcher.caretIn(text, text?.length ?? 0);
						});
					}
					if (block.type !== 'codeLine') return;
					const { startText } = edytor.selection.textRange();
					const { isCollapsed } = edytor.selection.projection;
					if (operation === 'insertText' && isCollapsed && startText) {
						const [id, offset, value, marks] = payload;
						const [at, line] = [offset - startText.segStart, startText.stringContent];
						// A closer typed before the same character steps over it.
						if (CLOSERS.has(value) && line[at] === value) {
							prevent(() => edytor.dispatcher.caretIn(startText, at + 1));
						}
						// Quotes pair only at a word boundary: the apostrophe in `don't` stays single.
						const inWord = QUOTES.has(value) && /\w/.test((line[at - 1] ?? '') + (line[at] ?? ''));
						if (Object.hasOwn(PAIRS, value) && !inWord) {
							return [id, offset, value + PAIRS[value], marks];
						}
					}
					// A code line never merges out of its island's first or last slot
					// (the code block renders no content of its own).
					const siblings = block.parent?.children.length ?? 0;
					if (operation === 'mergeBackward' && block.index === 0) prevent();
					if (operation === 'mergeForward' && block.index === siblings - 1) prevent();
				},

				blocks: {
					code: {
						...codeForms().code,
						snippet: code,
						presets: [
							{
								label: labelsOf(edytor, 'code', codeEnglish).code,
								icon: '</>',
								keywords: keywordsOf(edytor, 'block.code', ['code block', 'snippet']),
								markdown: ['```'],
								group: 'Media'
							}
						],
						empty: { content: [], children: [{ type: 'codeLine', content: [{ text: '' }] }] }
					},
					codeLine: {
						...codeForms().codeLine,
						snippet: codeLine,
						transformText: ({ text, block }) =>
							tokenizeCode(text.stringContent, lineLanguage(block.id)),
						// A line holding newlines keeps its first line; each other becomes a code line after it.
						normalizeContent: ({ block }) => {
							const text = block.content.at(0);
							if (!(text instanceof Text)) return;
							const [first, ...rest] = text.stringContent.split('\n');
							if (!rest.length) return;
							return () => {
								const { edytor } = block;
								edytor.deleteText(block.id, first!.length, text.length - first!.length);
								edytor.insertBlocks(
									siblingSlot(block),
									rest.map((line) => ({ type: 'codeLine', content: [{ text: line }] }))
								);
							};
						}
					}
				},
				marks: {
					codeToken
				}
			};
		};
</script>

<!-- No whitespace between the header and the code (one node per block less to walk). -->
<!-- prettier-ignore -->
{#snippet code({ block, children }: BlockSnippetPayload<{ language?: string }>)}<!--
--><CodeHeader {block} /><pre class="th-code"><code>{@render children?.()}</code></pre><!--
-->{/snippet}

{#snippet codeLine({ content }: BlockSnippetPayload)}
	{@render content()}
{/snippet}

{#snippet codeToken({ content, mark }: MarkSnippetPayload)}
	<span class="th-{mark}">{@render content()}</span>
{/snippet}
