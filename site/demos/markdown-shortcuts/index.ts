import { codePlugin, markdownShortcutsPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{
					text: 'Type a prefix at the start of an empty line below, or close a marker such as **bold**.'
				}
			]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [markdownShortcutsPlugin(), codePlugin(), ...basePlugins()]
} satisfies PluginDemo;
