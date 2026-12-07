import { embedPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import EmbedEditor from './EmbedEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'A link an allowed provider plays becomes a player, any other link stays a link.' }
			]
		},
		{
			id: 'video',
			type: 'embed',
			data: { url: 'https://youtu.be/dQw4w9WgXcQ' },
			runs: [{ text: 'An allowed provider, in a sandboxed frame.' }]
		},
		{
			id: 'other',
			type: 'embed',
			data: { url: 'https://example.com/articles/hello' },
			runs: [{ text: 'No provider plays this one.' }]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [embedPlugin(), ...basePlugins()],
	custom: EmbedEditor
} satisfies PluginDemo;
