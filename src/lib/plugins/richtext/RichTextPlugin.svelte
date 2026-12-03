<script module lang="ts">
	import './richtext.css';
	import { getContext, type Snippet } from 'svelte';
	import type {
		Plugin,
		BlockDefinition,
		BlockSnippetPayload,
		PlaceholderView
	} from '$lib/plugins.js';
	import { branded } from '../brand.js';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import { presetId } from '$lib/kinds.js';
	import type { SerializableContent } from '$lib/utils/json.js';
	import type { HotKey } from '$lib/session/keymap.js';
	import {
		openLink,
		pastedLink,
		richTextOperations,
		typedLink,
		type RichTextMark
	} from './richTextOperations.js';
	import { marksForInsertion } from '$lib/session/editing/text.js';
	import { firstUriListEntry } from '$lib/events/dataTransferPayload.js';
	import { flipToggles, shownSelectionBlocks } from '$lib/selection/replaceSelection.js';
	import { mediaKinds } from '$lib/crdt/semantics.js';
	import { richTextEnglish, keywordsOf, labelsOf, type RichTextLabels } from '$lib/labels.js';
	import { DEFAULT_CALLOUT_ICON, calloutIcons, calloutPickers, iconOf } from './callouts.js';
	import { listen } from '$lib/utils/listen.js';
	import {
		HEADING_LEVELS,
		headingLevel,
		richTextForms,
		richTextMarkForms
	} from '$lib/export/forms.js';
	import { onLastLine } from '$lib/session/navigation.js';
	import { bodyShows } from '$lib/selection/visibility.js';
	import { openBody } from './body.js';
	import { flowOfMarkdown } from '$lib/clipboard/textBlocks.js';
	import { inCodeLines } from '$lib/session/inputRules.js';
	import {
		calloutIcon as makeCalloutIcon,
		emptyBody as makeEmptyBody,
		richTextControls,
		todoCheckbox,
		toggleTodo,
		type CalloutIconPayload,
		type EmptyBodyPayload,
		type TodoCheckboxPayload
	} from './controls.svelte.js';

	export type { CalloutIconPayload, EmptyBodyPayload, TodoCheckboxPayload };
	export { richTextOperations };

	const FMT_MARKS: Record<string, RichTextMark> = {
		formatBold: 'bold',
		formatItalic: 'italic',
		formatUnderline: 'underline',
		formatStrikeThrough: 'strike',
		formatSuperscript: 'superscript',
		formatSubscript: 'subscript'
	};
	const NAMED: Record<string, 'list' | 'todo' | 'toggle' | 'quote' | 'callout'> = {
		'bulleted-list-item': 'list',
		'numbered-list-item': 'list',
		'todo-item': 'todo',
		toggle: 'toggle',
		quote: 'quote',
		callout: 'callout'
	};
	const isDisclosure = (t: string) => t === 'toggle' || t === 'toggle-heading';

	export const richTextPlaceholder = (
		{ type, data, focused }: PlaceholderView,
		edytor?: Edytor
	): string | null => {
		const { placeholders: p } = labelsOf(edytor, 'richText', richTextEnglish);
		if (type === 'heading' || type === 'toggle-heading')
			return p[type === 'heading' ? 'heading' : 'toggleHeading'](
				Number(headingLevel(data.level).slice(1)) as 1 | 2 | 3
			);
		if (Object.hasOwn(NAMED, type)) return p[NAMED[type]!];
		if (type === 'codeLine' || !focused) return null;
		return type === 'image' || Object.hasOwn(mediaKinds, type) ? p.caption : p.empty;
	};

	export type RichTextPluginOptions = {
		callout?: { icon?: string };
		checkbox?: Snippet<[TodoCheckboxPayload]>;
		calloutIcon?: Snippet<[CalloutIconPayload]>;
		emptyBody?: Snippet<[EmptyBodyPayload]>;
	};

	const TURN_INTO = [
		'paragraph',
		'heading1',
		'heading2',
		'heading3',
		'todo-item',
		'bulleted-list-item',
		'numbered-list-item',
		'toggle',
		'code'
	];

	export const createRichTextPlugin = (options: RichTextPluginOptions = {}): Plugin =>
		branded('richText', (edytor) => {
			const labels = labelsOf(edytor, 'richText', richTextEnglish);
			if (edytor && !calloutIcons.has(edytor)) {
				calloutIcons.set(edytor, options.callout?.icon ?? DEFAULT_CALLOUT_ICON);
				richTextControls.set(edytor, options);
			}
			const { kinds, marks: words } = labels;
			const icon = options.callout?.icon ?? DEFAULT_CALLOUT_ICON;
			let retyping: string | null = null;
			const opening = new Set<string>();
			const ops = richTextOperations(edytor);
			let autolinking = false;
			edytor.parseMarkdownPaste ??= (plain) => {
				const s = edytor.idToBlock.get(edytor.selection.projection.start?.block ?? '');
				return s && inCodeLines(edytor, s) ? null : flowOfMarkdown(edytor, plain);
			};
			const linkable = () => {
				const { value, projection: p } = edytor.selection;
				return value.kind === 'text' && !p.islandRoot && !p.voidRoot && edytor.marks.has('link');
			};
			const hotkeys: Record<string, HotKey> = {
				arrowdown: ({ prevent }) => {
					const h = onLastLine(edytor);
					if (h && !h.hasChildren && bodyShows(h) && edytor.dispatcher.permits())
						prevent(() => void openBody(h));
				},
				'mod+enter': ({ prevent }) => {
					const bs = shownSelectionBlocks(edytor);
					const todos = bs.filter((b) => b.type === 'todo-item');
					if (todos.length)
						prevent(() => {
							edytor.dispatcher.each('setBlock', todos, toggleTodo);
							flipToggles(bs);
						});
				}
			};
			for (const [k, m, v] of [
				['mod+b', 'bold'],
				['mod+i', 'italic'],
				['mod+u', 'underline'],
				['mod+e', 'code'],
				['mod+shift+s', 'strike'],
				['mod+shift+x', 'strike'],
				['mod+shift+h', 'color', 'red']
			] as [string, RichTextMark, SerializableContent?][])
				hotkeys[k] = ({ prevent }) => prevent(() => ops.setMarkAtRange(m, v));
			TURN_INTO.forEach((t, d) => {
				const id = `block.${t}`;
				hotkeys[`mod+alt+${d}`] = ({ prevent }) => {
					if (edytor.commands.has(id)) prevent(() => void edytor.runCommand(id));
				};
			});
			const marks: NonNullable<ReturnType<Plugin>['marks']> = { ...richTextMarkForms };
			for (const [n, sym] of [
				['bold', 'B'],
				['italic', 'I'],
				['underline', 'U'],
				['strike', 'S'],
				['code', '</>']
			] as const)
				marks[n] = { ...richTextMarkForms[n], toolbar: { label: words[n], icon: sym } };
			const forms = richTextForms((d) => iconOf(d, edytor));
			const heads = [kinds.heading1, kinds.heading2, kinds.heading3];
			const tHeads = [kinds.toggleHeading1, kinds.toggleHeading2, kinds.toggleHeading3];
			const disc = { container: true, snippet: details, viewState: ['open'] };
			const blocks: Record<string, BlockDefinition> = {
				paragraph: { snippet: paragraph },
				...forms,
				heading: {
					...forms.heading,
					snippet: textThenChildren,
					presets: HEADING_LEVELS.map((level, i) => ({
						label: heads[i]!,
						icon: `H${'₁₂₃'[i]}`,
						keywords: [level, ...[['title'], ['subtitle'], []][i]!],
						data: { level },
						markdown: [`${'#'.repeat(i + 1)} `]
					}))
				},
				'bulleted-list-item': {
					...forms['bulleted-list-item'],
					continues: true,
					snippet: listItem
				},
				'numbered-list-item': {
					...forms['numbered-list-item'],
					continues: true,
					snippet: listItem
				},
				'todo-item': { ...forms['todo-item'], continues: true, snippet: todoItem },
				toggle: { ...forms.toggle, continues: true, ...disc },
				'toggle-heading': {
					...forms['toggle-heading'],
					...disc,
					presets: HEADING_LEVELS.map((level, i) => {
						const h = `${'#'.repeat(i + 1)} `;
						return {
							label: tHeads[i]!,
							icon: `▸H${'₁₂₃'[i]}`,
							keywords: ['toggle', 'heading', 'collapse'],
							data: { level },
							markdownFrom: { heading: ['> '], toggle: [h], 'toggle-heading': [h] }
						};
					})
				},
				callout: {
					...forms.callout,
					container: true,
					body: true,
					snippet: callout,
					presets: [{ label: kinds.callout, icon: '✦', keywords: ['note', 'tip'], data: { icon } }],
					menu: (b) => {
						const picker = calloutPickers.get(edytor);
						return picker
							? [
									{
										id: 'callout.icon',
										label: labels.calloutIcon.change,
										icon: 'block.callout',
										run: () => picker.open(b)
									}
								]
							: [];
					}
				},
				quote: { ...forms.quote, container: true, snippet: textThenChildren },
				divider: { ...forms.divider, empty: { content: [], children: [] } },
				'ordered-list': { ...forms['ordered-list'], snippet: list },
				'unordered-list': { ...forms['unordered-list'], snippet: list },
				'list-item': { ...forms['list-item'], snippet: listItem }
			};
			for (const [t, k, sym, kw, md, data] of [
				['paragraph', 'paragraph', 'T', ['paragraph', 'plain']],
				['bulleted-list-item', 'bulletedList', '•', ['bullet', 'ul'], ['- ', '* ', '+ ']],
				['numbered-list-item', 'numberedList', '1.', ['number', 'ol'], ['1. ', 'a. ', 'i. ']],
				['todo-item', 'todoList', '☐', ['task', 'check'], ['[ ] ', '[] '], { checked: false }],
				['toggle', 'toggleList', '▸', ['details', 'expand'], ['> ']],
				['quote', 'quote', '❝', undefined, ['" ']],
				['divider', 'divider', '—', ['hr', 'separator'], ['---']]
			] as [
				string,
				keyof RichTextLabels['kinds'],
				string,
				string[]?,
				string[]?,
				Record<string, SerializableContent>?
			][])
				blocks[t]!.presets = [{ label: kinds[k], icon: sym, keywords: kw, markdown: md, data }];
			for (const [t, def] of Object.entries(blocks))
				def.presets = def.presets?.map((row, i, rows) => {
					const own = keywordsOf(edytor, presetId(t, i, rows.length), row.keywords);
					return own ? { ...row, keywords: own } : row;
				});
			return {
				hotkeys,
				onPaste: ({ e, prevent }) => {
					if (!linkable()) return;
					const href = pastedLink(e.clipboardData?.getData('text/plain'));
					if (!href) return;
					const { startText: text, yStart } = edytor.selection.textRange();
					if (!edytor.selection.projection.isCollapsed)
						return prevent(() =>
							edytor.dispatcher.run('insertFromPaste', () => ops.setLinkAtRange({ href }))
						);
					const cur =
						text && marksForInsertion(text, yStart, { pending: edytor.selection.pending });
					if (!cur || cur.link || cur.code) return;
					prevent(() => {
						const end = yStart + href.length;
						edytor.dispatcher.run('insertFromPaste', () => {
							edytor.insertText(text.parent.id, text.segStart + yStart, href);
							edytor.dispatcher.caretIn(text, end);
						});
						if (text.stringContent.slice(yStart, end) === href)
							ops.linkText(text, yStart, end, href);
					});
				},
				onBeforeOperation: (ch) => {
					if (ch.operation === 'setBlockType') {
						retyping =
							isDisclosure(ch.payload[1]) && !isDisclosure(ch.block.type) && !ch.block.hasChildren
								? ch.block.id
								: null;
					}
					if (autolinking || ch.operation !== 'insertText' || ch.payload[2] !== ' ' || !linkable())
						return;
					const { startText, yStart } = edytor.selection.textRange();
					const { payload, text, prevent } = ch;
					if (
						!edytor.selection.projection.isCollapsed ||
						!text ||
						text !== startText ||
						payload[1] !== text.segStart + yStart
					)
						return;
					const found = typedLink(text.stringContent.slice(0, yStart));
					const end = found && found.start + found.href.length;
					if (
						!found ||
						!end ||
						text
							.getMarksAtRange(found.start, end)
							.some(({ marks: m }) => m && ('link' in m || 'code' in m))
					)
						return;
					prevent(() => {
						autolinking = true;
						try {
							edytor.insertText(...payload);
						} finally {
							autolinking = false;
						}
						edytor.dispatcher.caretIn(text, yStart + 1);
						ops.linkText(text, found.start, end, found.href);
					});
				},
				onAfterOperation: (ch) => {
					if (retyping !== ch.block.id) return;
					retyping = null;
					if (isDisclosure(ch.block.type)) opening.add(ch.block.id);
				},
				onBlockAttached: ({ node, block }) => {
					if (opening.delete(block.id) && node instanceof HTMLDetailsElement) node.open = true;
				},
				onEdytorAttached: ({ node }) =>
					listen(node, 'click', (ev: MouseEvent) => {
						if (!ev.metaKey && !(ev.ctrlKey && !edytor.keymap.isMac)) return;
						const a =
							ev.target instanceof Element ? ev.target.closest('a[href][data-edytor-mark]') : null;
						const href = a && node.contains(a) && a.getAttribute('href');
						if (!href) return;
						ev.preventDefault();
						openLink(href, node.ownerDocument.defaultView);
					}),
				onBeforeInput: ({ e, prevent }) => {
					const { inputType: t, data } = e;
					const m = FMT_MARKS[t];
					if (m) prevent(() => ops.setMarkAtRange(m));
					else if (t === 'formatRemove') prevent(() => ops.removeAllMarksAtRange());
					else if ((t === 'formatFontColor' || t === 'formatBackColor') && data)
						prevent(() =>
							ops.setMarkValueAtRange(t === 'formatFontColor' ? 'color' : 'highlight', data)
						);
					else if (t === 'insertLink') {
						const href =
							data ??
							firstUriListEntry(e.dataTransfer?.getData('text/uri-list')) ??
							e.dataTransfer?.getData('text/plain');
						if (href) prevent(() => ops.setLinkAtRange({ href }));
					} else if (t === 'insertOrderedList' || t === 'insertUnorderedList')
						prevent(
							() =>
								void edytor.runCommand(
									`block.${t === 'insertOrderedList' ? 'numbered' : 'bulleted'}-list-item`
								)
						);
					else if (t === 'insertHorizontalRule') prevent(() => void ops.insertDividerAtSelection());
				},
				marks,
				blocks
			};
		});
