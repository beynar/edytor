import { codePlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import CodeEditor from './CodeEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'Pick a language in a block’s header, or type ' },
				{ text: '```', marks: { code: true } },
				{ text: ' on an empty line for a new block.' }
			]
		},
		{
			id: 'ts',
			type: 'code',
			data: { language: 'typescript' },
			runs: [
				{
					text: [
						'type Note = { title: string; done: boolean };',
						'',
						'const open = (notes: Note[]) =>',
						'\tnotes.filter((note) => !note.done);'
					].join('\n')
				}
			]
		},
		{
			id: 'py',
			type: 'code',
			data: { language: 'python' },
			runs: [
				{
					text: ['def greet(name: str) -> str:', '    return f"Hello, {name}!"'].join('\n')
				}
			]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [codePlugin(), ...basePlugins()],
	custom: CodeEditor
} satisfies PluginDemo;
