/**
 * Edytor v9 headless plugin presets and default slash menu items for the
 * `edytor-chrome` registry item.
 */
import {
	audioPlugin,
	bookmarkPlugin,
	caret,
	codePlugin,
	columnsPlugin,
	commentsPlugin,
	dndPlugin,
	embedPlugin,
	equationPlugin,
	filePlugin,
	findPlugin,
	imagePlugin,
	insertBlocks,
	insertColumns,
	insertEquation,
	insertTable,
	markdownShortcutsPlugin,
	mediaPlugin,
	mentionPlugin,
	pageLinkPlugin,
	pagePlugin,
	richTextPlugin,
	setBlockData,
	setBlockType,
	setHeadingLevel,
	suggestionsPlugin,
	tablePlugin,
	tocPlugin,
	videoPlugin,
	type Editor,
	type EquationPluginOptions,
	type MediaPluginOptions,
	type MentionItem,
	type PageLinkItem,
	type Plugin,
	type SlashItem
} from 'edytor';

export {
	audioPlugin,
	bookmarkPlugin,
	codePlugin,
	columnsPlugin,
	commentsPlugin,
	dndPlugin,
	embedPlugin,
	equationPlugin,
	filePlugin,
	findPlugin,
	imagePlugin,
	markdownShortcutsPlugin,
	mediaPlugin,
	mentionPlugin,
	pageLinkPlugin,
	pagePlugin,
	richTextPlugin,
	suggestionsPlugin,
	tablePlugin,
	tocPlugin,
	videoPlugin
};

const setBlockTypeAndData = (
	editor: Editor,
	id: string,
	type: string,
	data?: Record<string, unknown>
) => {
	editor.transact((tx) => {
		if (!tx.doc.block(id)) return false;
		tx.patch(id, data ? { type, data } : { type });
		return true;
	});
};

const insertVoidAt = (
	editor: Editor,
	blockId: string,
	type: string,
	data?: Record<string, unknown>
) => {
	const pos = editor.doc.positionOf(blockId);
	if (!pos) return;
	const empty = editor.doc.lengthOf(blockId) === 0;
	if (empty) {
		editor.transact((tx) => {
			tx.patch(blockId, data ? { type, data } : { type });
			const [next] = tx.insert(pos.parent, pos.index + 1, [{ type: editor.defaultBlockType }]);
			if (next) tx.select(caret(next, 0));
		});
		return;
	}
	const [created] = insertBlocks(editor, pos.parent, pos.index + 1, [
		data ? { type, data } : { type }
	]);
	if (created) editor.setSelection(caret(created, 0));
};

