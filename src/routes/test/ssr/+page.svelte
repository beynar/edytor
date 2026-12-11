<script lang="ts">
	import {
		Edytor,
		columnsPlugin,
		equationPlugin,
		mediaPlugin,
		richTextPlugin,
		tablePlugin,
		tocPlugin,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import katex from 'katex';
	import 'katex/dist/katex.min.css';
	import '$lib/themes/notion.css';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const doc: JsonDoc = {
		children: [
			{
				id: 'h1',
				type: 'heading',
				data: { level: 1 },
				runs: [{ text: 'SSR Hydration Heading' }]
			},
			{
				id: 'toc1',
				type: 'toc'
			},
			{
				id: 'p1',
				type: 'paragraph',
				runs: [
					{ text: 'Hello ' },
					{ text: 'bold', marks: { bold: true } },
					{ text: ' and ' },
					{ text: 'Edytor', marks: { link: 'https://edytor.dev' } }
				]
			},
			{
				id: 'tg-closed',
				type: 'toggle',
				data: { open: false },
				runs: [{ text: 'Closed toggle summary' }],
				children: [
					{
						id: 'tg-closed-child',
						type: 'paragraph',
						runs: [{ text: 'Hidden toggle body content' }]
					}
				]
			},
			{
				id: 'tg-open-empty',
				type: 'toggle',
				data: { open: true },
				runs: [{ text: 'Empty open toggle summary' }]
			},
			{
				id: 'yt1',
				type: 'embed',
				data: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
			},
			{
				id: 'eq1',
				type: 'equation',
				data: { tex: 'E = mc^2' }
			},
			{
				id: 't1',
				type: 'table',
				data: { columns: [{ id: 'c1' }, { id: 'c2' }], headerRow: true, fullWidth: false },
				children: [
					{
						id: 'r1',
						type: 'tableRow',
						children: [
							{
								id: 'cell1',
								type: 'tableCell',
								data: { column: 'c1' },
								runs: [{ text: 'Cell A' }]
							},
							{
								id: 'cell2',
								type: 'tableCell',
								data: { column: 'c2' },
								runs: [{ text: 'Cell B' }]
							}
						]
					}
				]
			},
			{
				id: 'cols1',
				type: 'columns',
				data: { count: 2 },
				children: [
					{
						id: 'col1',
						type: 'column',
						data: { width: 1 },
						children: [{ id: 'cp1', type: 'paragraph', runs: [{ text: 'Left column' }] }]
					},
					{
						id: 'col2',
						type: 'column',
						data: { width: 1 },
						children: [{ id: 'cp2', type: 'paragraph', runs: [{ text: 'Right column' }] }]
					}
				]
			}
		]
	};

	const plugins = [
		richTextPlugin(),
		tablePlugin(),
		columnsPlugin(),
		mediaPlugin(),
		equationPlugin({ katex }),
		tocPlugin()
	];
	let editor = $state.raw<Editor | undefined>();
</script>

<main class="edytor-notion" style="max-width: 720px; margin: 0 auto; padding: 24px;">
	<Edytor
		initial={doc}
		{plugins}
		ssr={data.ssrEnabled}
		aria-label="SSR hydration editor"
		bind:editor
	/>
</main>
