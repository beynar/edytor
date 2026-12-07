import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import RichTextEditor from './RichTextEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 1 }, runs: [{ text: 'Launch week' }] },
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Select text for ' },
				{ text: 'bold', marks: { bold: true } },
				{ text: ', ' },
				{ text: 'italic', marks: { italic: true } },
				{ text: ' or a ' },
				{ text: 'link', marks: { link: 'https://svelte.dev' } },
				{ text: ', or type ' },
				{ text: '/', marks: { code: true } },
				{ text: ' for more blocks.' }
			]
		},
		{
			id: 'todo-1',
			type: 'todo',
			data: { checked: true },
			runs: [{ text: 'Write the announcement' }]
		},
		{
			id: 'todo-2',
			type: 'todo',
			data: { checked: false },
			runs: [{ text: 'Check the docs links' }]
		},
		{ id: 'b1', type: 'bullet', runs: [{ text: 'Headings, lists and quotes' }] },
		{ id: 'b2', type: 'bullet', runs: [{ text: 'Toggles and callouts' }] },
		{
			id: 'toggle',
			type: 'toggle',
			data: { open: true },
			runs: [{ text: 'Open this toggle' }],
			children: [
				{ id: 'toggle-1', type: 'paragraph', runs: [{ text: 'Its body holds any blocks.' }] }
			]
		},
		{ id: 'empty-toggle', type: 'toggle', data: { open: false }, runs: [{ text: 'An empty toggle' }] },
		{
			id: 'callout',
			type: 'callout',
			data: { icon: '💡' },
			runs: [{ text: 'Tip' }],
			children: [
				{ id: 'callout-1', type: 'paragraph', runs: [{ text: 'Click the icon to change it.' }] }
			]
		},
		{ id: 'quote', type: 'quote', runs: [{ text: 'Write it down, then make it better.' }] },
		{ id: 'divider', type: 'divider' },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	custom: RichTextEditor,
	customPlugins: () => basePlugins({ richText: false })
} satisfies PluginDemo;
