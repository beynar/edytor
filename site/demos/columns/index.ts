import { columnsPlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import ColumnsEditor from './ColumnsEditor.svelte';

const initial: JsonDoc = {
	children: [
		{ id: 'title', type: 'heading', data: { level: 2 }, runs: [{ text: 'Trip plan' }] },
		{
			id: 'row',
			type: 'columns',
			data: { count: 2 },
			children: [
				{
					id: 'left',
					type: 'column',
					data: { width: 2 },
					children: [
						{
							id: 'l1',
							type: 'paragraph',
							runs: [{ text: 'Two thirds wide. Drag the gap to resize.' }]
						},
						{ id: 'l2', type: 'paragraph', runs: [{ text: 'Book the train' }] },
						{ id: 'l3', type: 'paragraph', runs: [{ text: 'Pack light' }] }
					]
				},
				{
					id: 'right',
					type: 'column',
					data: { width: 1 },
					children: [
						{ id: 'r1', type: 'paragraph', runs: [{ text: 'One third.' }] },
						{
							id: 'r2',
							type: 'paragraph',
							runs: [{ text: 'Drag a block by its grip to the edge of this one.' }]
						}
					]
				}
			]
		},
		{ id: 'tail', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [columnsPlugin(), ...basePlugins()],
	custom: ColumnsEditor
} satisfies PluginDemo;
