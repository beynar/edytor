import { equationPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import EquationEditor from './EquationEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Click an equation to edit its TeX. Euler’s identity is ' },
				{ atom: true, id: 'eq1', type: 'equation', data: { tex: 'e^{i\\pi} + 1 = 0' } },
				{ text: ', and an empty one waits here: ' },
				{ atom: true, id: 'eq2', type: 'equation', data: { tex: '' } },
				{ text: '.' }
			]
		},
		{
			id: 'integral',
			type: 'equation',
			data: { tex: '\\int_0^1 x^2\\,dx = \\frac{1}{3}' }
		},
		{ id: 'broken', type: 'equation', data: { tex: '\\frac{1}{' } },
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [equationPlugin(), ...basePlugins()],
	custom: EquationEditor
} satisfies PluginDemo;
