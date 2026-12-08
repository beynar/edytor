import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import SlashEditor from './SlashEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Type ' },
				{ text: '/', marks: { code: true } },
				{ text: ' on the empty line below, then ' },
				{ text: 'h2', marks: { code: true } },
				{ text: ' or ' },
				{ text: 'todo', marks: { code: true } },
				{ text: ' to filter.' }
			]
		},
		{ id: 'empty', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	custom: SlashEditor
} satisfies PluginDemo;
