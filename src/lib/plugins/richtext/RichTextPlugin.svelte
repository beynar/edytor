<script module lang="ts">
	import './richtext.css';
	import type {
		Plugin,
		BlockDefinition,
		BlockSnippetPayload,
		PlaceholderView
	} from '$lib/plugins.js';
	import { branded } from '../brand.js';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import { presetId } from '$lib/kinds.js';
	import type { Text } from '$lib/text/text.svelte.js';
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
	import { mediaKinds, richTextKinds } from '$lib/crdt/semantics.js';
	import { richTextEnglish, keywordsOf, labelsOf, type RichTextLabels } from '$lib/labels.js';
	import TodoCheckbox from './TodoCheckbox.svelte';
	import EmptyBody from './EmptyBody.svelte';
	import CalloutIcon from './CalloutIcon.svelte';
	import RichTextControl from './RichTextControl.svelte';
	import { DEFAULT_CALLOUT_ICON, calloutIcons, calloutPickers, iconOf } from './callouts.js';
	import { listen } from '$lib/utils/listen.js';
	import {
		HEADING_LEVELS,
		calloutRead,
		calloutWrite,
		dividerRead,
		dividerWrite,
		headingLevel,
		headingRead,
		headingWrite,
		itemRead,
		itemWrite,
		numberedRead,
		orderedRead,
		orderedWrite,
		quoteRead,
		quoteWrite,
		richTextMarkForms,
		todoWrite,
		toggleHeadingRead,
		toggleHeadingWrite,
		toggleRead,
		unorderedRead,
		unorderedWrite
	} from '$lib/export/forms.js';
	import { onLastLine } from '$lib/session/navigation.js';
	import { bodyShows } from '$lib/selection/visibility.js';
	import { openBody } from './body.js';
	import type { Snippet } from 'svelte';
	import {
		richTextControls,
		toggleTodo,
		type CalloutIconPayload,
		type EmptyBodyPayload,
		type TodoCheckboxPayload
	} from './controls.svelte.js';

	export type { CalloutIconPayload, EmptyBodyPayload, TodoCheckboxPayload };

	export { richTextOperations };

	const nativeFormatMarks = {
		formatBold: 'bold',
		formatItalic: 'italic',
		formatUnderline: 'underline',
		formatStrikeThrough: 'strike',
		formatSuperscript: 'superscript',
		formatSubscript: 'subscript'
	} as const;

	/** A native disclosure: the browser owns `open` (declared view state). */
	const disclosure = { viewState: ['open'] };
	/** The kinds drawn as a disclosure: a toggle this view creates opens (`body.open`). */
	const DISCLOSURES = new Set(['toggle', 'toggle-heading']);

	/**
	 * The kinds whose empty text names them, by placeholder (a callout's
	 * title, as a toggle's, names itself).
	 */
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
		// Code shows nothing in an empty line (Notion).
		if (type === 'codeLine' || !focused) return null;
		return type === 'image' || Object.hasOwn(mediaKinds, type)
			? placeholders.caption
			: placeholders.empty;
	};

	export type RichTextPluginOptions = {
		/** Callouts' icons (their picker is `createCalloutIconsPlugin`'s). */
		callout?: {
			/**
			 * A new callout's icon, and the one a callout whose `data.icon` is
			 * unset shows (`💡` by default).
			 */
			icon?: string;
		};
		/**
		 * A to-do's checkbox (default: a native `input type="checkbox"`). Spread
		 * `checkbox.attributes` on the control, an `input` (with
		 * `checked={checkbox.checked}`) or a `button`: its click checks the to-do
		 * through the document.
		 */
		checkbox?: Snippet<[TodoCheckboxPayload]>;
		/**
		 * A callout's icon (default: a `button` showing it, or the icon alone
		 * where it cannot be picked). Spread `icon.attributes` on its element:
		 * a click opens the view's picker (`createCalloutIconsPlugin`), which
		 * opens under it.
		 */
		calloutIcon?: Snippet<[CalloutIconPayload]>;
		/**
		 * The hint an open toggle's or a callout's empty body shows (default: a
		 * `div` with the view's `richText.emptyBody` words). Spread
		 * `hint.attributes` on it: a click starts the body, a dragged block
		 * drops inside.
		 */
		emptyBody?: Snippet<[EmptyBodyPayload]>;
	};

	/** Notion's "turn into" chords: Mod+Alt+0 text … 8 code (`block.<type>` command ids, by digit). */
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

	/**
	 * The rich text kinds and marks, their words and slash keywords the
	 * view's (`labels`, English by default).
	 */
	export const createRichTextPlugin = (options: RichTextPluginOptions = {}): Plugin => {
		const plugin: Plugin = (edytor) => {
			const labels = labelsOf(edytor, 'richText', richTextEnglish);
			// The view's default callout icon and its controls' markup: the first rich text plugin listed sets them.
			if (edytor && !calloutIcons.has(edytor)) {
				calloutIcons.set(edytor, options.callout?.icon ?? DEFAULT_CALLOUT_ICON);
				const { checkbox, calloutIcon, emptyBody } = options;
				richTextControls.set(edytor, { checkbox, calloutIcon, emptyBody });
			}
			return richText(edytor, labels, options);
		};
		return branded('richText', plugin);
	};

	const MARK_KEYS: readonly [string, RichTextMark, SerializableContent?][] = [
		['mod+b', 'bold'],
		['mod+i', 'italic'],
		['mod+u', 'underline'],
		['mod+e', 'code'],
		['mod+shift+s', 'strike'],
		['mod+shift+x', 'strike'],
		['mod+shift+h', 'color', 'red']
	];
	const TOOLBAR_MARKS: readonly [
		'bold' | 'italic' | 'underline' | 'strike' | 'code',
		string
	][] = [
		['bold', 'B'],
		['italic', 'I'],
		['underline', 'U'],
		['strike', 'S'],
		['code', '</>']
	];
	const SUBSCRIPTS = ['₁', '₂', '₃'] as const;

	/** The rich text records of `edytor`, in `labels`, its presets' keywords the view's. */
	const richText = (
		edytor: Edytor,
		labels: RichTextLabels,
		{ callout: calloutOptions, checkbox, calloutIcon, emptyBody }: RichTextPluginOptions
	): ReturnType<Plugin> => {
		const { kinds, marks: words } = labels;
		const icon = calloutOptions?.icon ?? DEFAULT_CALLOUT_ICON;
		let retyping: string | null = null;
		const opening = new Set<string>();
		const named = (blocks: Record<string, BlockDefinition>) => {
			for (const [type, kind] of Object.entries(blocks))
				kind.presets = kind.presets?.map((row, index, rows) => {
					const own = keywordsOf(edytor, presetId(type, index, rows.length), row.keywords);
					return own ? { ...row, keywords: own } : row;
				});
			return blocks;
		};
		const operations = richTextOperations(edytor);
		let autolinking = false;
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
		for (const [name, icon] of TOOLBAR_MARKS)
			marks[name] = { ...richTextMarkForms[name], toolbar: { label: words[name], icon } };
		const headings = [kinds.heading1, kinds.heading2, kinds.heading3];
		const toggleHeadings = [kinds.toggleHeading1, kinds.toggleHeading2, kinds.toggleHeading3];
		return {
			hotkeys,
			// Pasting a link (Notion), where the toolbar offers one (`link.autolink.pasted`).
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
			// A URL typed before a space becomes a link (`link.autolink.typed`); disclosures open (`body.open`).
			onBeforeOperation: (change) => {
				if (change.operation === 'setBlockType') {
					const [, type] = change.payload;
					retyping =
						DISCLOSURES.has(type) && !DISCLOSURES.has(change.block.type) && !change.block.hasChildren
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
						.some(({ marks }) => marks && ('link' in marks || 'code' in marks))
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
			// Mod+click on a link opens it in a new tab (`link.mod-click`).
			onEdytorAttached: ({ node }) =>
				listen(node, 'click', (event: MouseEvent) => {
					if (!event.metaKey && !(event.ctrlKey && !edytor.keymap.isMac)) return;
					const anchor =
						event.target instanceof Element ? event.target.closest('a[href][data-edytor-mark]') : null;
					const href = anchor && node.contains(anchor) && anchor.getAttribute('href');
					if (!href) return;
					event.preventDefault();
					openLink(href, node.ownerDocument.defaultView);
				}),
			onBeforeInput: ({ e, prevent }) => {
				const { inputType, data } = e;
				if (inputType in nativeFormatMarks)
					prevent(() =>
						operations.setMarkAtRange(nativeFormatMarks[inputType as keyof typeof nativeFormatMarks])
					);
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
			blocks: named({
				paragraph: {
					snippet: paragraph,
					presets: [{ label: kinds.paragraph, icon: 'T', keywords: ['paragraph', 'plain'] }]
				},
				heading: {
					...headingRead,
					...headingWrite,
					snippet: textThenChildren,
					presets: HEADING_LEVELS.map((level, i) => ({
						label: headings[i]!,
						icon: `H${SUBSCRIPTS[i]}`,
						keywords: [level, ...[['title'], ['subtitle'], []][i]!],
						data: { level },
						markdown: [`${'#'.repeat(i + 1)} `]
					}))
				},
				'bulleted-list-item': {
					...itemRead,
					...itemWrite,
					continues: true,
					snippet: listItem,
					presets: [
						{
							label: kinds.bulletedList,
							icon: '•',
							keywords: ['bullet', 'ul'],
							markdown: ['- ', '* ', '+ ']
						}
					]
				},
				'numbered-list-item': {
					...numberedRead,
					...itemWrite,
					continues: true,
					snippet: listItem,
					presets: [
						{
							label: kinds.numberedList,
							icon: '1.',
							keywords: ['number', 'ol'],
							markdown: ['1. ', 'a. ', 'i. ']
						}
					]
				},
				'todo-item': {
					...todoWrite,
					continues: true,
					snippet: checkbox ? todoItemOwn : todoItem,
					presets: [
						{
							label: kinds.todoList,
							icon: '☐',
							keywords: ['task', 'check'],
							data: { checked: false },
							markdown: ['[ ] ', '[] ']
						}
					]
				},
				toggle: {
					...toggleRead,
					continues: true,
					container: true,
					snippet: emptyBody ? detailsOwn : details,
					...disclosure,
					presets: [
						{
							label: kinds.toggleList,
							icon: '▸',
							keywords: ['details', 'expand'],
							markdown: ['> ']
						}
					]
				},
				'toggle-heading': {
					...toggleHeadingRead,
					...toggleHeadingWrite,
					container: true,
					snippet: emptyBody ? detailsOwn : details,
					...disclosure,
					presets: HEADING_LEVELS.map((level, i) => {
						const hashes = `${'#'.repeat(i + 1)} `;
						return {
							label: toggleHeadings[i]!,
							icon: `▸H${SUBSCRIPTS[i]}`,
							keywords: ['toggle', 'heading', 'collapse'],
							data: { level },
							markdownFrom: { heading: ['> '], toggle: [hashes], 'toggle-heading': [hashes] }
						};
					})
				},
				callout: {
					...calloutRead,
					container: true,
					body: true,
					snippet: calloutIcon || emptyBody ? calloutOwn : callout,
					presets: [
						{ label: kinds.callout, icon: '✦', keywords: ['note', 'tip'], data: { icon } }
					],
					...calloutWrite((data) => iconOf(data, edytor)),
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
				quote: {
					...quoteRead,
					...quoteWrite,
					container: true,
					snippet: textThenChildren,
					presets: [{ label: kinds.quote, icon: '❝', markdown: ['" '] }]
				},
				divider: {
					...richTextKinds.divider,
					...dividerRead,
					...dividerWrite,
					presets: [
						{
							label: kinds.divider,
							icon: '—',
							keywords: ['hr', 'separator'],
							markdown: ['---']
						}
					],
					empty: { content: [], children: [] }
				},
				'ordered-list': {
					...richTextKinds['ordered-list'],
					...orderedRead,
					...orderedWrite,
					snippet: list
				},
				'unordered-list': {
					...richTextKinds['unordered-list'],
					...unorderedRead,
					...unorderedWrite,
					snippet: list
				},
				'list-item': { ...itemRead, ...itemWrite, snippet: listItem }
			})
		};
	};
</script>

<!--
	Every kind that has children renders them in one container marked
	`data-edytor-children`: the core indents it by one nesting step
	(`--edytor-nest-indent`), so nesting looks the same under any kind. Each
	snippet writes the container itself, with no whitespace between its tags
	(the comments hold the lines; prettier would add whitespace back): a
	nested snippet or a text node between tags is one more node per block for
	the browser to walk (`render.markers`).
-->
<!-- prettier-ignore -->
{#snippet nested(children: Snippet)}<div data-edytor-children>{@render children()}</div>{/snippet}

<!-- prettier-ignore -->
{#snippet paragraph({ content, children }: BlockSnippetPayload)}<!--
--><p>{@render content()}</p><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!--
	A toggle: its text the `summary`, its children the body; an empty body
	shows its hint, which the browser hides with the body while closed.
-->
<!-- prettier-ignore -->
{#snippet details({ block, content, children }: BlockSnippetPayload)}<!--
--><summary>{@render content()}</summary><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}<EmptyBody {block} kind="toggle" />{/if}<!--
-->{/snippet}

<!--
	A heading's or quote's text (the core wraps it in the kind's `contentElement`,
	its `h1`–`h3` or `blockquote`); its children below, outside that tag, so
	heading styles and the heading's accessible name stop at its own text.
-->
<!-- prettier-ignore -->
{#snippet textThenChildren({ content, children }: BlockSnippetPayload)}<!--
-->{@render content()}<!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!--
	A callout: its icon, its title (its own text), then its content (its
	children), or the hint of an empty one.
-->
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

<!--
	The same kinds, their controls drawn by the app's snippets (`checkbox`,
	`calloutIcon`, `emptyBody`) where it passes them.
-->
<!-- prettier-ignore -->
{#snippet todoItemOwn({ block, content, children }: BlockSnippetPayload<{ checked?: boolean }>)}<!--
--><RichTextControl {block} control="checkbox" /><!--
--><div>{@render content()}</div><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet detailsOwn({ block, content, children }: BlockSnippetPayload)}<!--
--><summary>{@render content()}</summary><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}<RichTextControl {block} control="toggle" />{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet calloutOwn({ block, content, children }: BlockSnippetPayload<{ icon?: string }>)}<!--
--><RichTextControl {block} control="calloutIcon" /><!--
--><div data-edytor-callout-title>{@render content()}</div><!--
-->{#if children}{@render nested(children)}<!--
-->{:else}<RichTextControl {block} control="callout" />{/if}<!--
-->{/snippet}

<!-- prettier-ignore -->
{#snippet listItem({ content, children }: BlockSnippetPayload)}<!--
--><div>{@render content()}</div><!--
-->{#if children}{@render nested(children)}{/if}<!--
-->{/snippet}

<!--
	A list container (HTML import's `ol`/`ul`) groups its items: they are its
	rows, not blocks nested under its text, so its wrapper is not indented.
-->
<!-- prettier-ignore -->
{#snippet list({ children }: BlockSnippetPayload)}<!--
-->{#if children}<div>{@render children()}</div>{/if}<!--
-->{/snippet}
