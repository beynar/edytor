import { findPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import FindEditor from './FindEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Garden notes' }] },
		{
			id: 'p1',
			type: 'paragraph',
			runs: [
				{
					text: 'The garden is quiet in the morning. A small garden needs water, light and patience.'
				}
			]
		},
		{
			id: 'p2',
			type: 'paragraph',
			runs: [
				{ text: 'Tomatoes love the light, ' },
				{ text: 'basil', marks: { bold: true } },
				{ text: ' loves water, and the garden loves both.' }
			]
		},
		{ id: 'l1', type: 'bullet', runs: [{ text: 'Water the garden before noon' }] },
		{ id: 'l2', type: 'bullet', runs: [{ text: 'Move the pots into the light' }] },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [findPlugin(), ...basePlugins()],
	custom: FindEditor
} satisfies PluginDemo;
