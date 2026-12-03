import type { Snippet } from 'svelte';
import { mediaForms } from '$lib/export/forms.js';
import type { Plugin } from '$lib/plugins.js';
import type { Block } from '$lib/block/block.svelte.js';
import { previewData, source, sourcePlugin } from './SourceBlock.svelte';
import { emptyHosts } from './EmptySlot.svelte';
import type { MediaEmptyController } from './empty.svelte.js';
import { urlPaste, type UrlPasteController } from './urlPaste.svelte.js';
import type { Uploader } from '../uploads.svelte.js';
import {
	EMBED_ALLOW,
	EMBED_PROVIDERS,
	EMBED_SANDBOX,
	MEDIA_ICONS,
	embedSourceOf,
	mediaPlugin,
	safeWebUrl,
	type BookmarkCardPayload,
	type EmbedFallbackPayload,
	type EmbedProvider,
	type FileRowPayload
} from './media.js';

export {
	EMBED_ALLOW,
	EMBED_PROVIDERS,
	EMBED_SANDBOX,
	embedSourceOf,
	type BookmarkCardPayload,
	type EmbedFallbackPayload,
	type EmbedProvider,
	type FileRowPayload
};

export type VideoPluginOptions = { upload?: Uploader };
export type AudioPluginOptions = { upload?: Uploader };
export type FilePluginOptions = { row?: Snippet<[FileRowPayload]>; upload?: Uploader };
export type MediaEmptyOptions = { empty: Snippet<[MediaEmptyController]> };

export type BookmarkPreview = {
	title?: string;
	description?: string;
	image?: string;
	icon?: string;
};

export type BookmarkPluginOptions = {
	unfurl?: (url: string) => Promise<BookmarkPreview | null | undefined>;
	menu?: Snippet<[UrlPasteController]>;
	card?: Snippet<[BookmarkCardPayload]>;
};

export type EmbedPluginOptions = {
	providers?: readonly EmbedProvider[];
	menu?: Snippet<[UrlPasteController]>;
	fallback?: Snippet<[EmbedFallbackPayload]>;
};

export const createVideoPlugin = ({ upload }: VideoPluginOptions = {}): Plugin =>
	sourcePlugin('video', ['movie', 'mp4', 'clip'], {}, upload);

export const createAudioPlugin = ({ upload }: AudioPluginOptions = {}): Plugin =>
	sourcePlugin('audio', ['sound', 'music', 'mp3'], {}, upload);

export const createFilePlugin = ({ row, upload }: FilePluginOptions = {}): Plugin =>
	sourcePlugin('file', ['attachment', 'upload', 'pdf', 'document'], { row }, upload);

export const createMediaEmptyPlugin =
	({ empty }: MediaEmptyOptions): Plugin =>
	(edytor) => {
		if (edytor && !emptyHosts.has(edytor)) emptyHosts.set(edytor, empty);
		return {};
	};

const UNFURL_ORIGIN = Symbol('edytor.bookmark.unfurl');

export const createBookmarkPlugin = (options: BookmarkPluginOptions = {}): Plugin =>
	mediaPlugin('bookmark', ['link', 'url', 'preview', 'unfurl'], (edytor) => {
		const fill = async (block: Block, url: string) => {
			const { unfurl } = options;
			if (!unfurl || block.edytor.readonly) return;
			let preview: BookmarkPreview | null | undefined;
			try {
				preview = await unfurl(url);
			} catch {
				return;
			}
			const data = previewData(preview);
			const { edytor: view, id } = block;
			const live = view.idToBlock.get(id);
			if (!Object.keys(data).length || !live?.isInTree || !view.dispatcher.permits()) return;
			if (live.type !== 'bookmark' || view.facade.blockDataOf(id)?.url !== url) return;
			const patches = Object.entries(data).map(([key, value]) => ({ path: [key], value }));
			view.doc.transact(
				() => view.facade.apply(view.facade.prepare.patchData(id, patches)),
				UNFURL_ORIGIN
			);
		};
		return {
			card: options.card,
			store: (block, value) => {
				const url = safeWebUrl(value);
				if (!url) return 'invalid';
				block.edytor.patchData(block.id, [{ path: ['url'], value: url }]);
				void fill(block, url);
				return null;
			},
			hooks: urlPaste(
				edytor,
				{
					type: 'bookmark',
					icon: MEDIA_ICONS.bookmark,
					data: (url) => ({ url }),
					created: (block, url) => void fill(block, url)
				},
				options.menu
			),
			record: { snippet: source, ...mediaForms().bookmark }
		};
	});

export const createEmbedPlugin = (options: EmbedPluginOptions = {}): Plugin => {
	const allowed = options.providers ?? EMBED_PROVIDERS;
	return mediaPlugin(
		'embed',
		['iframe', 'youtube', 'vimeo', 'loom', 'figma', 'codepen', 'spotify'],
		(edytor) => ({
			providers: allowed,
			fallback: options.fallback,
			store: (block, value) => {
				const url = safeWebUrl(value);
				if (!url || !embedSourceOf(url, allowed)) return 'invalid';
				block.edytor.patchData(block.id, [{ path: ['url'], value: url }]);
				return null;
			},
			hooks: urlPaste(
				edytor,
				{
					type: 'embed',
					icon: MEDIA_ICONS.embed,
					data: (url) => (embedSourceOf(url, allowed) ? { url } : null)
				},
				options.menu
			),
			record: { snippet: source, ...mediaForms(allowed).embed }
		})
	);
};
