import { bookmarkPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import BookmarkEditor from './BookmarkEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'intro', type: 'paragraph', runs: [{ text: 'Reading list for the week.' }] },
		{
			id: 'saved',
			type: 'bookmark',
			data: {
				url: 'https://example.com/notes',
				title: 'Notes on editing engines',
				description: 'A saved bookmark: the title and description are stored on the block.'
			},
			runs: [{ text: 'Start here' }]
		},
		{ id: 'empty', type: 'bookmark', data: {} },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [bookmarkPlugin(), ...basePlugins()],
	custom: BookmarkEditor
} satisfies PluginDemo;
