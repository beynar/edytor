import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import HandlesEditor from './HandlesEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Trip checklist' }] },
		{ id: 'a', type: 'paragraph', runs: [{ text: 'Book the flights and the first night.' }] },
		{ id: 'b', type: 'paragraph', runs: [{ text: 'Pack light: one bag, no more.' }] },
		{ id: 'c', type: 'paragraph', runs: [{ text: 'Print the tickets, just in case.' }] },
		{ id: 'd', type: 'paragraph', runs: [{ text: 'Water the plants before leaving.' }] },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => basePlugins(),
	custom: HandlesEditor
} satisfies PluginDemo;
