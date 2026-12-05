<script lang="ts">
	import {
		embedSourceOf,
		safeImageSrc,
		safeMediaSrc,
		safeWebUrl,
		setBlockData,
		type BlockId,
		type Editor,
		type MediaPluginOptions
	} from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Input } from '$registry/ui/input/index.js';
	import { words } from './words.svelte.js';

	export type MediaEmptyKind = 'image' | 'video' | 'audio' | 'file' | 'embed' | 'bookmark';

	const ICONS: Record<MediaEmptyKind, string> = {
		image: '🖼️',
		video: '🎬',
		audio: '🎵',
		file: '📎',
		embed: '🔗',
		bookmark: '🔖'
	};

	const ACCEPTS: Partial<Record<MediaEmptyKind, string>> = {
		image: 'image/*',
		video: 'video/*',
		audio: 'audio/*',
		file: '*/*'
	};

	/**
	 * Notion's empty media / embed / bookmark panel ("Add an image", URL field,
	 * optional file upload) wired to a v9 `Editor` and `blockId`.
	 */
	let {
		editor,
		blockId,
		kind,
		upload,
		readonly
	}: {
		editor: Editor;
		blockId: BlockId;
		kind: MediaEmptyKind;
		upload?: MediaPluginOptions['upload'];
		readonly?: boolean;
	} = $props();

	let open = $state(false);
	let draft = $state('');
	let uploading = $state(false);
	let preview = $state<string | null>(null);
	let failed = $state<'invalid' | 'upload' | null>(null);

	const isReadonly = $derived(readonly ?? editor.readonly);
	const isImage = $derived(kind === 'image');
	const icon = $derived(ICONS[kind]);
	const accept = $derived(ACCEPTS[kind]);
	const canUpload = $derived(Boolean(upload && accept));
	const media = $derived(words.media);

	const own = $derived(
		kind === 'image'
			? {
					add: words.image.add,
					field: words.image.link,
					placeholder: words.image.linkPlaceholder,
					submit: words.image.embed,
					invalid: words.image.invalid,
					idle: words.image.image
				}
			: (() => {
					const k = media[kind];
					const add = canUpload && 'addOrUpload' in k ? k.addOrUpload : k.add;
					return { ...k, add, field: k.placeholder, idle: add };
				})()
	);

	const uploadLabel = $derived(isImage ? words.image.upload : media.upload);
	const mark = (part: string, value = '') => ({
		[`data-edytor-${isImage ? 'image' : 'media'}-${part}`]: value
	});

	const submitUrl = () => {
		failed = null;
		const raw = draft.trim();
		if (!raw) {
			failed = 'invalid';
			return;
		}
		if (kind === 'image') {
			const src = safeImageSrc(raw);
			if (!src) {
				failed = 'invalid';
				return;
			}
			setBlockData(editor, blockId, { src });
			open = false;
			return;
		}
		if (kind === 'embed') {
			const resolved = embedSourceOf(raw);
			const url = safeWebUrl(raw);
			if (!resolved || !url) {
				failed = 'invalid';
				return;
			}
			setBlockData(editor, blockId, { url, provider: resolved.provider.name });
			open = false;
			return;
		}
		if (kind === 'bookmark') {
			const url = safeWebUrl(raw);
			if (!url) {
				failed = 'invalid';
				return;
			}
			setBlockData(editor, blockId, { url });
			open = false;
			return;
		}
		const src = safeMediaSrc(raw);
		if (!src) {
			failed = 'invalid';
			return;
		}
		setBlockData(editor, blockId, { src });
		open = false;
	};

	const pickFile = async (file: File) => {
		if (!upload) return;
		failed = null;
		uploading = true;
		if (isImage && typeof URL !== 'undefined') {
			preview = URL.createObjectURL(file);
		}
		try {
			const url = await upload(file);
			const safe = isImage ? safeImageSrc(url) : safeMediaSrc(url);
			if (!safe) {
				failed = 'invalid';
				return;
			}
			const extra = kind === 'file' ? { name: file.name, size: file.size } : {};
			setBlockData(editor, blockId, { src: safe, ...extra });
			open = false;
		} catch {
			failed = 'upload';
		} finally {
			if (preview && typeof URL !== 'undefined') URL.revokeObjectURL(preview);
			preview = null;
			uploading = false;
		}
	};
</script>

{#if uploading}
	<div class="empty-uploading" {...mark('uploading')} role="status">
		{#if preview}<img src={preview} alt="" draggable="false" />{/if}
		<span aria-hidden="true">{icon}</span>
		<progress max="1"></progress>
		{media.uploading}
	</div>
{:else if isReadonly}
	<div class="empty-add" {...mark('placeholder')}>
		<span aria-hidden="true">{icon}</span>
		{own.idle}
	</div>
{:else}
	<Button
		variant="ghost"
		class="empty-add"
		{...mark('add')}
		onmousedown={(event) => event.preventDefault()}
		onclick={() => (open = !open)}><span aria-hidden="true">{icon}</span> {own.add}</Button
	>
	{#if open}
		<div class="empty-form" {...mark('form')}>
			<Input
				placeholder={own.placeholder}
				aria-label={own.field}
				bind:value={draft}
				onkeydown={(event) => {
					if (event.key === 'Enter') {
						event.preventDefault();
						submitUrl();
					} else if (event.key === 'Escape') {
						event.preventDefault();
						open = false;
					}
				}}
				{@attach (node) => node.focus()}
			/>
			<Button variant="ghost" onclick={submitUrl}>{own.submit}</Button>
			{#if canUpload}
				<label class="empty-upload" {...mark('upload')}>
					{uploadLabel}
					<input
						type="file"
						{accept}
						hidden
						onchange={(event) => {
							const picked = event.currentTarget.files?.[0];
							event.currentTarget.value = '';
							if (picked) void pickFile(picked);
						}}
					/>
				</label>
			{/if}
			{#if failed}
				<small {...mark('error', failed)}>
					{failed === 'upload' ? media.uploadFailed : own.invalid}
				</small>
			{/if}
		</div>
	{/if}
{/if}

<style>
	:global(.empty-add) {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		padding: 12px 36px 12px 12px;
		border-radius: 6px;
		background: var(--accent);
		color: var(--muted-foreground);
		font: inherit;
		font-size: 14px;
		text-align: left;
		text-decoration: none;
		cursor: pointer;
		transition: background-color 80ms ease;
	}
	div.empty-add {
		cursor: default;
	}
	:global(button.empty-add:hover) {
		background: var(--accent);
	}
	.empty-uploading {
		display: flex;
		position: relative;
		align-items: center;
		gap: 10px;
		min-height: 48px;
		padding: 12px;
		border-radius: 6px;
		background: var(--accent);
		color: var(--muted-foreground);
		font-size: 14px;
	}
	.empty-uploading img {
		max-width: 100%;
		opacity: 0.5;
	}
	.empty-form {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		margin-top: 6px;
	}
	.empty-form :global(input:not([type='file'])) {
		flex: 1;
		min-width: 200px;
		height: 32px;
		padding: 0 10px;
		border-radius: 6px;
		background: var(--muted);
		box-shadow: inset 0 0 0 1px var(--border);
		font: inherit;
		font-size: 14px;
		outline: 0;
	}
	.empty-form :global(button),
	.empty-upload {
		height: 32px;
		padding: 0 12px;
		border-radius: 6px;
		background: var(--primary);
		color: var(--primary-foreground);
		font-size: 14px;
		font-weight: 500;
		line-height: 32px;
		cursor: pointer;
	}
	.empty-form small {
		flex-basis: 100%;
		color: var(--destructive);
	}
</style>
