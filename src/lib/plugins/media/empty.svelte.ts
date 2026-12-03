import type { Attachment } from 'svelte/attachments';
import type { Block } from '$lib/block/block.svelte.js';
import type { MediaKind } from './media.js';
import { fileUploads, type FileUpload } from '../uploads.svelte.js';
import { listen } from '$lib/utils/listen.js';
import { keysOf } from '../list.svelte.js';

export const MEDIA_ICONS: Record<MediaKind | 'image', string> = {
	image: '🖼',
	embed: '⧉',
	bookmark: '🔖',
	file: '📎',
	video: '🎬',
	audio: '🎵'
};

export type MediaEmptyFailure = 'invalid' | 'inline' | 'upload';

export type EmptyView = {
	store: (block: Block, value: string, file?: File) => MediaEmptyFailure | null;
};

export const createMediaEmptyController = (
	block: Block | undefined,
	kind: MediaKind | 'image',
	view: EmptyView | undefined
) => {
	let open = $state(false);
	let draft = $state('');
	let failed = $state<MediaEmptyFailure | null>(null);

	const pending = (): FileUpload | undefined =>
		block ? fileUploads(block.edytor)?.of(block.id) : undefined;
	const canUpload = () => Boolean(block && fileUploads(block.edytor) && block.definition.upload);
	const store = (value: string, file?: File): MediaEmptyFailure | null =>
		block && view ? view.store(block, value, file) : 'invalid';
	const embed = (value: string = draft) => {
		failed = store(value);
		if (!failed && block) fileUploads(block.edytor)?.clear(block.id);
	};

	return {
		block,
		kind,
		embed,
		get open() {
			return open;
		},
		set open(v) {
			open = v;
		},
		get draft() {
			return draft;
		},
		set draft(v) {
			draft = v;
		},
		get failed() {
			return failed;
		},
		set failed(v) {
			failed = v;
		},
		get icon() {
			return MEDIA_ICONS[kind];
		},
		get accept() {
			return kind === 'image' || kind === 'video' || kind === 'audio' ? `${kind}/*` : undefined;
		},
		get readonly() {
			return !block || block.edytor.readonly;
		},
		get canUpload() {
			return canUpload();
		},
		get pending() {
			return pending();
		},
		get preview() {
			const p = pending();
			return p?.status === 'uploading' ? p.preview : null;
		},
		get progress() {
			const p = pending();
			return p?.status === 'uploading' ? p.progress : null;
		},
		upload: async (picked: File) => {
			const uploads = canUpload() && fileUploads(block?.edytor);
			if (!uploads || !block || block.edytor.readonly) return;
			const { edytor, id, type } = block;
			const stored = await uploads.pick(id, picked, (src) => {
				const live = edytor.idToBlock.get(id);
				if (!live?.isInTree || live.type !== type || edytor.readonly) return;
				if (edytor.facade.blockDataOf(id)?.src !== undefined) return;
				failed = store(src, picked);
			});
			if (!stored) failed = 'upload';
		},
		field: ((node) =>
			listen(node, 'keydown', keysOf({ Enter: () => embed() }))) as Attachment<HTMLInputElement>
	};
};

export type MediaEmptyController = ReturnType<typeof createMediaEmptyController>;
