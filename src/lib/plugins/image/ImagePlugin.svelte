<script module lang="ts">
	import { imageForms } from '$lib/export/forms.js';
	import './image.css';

	import type { Plugin, BlockSnippetPayload } from '$lib/plugins.js';
	import EmptySlot from '../media/EmptySlot.svelte';
	import ImageChrome from './ImageChrome.svelte';

	import {
		imageAlignOf,
		imageAltOf,
		imageWidthOf,
		isImageFile,
		MAX_INLINE_IMAGE_BYTES,
		MIN_IMAGE_WIDTH,
		oversizedInlineImage,
		safeImageSrc,
		storableImageSrc,
		type ImageAlign
	} from './image.js';
	import { createImageControls, imageControls } from './controls.svelte.js';
	import { MEDIA_ICONS } from '../media/empty.svelte.js';
	import { imageEnglish, keywordsOf, labelsOf } from '$lib/labels.js';
	import { all, listen } from '$lib/utils/listen.js';
	import { fileUploads, uploadHooks, type Uploader } from '../uploads.svelte.js';
	import { emptyHosts } from '../media/EmptySlot.svelte';
	import UploadPreview from '../media/UploadPreview.svelte';

	export {
		MAX_INLINE_IMAGE_BYTES,
		MIN_IMAGE_WIDTH,
		oversizedInlineImage,
		safeImageSrc,
		storableImageSrc,
		type ImageAlign
	};

	/** The data an image block reads (all optional). */
	export type ImageData = { src?: string; alt?: string; width?: number; align?: ImageAlign };

	const widthStyle = (w: number | undefined) => (w === undefined ? undefined : `width:${w}px`);

	export type ImagePluginOptions = {
		/**
		 * Upload an image file and answer its URL: an empty image's Upload,
		 * and the pasted and dropped image files, each placed as an image at
		 * once (one undo step), showing the file while it uploads, then filled
		 * with the URL this answers. Without it, images are only linked. The
		 * first image plugin listed in a view gives it.
		 */
		upload?: Uploader;
	};

	/**
	 * Notion's image block: an "Add an image" panel until it has a source (a
	 * pasted link, or an upload when `upload` is given), then the image with
	 * an editable caption, its alt text, width and alignment set from the
	 * chrome the plugin shows over it. Void: its only text is the caption.
	 */
	export const createImagePlugin = ({ upload }: ImagePluginOptions = {}): Plugin => {
		const plugin: Plugin = (edytor) => {
			const labels = labelsOf(edytor, 'image', imageEnglish);
			const uploads = uploadHooks(edytor, upload);
			// The view's image state (its source rule, the chrome): the first image
			// plugin of a view owns it, as its kind's definition (first wins). The
			// records read with no view (`plugin(undefined)`) keep no state.
			const controls = createImageControls(edytor);
			if (edytor && !imageControls.has(edytor)) imageControls.set(edytor, controls);
			const owns = () => imageControls.get(edytor) === controls;
			return {
				onPaste: uploads.onPaste,
				// The chrome: in the overlay, for the image under the pointer.
				onEdytorAttached: (view) => {
					const release = uploads.onEdytorAttached?.(view);
					if (!owns()) return release;
					const { node } = view;
					const leave = (event: PointerEvent) =>
						!controls.drag && controls.leave(event.relatedTarget);
					return all(
						listen(node, 'pointerover', (e: PointerEvent) => controls.hover(e.target)),
						listen(node, 'pointerleave', leave),
						listen(edytor.overlay.layer, 'pointerleave', leave),
						edytor.overlay.mount(
							ImageChrome,
							{ controls },
							'edytor-image-chrome',
							7,
							controls.measure
						),
						typeof release === 'function' ? release : () => {}
					);
				},
				blocks: {
					image: {
						...imageForms().image,
						snippet: image,
						element: 'figure',
						// Image files, with an `upload`: an Upload and pasted or dropped files.
						...(upload && {
							upload: {
								send: upload,
								accepts: isImageFile,
								data: (_file, answer) => {
									const src = storableImageSrc(answer);
									return src ? { src } : null;
								},
								filled: (data) => safeImageSrc(data.src) !== null
							}
						}),
						presets: [
							{
								label: labels.image,
								icon: MEDIA_ICONS.image,
								keywords: keywordsOf(edytor, 'block.image', ['picture', 'photo', 'img']),
								group: 'Media'
							}
						]
					}
				}
			};
		};

		return plugin;
	};
</script>

<!-- No whitespace before the caption (one node per block less to walk). -->
<!-- prettier-ignore -->
{#snippet image({ block, content }: BlockSnippetPayload<ImageData>)}
	<!-- A suggestion's preview (no handle) reads only its data. -->
	{@const controls = block.handle ? imageControls.get(block.handle.edytor) : undefined}
	{@const src = safeImageSrc(block.data.src)}
	{@const pending = block.handle && !src ? fileUploads(block.handle.edytor)?.of(block.id) : undefined}
	{#if src}
		<div use:block.void data-edytor-image data-align={imageAlignOf(block.data)}>
			<img
				{src}
				alt={imageAltOf(block.data)}
				draggable="false"
				style={widthStyle(
					controls ? controls.width(block.id, block.data) : imageWidthOf(block.data)
				)}
			/>
		</div>
	{:else}
		<div use:block.void data-edytor-image-empty>
			{#if pending?.status === 'uploading' && !emptyHosts.has(block.handle!.edytor)}
				<UploadPreview upload={pending} image />
			{:else}
				<EmptySlot
					block={block.handle}
					kind="image"
					viewOf={(edytor) => (edytor ? imageControls.get(edytor) : undefined)}
				/>
			{/if}
		</div>
	{/if}<!--
	The core renders the kind's <figure> around this markup.
	--><!-- svelte-ignore a11y_figcaption_parent --><figcaption>{@render content()}</figcaption>
{/snippet}
