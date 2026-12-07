import type { JsonDoc } from 'edytor';
import { edytorPlugins } from '$registry/edytor/chrome/index.js';
import type { PluginDemo } from '../types';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Select text for the toolbar, hover a block for its handles, or type ' },
				{ text: '/', marks: { code: true } },
				{ text: ' on an empty line.' }
			]
		},
		{
			id: 'tip',
			type: 'callout',
			data: { icon: '💡' },
			runs: [{ text: 'Tip' }],
			children: [
				{ id: 'tip-1', type: 'paragraph', runs: [{ text: 'Click the icon to pick another one.' }] }
			]
		},
		{
			id: 'code',
			type: 'code',
			data: { language: 'typescript' },
			runs: [{ text: "const menus = 'ready-made';" }]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => edytorPlugins({ comments: false, suggestions: false })
} satisfies PluginDemo;
