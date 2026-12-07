import { tablePlugin, type JsonDoc } from 'edytor';
import { basePlugins } from '../base';
import type { PluginDemo } from '../types';
import TableEditor from './TableEditor.svelte';

const initial: JsonDoc = {
	children: [
		{
			id: 'intro',
			type: 'paragraph',
			runs: [{ text: 'A small team, in a table. Hover it to reach the grips and the + bars.' }]
		},
		{
			id: 'team',
			type: 'table',
			data: { headerRow: true, columns: [110, 150, 120] },
			children: [
				{
					id: 'r1',
					type: 'tableRow',
					children: [
						{ id: 'c11', type: 'tableCell', runs: [{ text: 'Name' }] },
						{ id: 'c12', type: 'tableCell', runs: [{ text: 'Role' }] },
						{ id: 'c13', type: 'tableCell', runs: [{ text: 'City' }] }
					]
				},
				{
					id: 'r2',
					type: 'tableRow',
					children: [
						{ id: 'c21', type: 'tableCell', runs: [{ text: 'Ada' }] },
						{ id: 'c22', type: 'tableCell', runs: [{ text: 'Engineering' }] },
						{ id: 'c23', type: 'tableCell', runs: [{ text: 'London' }] }
					]
				},
				{
					id: 'r3',
					type: 'tableRow',
					children: [
						{ id: 'c31', type: 'tableCell', runs: [{ text: 'Grace' }] },
						{ id: 'c32', type: 'tableCell', runs: [{ text: 'Compilers' }] },
						{ id: 'c33', type: 'tableCell', runs: [{ text: 'New York' }] }
					]
				},
				{
					id: 'r4',
					type: 'tableRow',
					children: [
						{ id: 'c41', type: 'tableCell', runs: [{ text: 'Linus' }] },
						{ id: 'c42', type: 'tableCell', runs: [{ text: 'Kernels' }] },
						{ id: 'c43', type: 'tableCell', runs: [{ text: 'Helsinki' }] }
					]
				}
			]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};

export default {
	initial,
	plugins: () => [tablePlugin(), ...basePlugins()],
	custom: TableEditor
} satisfies PluginDemo;
