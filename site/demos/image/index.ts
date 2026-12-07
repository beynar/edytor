import { imagePlugin, type JsonDoc } from 'edytor';
import { basePlugins, objectUrlUpload } from '../base';
import type { PluginDemo } from '../types';
import ImageEditor from './ImageEditor.svelte';

/** A 1×1 soft warm-blue PNG placeholder (safe for v9's `safeImageSrc`). */
const SAMPLE_IMAGE =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{
					text: 'Hover the picture for its toolbar and resize handles. The block below is empty.'
				}
			]
		},
		{
			id: 'photo',
			type: 'image',
			data: {
				src: SAMPLE_IMAGE,
				alt: 'Sample picture',
				width: 320,
				align: 'center'
			},
			runs: [{ text: 'Sunrise over the ridge' }]
		},
		{ id: 'empty', type: 'image', data: {} },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [imagePlugin({ upload: objectUrlUpload }), ...basePlugins()],
	chrome: { upload: objectUrlUpload },
	custom: ImageEditor
} satisfies PluginDemo;
