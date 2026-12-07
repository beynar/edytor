import { pagePlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import PageCards from './PageCards.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [{ text: 'Subpages are blocks that link to another document:' }]
		},
		{ id: 'roadmap', type: 'page', data: { pageId: 'roadmap', title: 'Roadmap', icon: '🗺️' } },
		{
			id: 'notes',
			type: 'page',
			data: { pageId: 'notes', title: 'Meeting notes', icon: '📝' }
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [pagePlugin({ onOpen: () => {} }), ...basePlugins()],
	custom: PageCards
} satisfies PluginDemo;
