/**
 * What every plugin demo shares: the v9 base plugins (`richTextPlugin`, `dndPlugin`)
 * and local stand-ins for an app's services. Nothing here reaches a server.
 */
import { dndPlugin, richTextPlugin, type MediaPluginOptions, type Plugin } from 'edytor';

export type Uploader = NonNullable<MediaPluginOptions['upload']>;

/**
 * The editor around a demo: rich text and drag-and-drop.
 * List the page's own plugins before these, or pass `{ richText: false }` when
 * the demo provides its own `richTextPlugin()`.
 */
export const basePlugins = (options: { richText?: boolean; dnd?: boolean } = {}): Plugin[] => {
	const list: Plugin[] = [];
	if (options.dnd !== false) list.push(dndPlugin());
	if (options.richText !== false) list.push(richTextPlugin());
	return list;
};

/** An uploader that keeps the file in this tab: its object URL, gone on reload. */
export const objectUrlUpload: Uploader = async (file) => URL.createObjectURL(file);

/** A search over a fixed list: what an app's directory or page search would answer. */
export const searchBy =
	<T>(items: readonly T[], text: (item: T) => string) =>
	(query: string): T[] =>
		items.filter((item) => text(item).toLowerCase().includes(query.trim().toLowerCase()));