</script>

<!-- prettier-ignore -->
{#snippet nested(children: Snippet)}<div data-edytor-children>{@render children()}</div>{/snippet}
<!-- prettier-ignore -->
{#snippet emptyHint(block: BlockSnippetPayload['block'], kind: 'toggle' | 'callout')}<!--
-->{@const view = getContext<Edytor>('edytor')}{@const own = richTextControls.get(view)}<!--
-->{@const hint = makeEmptyBody(view, block, kind)}{#if hint && own?.emptyBody}{@render own.emptyBody(hint)}{:else if hint}<div {@attach hint.control}>{hint.label}</div>{/if}<!--
-->{/snippet}
<!-- prettier-ignore -->
{#snippet paragraph({ content, children }: BlockSnippetPayload)}<p>{@render content()}</p>{#if children}{@render nested(children)}{/if}{/snippet}
<!-- prettier-ignore -->
{#snippet textThenChildren({ content, children }: BlockSnippetPayload)}{@render content()}{#if children}{@render nested(children)}{/if}{/snippet}
<!-- prettier-ignore -->
{#snippet listItem({ content, children }: BlockSnippetPayload)}<div>{@render content()}</div>{#if children}{@render nested(children)}{/if}{/snippet}
<!-- prettier-ignore -->
{#snippet todoItem({ block, content, children }: BlockSnippetPayload<{ checked?: boolean }>)}<!--
-->{@const view = getContext<Edytor>('edytor')}{@const own = richTextControls.get(view)}{@const box = todoCheckbox(view, () => block)}<!--
-->{#if own?.checkbox}{@render own.checkbox(box)}{:else}<input type="checkbox" data-edytor-todo-checkbox contenteditable="false" aria-label={box.label} checked={box.checked} {@attach box.control} />{/if}<!--
--><div>{@render content()}</div>{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}
<!-- prettier-ignore -->
{#snippet details({ block, content, children }: BlockSnippetPayload)}<!--
--><summary>{@render content()}</summary>{#if children}{@render nested(children)}{:else}{@const view = getContext<Edytor>('edytor')}{@const own = richTextControls.get(view)}{@const hint = makeEmptyBody(view, block, 'toggle')}{#if hint && own?.emptyBody}{@render own.emptyBody(hint)}{:else if hint}<div {@attach hint.control}>{hint.label}</div>{/if}{/if}<!--
-->{/snippet}
<!-- prettier-ignore -->
{#snippet callout({ block, content, children }: BlockSnippetPayload<{ icon?: string }>)}<!--
-->{@const view = getContext<Edytor>('edytor')}{@const own = richTextControls.get(view)}{@const ci = makeCalloutIcon(view, () => block)}<!--
-->{#if own?.calloutIcon}{#if ci.editable || ci.icon}{@render own.calloutIcon(ci)}{/if}{:else if ci.editable}<button type="button" {@attach ci.control}>{ci.icon}</button>{:else if ci.icon}<span data-edytor-callout-icon contenteditable="false" aria-hidden="true" {@attach ci.control}>{ci.icon}</span>{/if}<!--
--><div data-edytor-callout-title>{@render content()}</div>{#if children}{@render nested(children)}{:else}{@render emptyHint(block, 'callout')}{/if}<!--
-->{/snippet}
<!-- prettier-ignore -->
{#snippet list({ children }: BlockSnippetPayload)}{#if children}<div>{@render children()}</div>{/if}{/snippet}
