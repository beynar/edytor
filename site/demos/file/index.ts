import { filePlugin, type JsonDoc } from 'edytor';
import { basePlugins, objectUrlUpload } from '../base';
import type { PluginDemo } from '../types';
import FileEditor from './FileEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [{ text: 'Attach the brief below, or press Upload on the empty block.' }]
		},
		{
			id: 'brief',
			type: 'file',
			data: {
				src: 'https://example.com/files/project-brief.pdf',
				name: 'project-brief.pdf',
				size: 482113
			},
			runs: [{ text: 'The latest brief' }]
		},
		{ id: 'empty', type: 'file', data: {} },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [filePlugin({ upload: objectUrlUpload }), ...basePlugins()],
	chrome: { upload: objectUrlUpload },
	custom: FileEditor
} satisfies PluginDemo;
