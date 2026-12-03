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
	import TodoCheckbox from './TodoCheckbox.svelte';
	import EmptyBody from './EmptyBody.svelte';
	import CalloutIcon from './CalloutIcon.svelte';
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

	const nativeFormatMarks: Record<string, RichTextMark> = {
		formatBold: 'bold',
		formatItalic: 'italic',
		formatUnderline: 'underline',
		formatStrikeThrough: 'strike',
		formatSuperscript: 'superscript',
		formatSubscript: 'subscript'
	};

	const disclosure = { viewState: ['open'] };
	const DISCLOSURES = new Set(['toggle', 'toggle-heading']);
	const NAMED: Record<string, 'list' | 'todo' | 'toggle' | 'quote' | 'callout'> = {
		'bulleted-list-item': 'list',
		'numbered-list-item': 'list',
		'todo-item': 'todo',
		toggle: 'toggle',
		quote: 'quote',
		callout: 'callout'
	};

	/**
	 * Notion's placeholders, in the view's `richText` labels (English by
	 * default): headings, lists, to-dos, toggles and quotes name their kind
	 * while empty; a paragraph invites a command only while focused.
	 */
	export const richTextPlaceholder = (
		{ type, data, focused }: PlaceholderView,
		edytor?: Edytor
	): string | null => {
		const { placeholders } = labelsOf(edytor, 'richText', richTextEnglish);
		if (type === 'heading' || type === 'toggle-heading')
			return placeholders[type === 'heading' ? 'heading' : 'toggleHeading'](
				Number(headingLevel(data.level).slice(1)) as 1 | 2 | 3
			);
		if (Object.hasOwn(NAMED, type)) return placeholders[NAMED[type]!];
		if (type === 'codeLine' || !focused) return null;
		return type === 'image' || Object.hasOwn(mediaKinds, type)
			? placeholders.caption
			: placeholders.empty;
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
			return richText(edytor, labels, options);
		});

	const MARK_KEYS: readonly [string, RichTextMark, SerializableContent?][] = [
		['mod+b', 'bold'],
		['mod+i', 'italic'],
		['mod+u', 'underline'],
		['mod+e', 'code'],
		['mod+shift+s', 'strike'],
		['mod+shift+x', 'strike'],
		['mod+shift+h', 'color', 'red']
	];
	const TOOLBAR_MARKS: readonly ['bold' | 'italic' | 'underline' | 'strike' | 'code', string][] = [
		['bold', 'B'],
		['italic', 'I'],
		['underline', 'U'],
		['strike', 'S'],
		['code', '</>']
	];
	const PRESET_DEF: readonly [
		string,
		(l: RichTextLabels['kinds']) => string,
		string,
		string[]?,
		string[]?,
		Record<string, SerializableContent>?
	][] = [
		['paragraph', (k) => k.paragraph, 'T', ['paragraph', 'plain']],
		['bulleted-list-item', (k) => k.bulletedList, '•', ['bullet', 'ul'], ['- ', '* ', '+ ']],
		['numbered-list-item', (k) => k.numberedList, '1.', ['number', 'ol'], ['1. ', 'a. ', 'i. ']],
		['todo-item', (k) => k.todoList, '☐', ['task', 'check'], ['[ ] ', '[] '], { checked: false }],
		['toggle', (k) => k.toggleList, '▸', ['details', 'expand'], ['> ']],
		['quote', (k) => k.quote, '❝', undefined, ['" ']],
		['divider', (k) => k.divider, '—', ['hr', 'separator'], ['---']]
	];

	const richText = (
		edytor: Edytor,
		labels: RichTextLabels,
		{ callout: calloutOptions, checkbox, calloutIcon, emptyBody }: RichTextPluginOptions
	): ReturnType<Plugin> => {
		const { kinds, marks: words } = labels;
		const icon = calloutOptions?.icon ?? DEFAULT_CALLOUT_ICON;
		let retyping: string | null = null;
		const opening = new Set<string>();
		const operations = richTextOperations(edytor);
		let autolinking = false;
		edytor.parseMarkdownPaste ??= (plain) => {
			const start = edytor.idToBlock.get(edytor.selection.projection.start?.block ?? '');
			return start && inCodeLines(edytor, start) ? null : flowOfMarkdown(edytor, plain);
		};
		const linkable = () => {
			const { value, projection } = edytor.selection;
			return (
				value.kind === 'text' &&
				!projection.islandRoot &&
				!projection.voidRoot &&
				edytor.marks.has('link')
			);
		};
		const hotkeys: Record<string, HotKey> = {
			arrowdown: ({ prevent }) => {
				const header = onLastLine(edytor);
				if (header && !header.hasChildren && bodyShows(header) && edytor.dispatcher.permits())
					prevent(() => void openBody(header));
			},
			'mod+enter': ({ prevent }) => {
				const blocks = shownSelectionBlocks(edytor);
				const todos = blocks.filter((b) => b.type === 'todo-item');
				if (todos.length)
					prevent(() => {
						edytor.dispatcher.each('setBlock', todos, toggleTodo);
						flipToggles(blocks);
					});
			}
		};
		for (const [key, mark, value] of MARK_KEYS)
			hotkeys[key] = ({ prevent }) => prevent(() => operations.setMarkAtRange(mark, value));
		TURN_INTO.forEach((type, digit) => {
			const id = `block.${type}`;
			hotkeys[`mod+alt+${digit}`] = ({ prevent }) => {
				if (edytor.commands.has(id)) prevent(() => void edytor.runCommand(id));
			};
		});
		const marks: NonNullable<ReturnType<Plugin>['marks']> = { ...richTextMarkForms };
		for (const [name, sym] of TOOLBAR_MARKS)
			marks[name] = { ...richTextMarkForms[name], toolbar: { label: words[name], icon: sym } };
		const headings = [kinds.heading1, kinds.heading2, kinds.heading3];
		const toggleHeadings = [kinds.toggleHeading1, kinds.toggleHeading2, kinds.toggleHeading3];
		const forms = richTextForms((data) => iconOf(data, edytor));
		const blocks: Record<string, BlockDefinition> = {
			paragraph: { snippet: paragraph },
			...forms,
			heading: {
				...forms.heading,
				snippet: textThenChildren,
				presets: HEADING_LEVELS.map((level, i) => ({
					label: headings[i]!,
					icon: `H${'₁₂₃'[i]}`,
					keywords: [level, ...[['title'], ['subtitle'], []][i]!],
					data: { level },
					markdown: [`${'#'.repeat(i + 1)} `]
				}))
			},
			'bulleted-list-item': { ...forms['bulleted-list-item'], continues: true, snippet: listItem },
			'numbered-list-item': { ...forms['numbered-list-item'], continues: true, snippet: listItem },
			'todo-item': {
				...forms['todo-item'],
				continues: true,
				snippet: checkbox ? todoItemOwn : todoItem
			},
			toggle: {
				...forms.toggle,
				continues: true,
				container: true,
				snippet: emptyBody ? detailsOwn : details,
				...disclosure
			},
			'toggle-heading': {
				...forms['toggle-heading'],
				container: true,
				snippet: emptyBody ? detailsOwn : details,
				...disclosure,
				presets: HEADING_LEVELS.map((level, i) => {
					const h = `${'#'.repeat(i + 1)} `;
					return {
						label: toggleHeadings[i]!,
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
				snippet: calloutIcon || emptyBody ? calloutOwn : callout,
				presets: [{ label: kinds.callout, icon: '✦', keywords: ['note', 'tip'], data: { icon } }],
				menu: (block) => {
					const picker = calloutPickers.get(edytor);
					return picker
						? [
								{
									id: 'callout.icon',
									label: labels.calloutIcon.change,
									icon: 'block.callout',
									run: () => picker.open(block)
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
		for (const [type, label, sym, keywords, markdown, data] of PRESET_DEF)
			blocks[type]!.presets = [{ label: label(kinds), icon: sym, keywords, markdown, data }];
		for (const [type, def] of Object.entries(blocks))
			def.presets = def.presets?.map((row, i, rows) => {
				const own = keywordsOf(edytor, presetId(type, i, rows.length), row.keywords);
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
						edytor.dispatcher.run('insertFromPaste', () => operations.setLinkAtRange({ href }))
					);
				const current =
					text && marksForInsertion(text, yStart, { pending: edytor.selection.pending });
				if (!current || current.link || current.code) return;
				prevent(() => {
					const end = yStart + href.length;
					edytor.dispatcher.run('insertFromPaste', () => {
						edytor.insertText(text.parent.id, text.segStart + yStart, href);
						edytor.dispatcher.caretIn(text, end);
					});
					if (text.stringContent.slice(yStart, end) === href)
						operations.linkText(text, yStart, end, href);
				});
			},
			onBeforeOperation: (change) => {
				if (change.operation === 'setBlockType') {
					const [, type] = change.payload;
					retyping =
						DISCLOSURES.has(type) &&
						!DISCLOSURES.has(change.block.type) &&
						!change.block.hasChildren
							? change.block.id
							: null;
				}
				if (autolinking || change.operation !== 'insertText') return;
				const { payload, text, prevent } = change;
				if (payload[2] !== ' ' || !linkable()) return;
				const { startText, yStart } = edytor.selection.textRange();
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
					operations.linkText(text, found.start, end, found.href);
				});
			},
			onAfterOperation: (change) => {
				if (retyping !== change.block.id) return;
				retyping = null;
				if (DISCLOSURES.has(change.block.type)) opening.add(change.block.id);
			},
			onBlockAttached: ({ node, block }) => {
				if (opening.delete(block.id) && node instanceof HTMLDetailsElement) node.open = true;
			},
			onEdytorAttached: ({ node }) =>
				listen(node, 'click', (event: MouseEvent) => {
					if (!event.metaKey && !(event.ctrlKey && !edytor.keymap.isMac)) return;
					const anchor =
						event.target instanceof Element
							? event.target.closest('a[href][data-edytor-mark]')
							: null;
					const href = anchor && node.contains(anchor) && anchor.getAttribute('href');
					if (!href) return;
					event.preventDefault();
					openLink(href, node.ownerDocument.defaultView);
				}),
			onBeforeInput: ({ e, prevent }) => {
				const { inputType, data } = e;
				const mark = nativeFormatMarks[inputType];
				if (mark) prevent(() => operations.setMarkAtRange(mark));
				else if (inputType === 'formatRemove') prevent(() => operations.removeAllMarksAtRange());
				else if (inputType === 'formatFontColor' || inputType === 'formatBackColor') {
					if (data)
						prevent(() =>
							operations.setMarkValueAtRange(
								inputType === 'formatFontColor' ? 'color' : 'highlight',
								data
							)
						);
				} else if (inputType === 'insertLink') {
					const href =
						data ??
						firstUriListEntry(e.dataTransfer?.getData('text/uri-list')) ??
						e.dataTransfer?.getData('text/plain');
					if (href) prevent(() => operations.setLinkAtRange({ href }));
				} else if (inputType === 'insertOrderedList' || inputType === 'insertUnorderedList')
					prevent(
						() =>
							void edytor.runCommand(
								`block.${inputType === 'insertOrderedList' ? 'numbered' : 'bulleted'}-list-item`
							)
					);
				else if (inputType === 'insertHorizontalRule')
					prevent(() => void operations.insertDividerAtSelection());
			},
			marks,
			blocks
		};
	};
</script>

<!-- prettier-ignore -->
{#snippet nested(children: Snippet)}<div data-edytor-children>{@render children()}</div>{/snippet}

<!-- prettier-ignore -->
{#snippet paragraph({ content, children }: BlockSnippetPayload)}<!--
--><p>{@render content()}</p><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet details({ block, content, children }: BlockSnippetPayload)}<!--
--><summary>{@render content()}</summary><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}<EmptyBody {block} kind="toggle" />{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet textThenChildren({ content, children }: BlockSnippetPayload)}<!--
-->{@render content()}<!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet callout({ block, content, children }: BlockSnippetPayload<{ icon?: string }>)}<!--
--><CalloutIcon {block} /><!--
--><div data-edytor-callout-title>{@render content()}</div><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}<EmptyBody {block} kind="callout" />{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet todoItem({ block, content, children }: BlockSnippetPayload<{ checked?: boolean }>)}<!--
--><TodoCheckbox {block} /><!--
--><div>{@render content()}</div><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet ownControl(block: BlockSnippetPayload['block'], control: 'checkbox' | 'calloutIcon' | 'toggle' | 'callout')}<!--
-->{@const view = getContext<Edytor>('edytor')}{@const own = richTextControls.get(view)}<!--
-->{#if control === 'checkbox'}<!--
-->{#if own?.checkbox}{@render own.checkbox(todoCheckbox(view, () => block))}{:else}<TodoCheckbox {block} />{/if}<!--
-->{:else if control === 'calloutIcon'}<!--
-->{#if !own?.calloutIcon}<CalloutIcon {block} />{:else}{@const ci = makeCalloutIcon(view, () => block)}{#if ci.editable || ci.icon}{@render own.calloutIcon(ci)}{/if}{/if}<!--
-->{:else if !own?.emptyBody}<EmptyBody {block} kind={control} /><!--
-->{:else}{@const hint = makeEmptyBody(view, block, control)}{#if hint}{@render own.emptyBody(hint)}{/if}<!--
-->{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet todoItemOwn({ block, content, children }: BlockSnippetPayload<{ checked?: boolean }>)}<!--
-->{@render ownControl(block, 'checkbox')}<!--
--><div>{@render content()}</div><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet detailsOwn({ block, content, children }: BlockSnippetPayload)}<!--
--><summary>{@render content()}</summary><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}{@render ownControl(block, 'toggle')}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet calloutOwn({ block, content, children }: BlockSnippetPayload<{ icon?: string }>)}<!--
-->{@render ownControl(block, 'calloutIcon')}<!--
--><div data-edytor-callout-title>{@render content()}</div><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}{@render ownControl(block, 'callout')}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet listItem({ content, children }: BlockSnippetPayload)}<!--
--><div>{@render content()}</div><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet list({ children }: BlockSnippetPayload)}<!--
-->{#if children}<div>{@render children()}</div>{/if}<!--
-->{/snippet}
