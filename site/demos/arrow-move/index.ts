import type { JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';

const initial: JsonDoc = {
	children: [
		{ id: 'intro', type: 'heading', data: { level: 2 }, runs: [{ text: 'Packing list' }] },
		{ id: 'one', type: 'paragraph', runs: [{ text: '1. Passport and tickets' }] },
		{ id: 'two', type: 'paragraph', runs: [{ text: '2. Charger and adapter' }] },
		{ id: 'three', type: 'paragraph', runs: [{ text: '3. Camera' }] },
		{ id: 'four', type: 'paragraph', runs: [{ text: '4. Something to read' }] },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => basePlugins()
} satisfies PluginDemo;
