/**
 * The v9 headless plugin list of a starter editor: every bundled v9 plugin,
 * each toggled on/off or configured by its key in `plugins`.
 */
import {
	announcerPlugin,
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
	mentionPlugin,
	pageLinkPlugin,
	pagePlugin,
	richTextPlugin,
	suggestionsPlugin,
	tablePlugin,
	tocPlugin,
	videoPlugin,
	type PageLinkItem,
	type Plugin
} from 'edytor';
import type { StarterPerson, StarterPluginOptions, StarterPlugins, Uploader } from './types.js';

type Key = keyof StarterPluginOptions;

const matching = (query: string, text: string) =>
	text.toLowerCase().includes(query.trim().toLowerCase());

/** The options of `key`: `undefined` when it is off, else the app's object (or `{}`). */
const optionsOf = <K extends Key>(
	plugins: StarterPlugins,
	key: K
): Partial<StarterPluginOptions[K]> | undefined => {
	const given: unknown = plugins[key];
	if (given === false) return undefined;
	if (given === true || given === undefined) return {};
	return given as Partial<StarterPluginOptions[K]>;
};

export type StarterPluginInput = {
	plugins?: StarterPlugins;
	extraPlugins?: readonly Plugin[];
	upload?: Uploader;
	people?: readonly StarterPerson[];
	pages?: readonly PageLinkItem[];
	comments?: boolean;
};

/** The v9 headless plugins of a starter editor, the app's `extraPlugins` first. */
export const starterPlugins = ({
	plugins = {},
	extraPlugins = [],
	upload,
	people = [],
	pages,
	comments
}: StarterPluginInput): Plugin[] => {
	const list: Plugin[] = [...extraPlugins];
	const on = <K extends Key>(
		key: K,
		make: (options: Partial<StarterPluginOptions[K]>) => Plugin
	) => {
		const options = optionsOf(plugins, key);
		if (options) list.push(make(options));
	};
	const withUpload = <T extends { upload?: Uploader }>(options: T): T =>
		upload && !options.upload ? { ...options, upload } : options;

	on('richText', () => richTextPlugin());
	on('markdownShortcuts', () => markdownShortcutsPlugin());
	on('code', () => codePlugin());
	on('table', () => tablePlugin());
	on('columns', () => columnsPlugin());
	on('image', (options) => imagePlugin(withUpload(options)));
	on('video', (options) => videoPlugin(withUpload(options)));
	on('audio', (options) => audioPlugin(withUpload(options)));
	on('file', (options) => filePlugin(withUpload(options)));
	on('embed', () => embedPlugin());
	on('bookmark', () => bookmarkPlugin());
	on('page', (options) => pagePlugin(options));
	on('equation', (options) => equationPlugin(options));
	on('toc', () => tocPlugin());
	on('find', () => findPlugin());
	on('dnd', () => dndPlugin());
	on('suggestions', () => suggestionsPlugin());
	on('announcer', (options) => announcerPlugin(options));

	if (comments || plugins.comments === true) {
		on('comments', () => commentsPlugin());
	}

	const mentionOpts = optionsOf(plugins, 'mention');
	if (mentionOpts && (mentionOpts.search || people.length > 0)) {
		list.push(
			mentionPlugin({
				search: mentionOpts.search ?? ((query) => people.filter((p) => matching(query, p.label))),
				trigger: mentionOpts.trigger
			})
		);
	}

	const pageLinkOpts = optionsOf(plugins, 'pageLink');
	if (pageLinkOpts && (pageLinkOpts.search || pages)) {
		const all = pages ?? [];
		list.push(
			pageLinkPlugin({
				search: pageLinkOpts.search ?? ((query) => all.filter((p) => matching(query, p.title))),
				trigger: pageLinkOpts.trigger,
				onOpen: pageLinkOpts.onOpen
			})
		);
	}

	return list;
};
