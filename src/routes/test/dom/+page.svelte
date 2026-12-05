<script lang="ts">
	import {
		Edytor,
		createCrdtBackend,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import { EdytorChrome, edytorPlugins } from '$registry/edytor/chrome/index.js';
	import type { PageData } from './$types';
	import '$lib/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';

	let { data }: { data: PageData } = $props();

	const scenarios: Record<string, JsonDoc> = {
		basic: {
			children: [
				{ id: 'b0', type: 'paragraph', runs: [] },
				{ id: 'b1', type: 'paragraph', runs: [{ text: 'note' }] },
				{ id: 'b2', type: 'paragraph', runs: [{ text: 'tail' }] }
			]
		},
		marks: {
			children: [
				{
					id: 'm1',
					type: 'paragraph',
					runs: [{ text: 'Alpha', marks: { bold: true } }, { text: ' beta' }]
				},
				{
					id: 'm2',
					type: 'paragraph',
					runs: [
						{ text: 'Gamma', marks: { italic: true } },
						{ text: ' delta', marks: { underline: true } }
					]
				}
			]
		},
		table: {
			children: [
				{ id: 'P', type: 'paragraph', runs: [{ text: 'before' }] },
				{
					id: 'T',
					type: 'table',
					children: [
						{
							id: 'R1',
							type: 'tableRow',
							children: [
								{ id: 'A', type: 'tableCell', runs: [{ text: 'alpha' }] },
								{ id: 'B', type: 'tableCell', runs: [{ text: 'beta' }] }
							]
						},
						{
							id: 'R2',
							type: 'tableRow',
							children: [
								{ id: 'C', type: 'tableCell', runs: [{ text: 'gamma' }] },
								{ id: 'D', type: 'tableCell', runs: [{ text: 'delta' }] }
							]
						}
					]
				},
				{ id: 'Z', type: 'paragraph', runs: [{ text: 'after' }] }
			]
		},
		columns: {
			children: [
				{ id: 'P', type: 'paragraph', runs: [{ text: 'before' }] },
				{
					id: 'C',
					type: 'columns',
					children: [
						{
							id: 'K1',
							type: 'column',
							children: [{ id: 'A', type: 'paragraph', runs: [{ text: 'left' }] }]
						},
						{
							id: 'K2',
							type: 'column',
							children: [{ id: 'B', type: 'paragraph', runs: [{ text: 'right' }] }]
						}
					]
				},
				{ id: 'Z', type: 'paragraph', runs: [{ text: 'after' }] }
			]
		},
		collab: {
			children: [
				{ id: 'collab-b1', type: 'paragraph', runs: [{ text: 'alpha' }] },
				{ id: 'collab-b2', type: 'paragraph', runs: [{ text: 'beta' }] },
				{ id: 'collab-b3', type: 'paragraph', runs: [{ text: 'gamma' }] }
			]
		}
	};

	const initial = $derived(scenarios[data.scenario] ?? scenarios.basic!);
	const backend = $derived(data.scenario === 'collab' ? createCrdtBackend({ initial }) : undefined);
	const plugins = edytorPlugins();

	let editor = $state<Editor | undefined>();
	$effect(() => {
		(window as unknown as { __EDYTOR__: unknown }).__EDYTOR__ = editor;
	});
</script>

<div class="edytor-notion" data-testid="editor-shell" style="max-width: 720px; margin: 48px auto; padding: 0 48px;">
	<Edytor
		{initial}
		{backend}
		{plugins}
		readonly={data.readonly}
		aria-label="Test editor"
		bind:editor
	>
		<EdytorChrome blockHandles={data.handles} find={data.find} marquee={data.marquee} />
	</Edytor>
</div>
