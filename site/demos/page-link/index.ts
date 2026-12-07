import { pageLinkPlugin, type JsonDoc, type PageLinkItem } from 'edytor';
import { basePlugins, searchBy } from '../base';
import type { PluginDemo } from '../types';
import PageLinkEditor from './PageLinkEditor.svelte';

const PAGES: readonly PageLinkItem[] = [
	{ id: 'p1', title: 'Roadmap', icon: '🗺️', href: '#roadmap' },
	{ id: 'p2', title: 'Meeting notes', icon: '📝', href: '#meeting-notes' },
	{ id: 'p3', title: 'Design system', icon: '🎨', href: '#design-system' }
];

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'The plan lives in ' },
				{
					atom: true,
					type: 'pageLink',
					id: 'l1',
					data: { id: 'p1', title: 'Roadmap', icon: '🗺️', href: '#roadmap' }
				},
				{ text: ', and the decisions in ' },
				{
					atom: true,
					type: 'pageLink',
					id: 'l2',
					data: { id: 'p2', title: 'Meeting notes', icon: '📝', href: '#meeting-notes' }
				},
				{ text: '.' }
			]
		},
		{ id: 'end', type: 'paragraph', runs: [{ text: 'See also ' }] }
	]
};

export default {
	initial,
	plugins: () => [
		pageLinkPlugin({ search: searchBy(PAGES, (page) => page.title) }),
		...basePlugins()
	],
	custom: PageLinkEditor
} satisfies PluginDemo;
