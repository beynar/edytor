import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import ToolbarEditor from './ToolbarEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Select some text' }] },
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Drag over any words to open the toolbar: make them ' },
				{ text: 'bold', marks: { bold: true } },
				{ text: ', turn the block into something else, or color them.' }
			]
		},
		{
			id: 'link',
			type: 'paragraph',
			runs: [
				{ text: 'Hover the ' },
				{ text: 'Svelte site', marks: { link: 'https://svelte.dev' } },
				{ text: ' link for its card, or select a word and press ' },
				{ text: 'Mod+K', marks: { code: true } },
				{ text: ' to link it.' }
			]
		},
		{
			id: 'end',
			type: 'paragraph',
			runs: [{ text: 'Try it on this line, then press Alt+F10 to reach the bar.' }]
		}
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	custom: ToolbarEditor
} satisfies PluginDemo;
