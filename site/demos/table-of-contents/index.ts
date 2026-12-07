import { tocPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import TocEditor from './TocEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 1 }, runs: [{ text: 'Launch plan' }] },
		{ id: 'toc', type: 'toc' },
		{ id: 'a', type: 'heading', data: { level: 2 }, runs: [{ text: 'Goals' }] },
		{
			id: 'a-p',
			type: 'paragraph',
			runs: [{ text: 'Ship the beta to the first hundred teams.' }]
		},
		{ id: 'b', type: 'heading', data: { level: 2 }, runs: [{ text: 'Timeline' }] },
		{ id: 'b-1', type: 'heading', data: { level: 3 }, runs: [{ text: 'Week one' }] },
		{ id: 'b-2', type: 'heading', data: { level: 3 }, runs: [{ text: 'Week two' }] },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [tocPlugin(), ...basePlugins()],
	custom: TocEditor
} satisfies PluginDemo;
