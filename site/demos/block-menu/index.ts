import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import MenuEditor from './MenuEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Trip notes' }] },
		{
			id: 'intro',
			type: 'paragraph',
			runs: [{ text: 'Hover a block and click its ⋮⋮ grip to open its menu.' }]
		},
		{ id: 'todo', type: 'todo', data: { checked: false }, runs: [{ text: 'Book the train' }] },
		{ id: 'quote', type: 'quote', runs: [{ text: 'Travel light, and write things down.' }] },
		{ id: 'end', type: 'paragraph', runs: [{ text: 'Try Turn into, Color or Duplicate here.' }] }
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	custom: MenuEditor
} satisfies PluginDemo;
