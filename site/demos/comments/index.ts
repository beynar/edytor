import { commentsPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import CommentsEditor from './CommentsEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Select some text and start a comment thread. This ' },
				{ text: 'sentence already has one', marks: { comment: 't1' } },
				{ text: ': click it to inspect the thread.' }
			]
		},
		{
			id: 'body',
			type: 'paragraph',
			runs: [
				{
					text: 'Comments live beside the document: the text carries only the thread anchor mark.'
				}
			]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [commentsPlugin(), ...basePlugins()],
	custom: CommentsEditor
} satisfies PluginDemo;