/** Default Notion-style slash menu items for `createSlashMenuController` / `<EdytorChrome />`. */
export const defaultSlashItems = (): readonly SlashItem[] => [
	{
		id: 'paragraph',
		label: 'Text',
		group: 'Basic blocks',
		keywords: ['p', 'paragraph', 'text'],
		run: (ed, id) => {
			setBlockType(ed, id, 'paragraph');
		}
	},
	{
		id: 'heading1',
		label: 'Heading 1',
		group: 'Basic blocks',
		keywords: ['h1', 'title', 'heading'],
		run: (ed, id) => {
			setHeadingLevel(ed, id, 1);
		}
	},
	{
		id: 'heading2',
		label: 'Heading 2',
		group: 'Basic blocks',
		keywords: ['h2', 'subtitle', 'heading'],
		run: (ed, id) => {
			setHeadingLevel(ed, id, 2);
		}
	},
	{
		id: 'heading3',
		label: 'Heading 3',
		group: 'Basic blocks',
		keywords: ['h3', 'subheading', 'heading'],
		run: (ed, id) => {
			setHeadingLevel(ed, id, 3);
		}
	},
	{
		id: 'bullet',
		label: 'Bulleted list',
		group: 'Basic blocks',
		keywords: ['ul', 'list', 'bullet'],
		run: (ed, id) => {
			setBlockType(ed, id, 'bullet');
		}
	},
	{
		id: 'ordered',
		label: 'Numbered list',
		group: 'Basic blocks',
		keywords: ['ol', 'list', 'numbered', 'ordered'],
		run: (ed, id) => {
			setBlockType(ed, id, 'ordered');
		}
	},
	{
		id: 'todo',
		label: 'To-do list',
		group: 'Basic blocks',
		keywords: ['checkbox', 'task', 'todo', 'check'],
		run: (ed, id) => {
			setBlockTypeAndData(ed, id, 'todo', { checked: false });
		}
	},
	{
		id: 'toggle',
		label: 'Toggle list',
		group: 'Basic blocks',
		keywords: ['collapse', 'details', 'toggle'],
		run: (ed, id) => {
			setBlockTypeAndData(ed, id, 'toggle', { open: true });
		}
	},
	{
		id: 'quote',
		label: 'Quote',
		group: 'Basic blocks',
		keywords: ['blockquote', 'cite', 'quote'],
		run: (ed, id) => {
			setBlockType(ed, id, 'quote');
		}
	},
	{
		id: 'callout',
		label: 'Callout',
		group: 'Basic blocks',
		keywords: ['note', 'info', 'alert', 'callout'],
		run: (ed, id) => {
			setBlockTypeAndData(ed, id, 'callout', { icon: '💡' });
		}
	},
	{
		id: 'divider',
		label: 'Divider',
		group: 'Basic blocks',
		keywords: ['hr', 'line', 'rule', 'divider'],
		run: (ed, id) => insertVoidAt(ed, id, 'divider')
	},
	{
		id: 'page',
		label: 'Page',
		group: 'Basic blocks',
		keywords: ['subpage', 'page', 'link'],
		run: (ed, id) => insertVoidAt(ed, id, 'page', { title: 'Untitled' })
	},
	{
		id: 'code',
		label: 'Code',
		group: 'Advanced blocks',
		keywords: ['pre', 'snippet', 'code'],
		run: (ed, id) => {
			setBlockTypeAndData(ed, id, 'code', { language: '' });
		}
	},
	{
		id: 'table',
		label: 'Table',
		group: 'Advanced blocks',
		keywords: ['grid', 'spreadsheet', 'table'],
		run: (ed) => {
			insertTable(ed, 3, 3);
		}
	},
	{
		id: 'equation',
		label: 'Block equation',
		group: 'Advanced blocks',
		keywords: ['math', 'tex', 'katex', 'latex', 'equation'],
		run: (ed) => {
			insertEquation(ed, 'E = mc^2');
		}
	},
	{
		id: 'toc',
		label: 'Table of contents',
		group: 'Advanced blocks',
		keywords: ['outline', 'headings', 'toc'],
		run: (ed, id) => insertVoidAt(ed, id, 'toc')
	},
	{
		id: 'columns2',
		label: '2 columns',
		group: 'Layout',
		keywords: ['columns', 'layout', '2'],
		run: (ed) => {
			insertColumns(ed, 2);
		}
	},
	{
		id: 'columns3',
		label: '3 columns',
		group: 'Layout',
		keywords: ['columns', 'layout', '3'],
		run: (ed) => {
			insertColumns(ed, 3);
		}
	},
	{
		id: 'image',
		label: 'Image',
		group: 'Media',
		keywords: ['picture', 'photo', 'img', 'image'],
		run: (ed, id) => insertVoidAt(ed, id, 'image')
	},
	{
		id: 'video',
		label: 'Video',
		group: 'Media',
		keywords: ['movie', 'clip', 'video'],
		run: (ed, id) => insertVoidAt(ed, id, 'video')
	},
	{
		id: 'audio',
		label: 'Audio',
		group: 'Media',
		keywords: ['sound', 'music', 'audio'],
		run: (ed, id) => insertVoidAt(ed, id, 'audio')
	},
	{
		id: 'file',
		label: 'File',
		group: 'Media',
		keywords: ['attachment', 'upload', 'file'],
		run: (ed, id) => insertVoidAt(ed, id, 'file')
	},
	{
		id: 'embed',
		label: 'Embed',
		group: 'Media',
		keywords: ['youtube', 'vimeo', 'figma', 'iframe', 'embed'],
		run: (ed, id) => insertVoidAt(ed, id, 'embed')
	},
	{
		id: 'bookmark',
		label: 'Web bookmark',
		group: 'Media',
		keywords: ['link', 'card', 'url', 'bookmark'],
		run: (ed, id) => insertVoidAt(ed, id, 'bookmark')
	}
];

export type EdytorPluginsOptions = {
	upload?: MediaPluginOptions['upload'];
	equation?: EquationPluginOptions;
	mention?: {
		search: (query: string) => readonly MentionItem[] | Promise<readonly MentionItem[]>;
		trigger?: string;
	};
	pageLink?: {
		search: (query: string) => readonly PageLinkItem[] | Promise<readonly PageLinkItem[]>;
		trigger?: string;
		onOpen?: (item: { id: string; title: string; href?: string }) => void;
	};
	onOpenPage?: (blockId: string, data: Record<string, unknown>) => void;
	comments?: boolean;
	suggestions?: boolean;
};

/**
 * Full v9 headless plugin preset covering rich text, markdown shortcuts, code,
 * tables, columns, media, equations, TOC, find, DnD, comments, suggestions, and
 * optional mentions / page links.
 */
export const edytorPlugins = (options: EdytorPluginsOptions = {}): Plugin[] => {
	const list: Plugin[] = [
		richTextPlugin(),
		markdownShortcutsPlugin(),
		codePlugin(),
		tablePlugin(),
		columnsPlugin(),
		mediaPlugin({
			upload: options.upload,
			onOpen: options.onOpenPage
		}),
		equationPlugin(options.equation),
		tocPlugin(),
		findPlugin(),
		dndPlugin()
	];
	if (options.comments !== false) list.push(commentsPlugin());
	if (options.suggestions !== false) list.push(suggestionsPlugin());
	if (options.mention) list.push(mentionPlugin(options.mention));
	if (options.pageLink) list.push(pageLinkPlugin(options.pageLink));
	return list;
};
