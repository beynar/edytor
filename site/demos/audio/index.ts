import { audioPlugin, type JsonDoc } from 'edytor';
import { basePlugins, objectUrlUpload } from '../base';
import type { PluginDemo } from '../types';
import AudioEditor from './AudioEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{
					text: 'An audio block starts as an empty slot. Add a link or upload a sound from your computer.'
				}
			]
		},
		{ id: 'clip', type: 'audio', data: {} },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [audioPlugin({ upload: objectUrlUpload }), ...basePlugins()],
	chrome: { upload: objectUrlUpload },
	custom: AudioEditor
} satisfies PluginDemo;
