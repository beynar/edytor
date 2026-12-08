import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import MarqueeEditor from './MarqueeEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Trip checklist' }] },
		{
			id: 'intro',
			type: 'paragraph',
			runs: [{ text: 'Press in the empty margin beside the blocks and drag across them.' }]
		},
		{ id: 'a', type: 'paragraph', runs: [{ text: 'Book the train tickets' }] },
		{ id: 'b', type: 'paragraph', runs: [{ text: 'Reserve a table for Friday' }] },
		{ id: 'c', type: 'paragraph', runs: [{ text: 'Pack the camera and a charger' }] },
		{ id: 'd', type: 'paragraph', runs: [{ text: 'Print the museum pass' }] },
		{ id: 'e', type: 'paragraph', runs: [{ text: 'Check the weather the night before' }] },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	chrome: { marquee: { container: '.plugin-demo' } },
	custom: MarqueeEditor
} satisfies PluginDemo;
