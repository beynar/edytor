import type { JsonDoc } from 'edytor';

/**
 * The demo room's starting document. The room (site/room) holds no seed of
 * its own: the first browser to join a day's empty room seeds it with this
 * `initial` document, and the server render shows it until the room answers.
 * One constant for both, so they never drift.
 */
export const demoDocument: JsonDoc = {
	children: [
		{
			id: 'hello',
			type: 'heading',
			data: { level: 1 },
			runs: [{ text: 'Edit this page with everyone' }]
		},
		{
			id: 'intro',
			type: 'paragraph',
			runs: [
				{ text: 'This document is live. Open this page in another tab or send it to a friend: ' },
				{ text: 'every keystroke syncs', marks: { bold: true } },
				{ text: ' through a Cloudflare Durable Object, and it resets every day.' }
			]
		},
		{
			id: 'tip',
			type: 'callout',
			data: { icon: '💡' },
			runs: [{ text: 'Try it' }],
			children: [
				{
					id: 'tip-body',
					type: 'paragraph',
					runs: [
						{ text: 'Type ' },
						{ text: '/', marks: { code: true } },
						{
							text: ' for blocks, select text to format it, and drag the six-dot handle to move or nest a block. Drag from the margin to select several blocks at once.'
						}
					]
				}
			]
		},
		{
			id: 'todo-1',
			type: 'todo',
			data: { checked: true },
			runs: [{ text: 'Collaborative by default' }]
		},
		{
			id: 'todo-2',
			type: 'todo',
			data: { checked: false },
			runs: [{ text: 'Works offline, syncs when you are back' }]
		},
		{
			id: 'quote',
			type: 'quote',
			runs: [{ text: 'Your words stay yours, even as the page changes.' }]
		},
		{
			id: 'columns',
			type: 'columns',
			data: { count: 2 },
			children: [
				{
					id: 'column-left',
					type: 'column',
					children: [
						{
							id: 'column-left-text',
							type: 'paragraph',
							runs: [{ text: 'Drag a block to the edge of another to put them side by side.' }]
						}
					]
				},
				{
					id: 'column-right',
					type: 'column',
					children: [
						{
							id: 'column-right-text',
							type: 'paragraph',
							runs: [{ text: 'Drag the gap between two columns to resize them.' }]
						}
					]
				}
			]
		},
		{
			id: 'table',
			type: 'table',
			data: { headerRow: true, columns: [140, 320] },
			children: [
				{
					id: 'table-r1',
					type: 'tableRow',
					children: [
						{ id: 'table-c11', type: 'tableCell', runs: [{ text: 'Block' }] },
						{ id: 'table-c12', type: 'tableCell', runs: [{ text: 'What it holds' }] }
					]
				},
				{
					id: 'table-r2',
					type: 'tableRow',
					children: [
						{ id: 'table-c21', type: 'tableCell', runs: [{ text: 'Table' }] },
						{
							id: 'table-c22',
							type: 'tableCell',
							runs: [{ text: 'Rows of cells: drag a grip to move a row or a column' }]
						}
					]
				},
				{
					id: 'table-r3',
					type: 'tableRow',
					children: [
						{ id: 'table-c31', type: 'tableCell', runs: [{ text: 'Columns' }] },
						{
							id: 'table-c32',
							type: 'tableCell',
							runs: [{ text: 'Any blocks, side by side' }]
						}
					]
				}
			]
		},
		{
			id: 'code',
			type: 'code',
			data: { language: 'typescript' },
			runs: [{ text: 'const editor = "yours to shape";' }]
		},
		{ id: 'end', type: 'paragraph', runs: [] }
	]
};
