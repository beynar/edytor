import { videoPlugin, type JsonDoc } from 'edytor';
import { basePlugins, objectUrlUpload } from '../base';
import type { PluginDemo } from '../types';
import VideoEditor from './VideoEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{
					text: 'A video block starts empty. Link a video file or upload one from your computer.'
				}
			]
		},
		{ id: 'clip', type: 'video', data: {} },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [videoPlugin({ upload: objectUrlUpload }), ...basePlugins()],
	chrome: { upload: objectUrlUpload },
	custom: VideoEditor
} satisfies PluginDemo;
