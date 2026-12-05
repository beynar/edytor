/**
 * The ready-made v9 chrome (`edytor-chrome` registry item): headless v9 plugin
 * presets, `<EdytorChrome />`, every individual Notion-style menu/bar/panel
 * component, localized chrome `words`, and `<HistoryPanel />`.
 *
 * The files are yours: edit them freely.
 */
export {
	edytorPlugins,
	defaultSlashItems,
	richTextPlugin,
	markdownShortcutsPlugin,
	codePlugin,
	tablePlugin,
	columnsPlugin,
	mediaPlugin,
	imagePlugin,
	videoPlugin,
	audioPlugin,
	filePlugin,
	embedPlugin,
	bookmarkPlugin,
	pagePlugin,
	equationPlugin,
	mentionPlugin,
	pageLinkPlugin,
	findPlugin,
	tocPlugin,
	dndPlugin,
	commentsPlugin,
	suggestionsPlugin,
	type EdytorPluginsOptions
} from './plugins.js';

export { default as EdytorChrome } from './EdytorChrome.svelte';
export { default as BlockHandle } from './BlockHandle.svelte';
export { default as BlockMenu } from './BlockMenu.svelte';
export { default as CalloutIcons } from './CalloutIcons.svelte';
export { default as CodeHeader } from './CodeHeader.svelte';
export { default as CommentCard } from './CommentCard.svelte';
export { default as CommentsHeader } from './CommentsHeader.svelte';
export { default as EquationPanel } from './EquationPanel.svelte';
export { default as FindBar } from './FindBar.svelte';
export { default as HistoryPanel } from './HistoryPanel.svelte';
export { default as ImageToolbar } from './ImageToolbar.svelte';
export {
	default as LanguageMenu,
	DEFAULT_CODE_LANGUAGES,
	type CodeLanguageOption
} from './LanguageMenu.svelte';
export { default as LinkCard } from './LinkCard.svelte';
export { default as MarqueeBox } from './MarqueeBox.svelte';
export { default as MediaEmpty } from './MediaEmpty.svelte';
export { default as MentionMenu } from './MentionMenu.svelte';
export { default as PageLinkMenu } from './PageLinkMenu.svelte';
export { default as SlashMenu } from './SlashMenu.svelte';
export { default as SuggestionBar } from './SuggestionBar.svelte';
export { default as TableChrome, TABLE_ICONS } from './TableChrome.svelte';
export { default as Toolbar } from './Toolbar.svelte';
export { default as TriggerMenu } from './TriggerMenu.svelte';
export { default as UrlPasteMenu, type UrlPasteOption } from './UrlPasteMenu.svelte';

export {
	words,
	setWords,
	englishWords,
	type ChromeWords,
	type PartialChromeWords
} from './words.svelte.js';
export { float, virtualAnchor, caretAnchor, type FloatOptions, type RectLike } from './float.js';
export { PALETTE } from './palette.js';
export { iconOf, linkIcon, alignIcons, altIcon } from './icons.js';
export { keepFocus } from './keepFocus.js';
