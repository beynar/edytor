<script lang="ts">
	import {
		Edytor,
		caret,
		commentsPlugin,
		createCommentsController,
		createCrdtBackend,
		createSuggestionsController,
		deleteBackward,
		deleteForward,
		EDYTOR_FRAGMENT_MIME,
		insertColumns,
		insertTable,
		insertText,
		nestBlock,
		pasteDataTransfer,
		point,
		rangeSelection,
		readDomSelection,
		readDomText,
		setBlockType,
		splitBlock,
		suggestionsPlugin,
		toggleMark,
		unnestBlock,
		type CrdtBackend,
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
		},
		dst: {
			children: [
				{ id: 'p1', type: 'paragraph', runs: [{ text: 'Alpha beta' }] },
				{ id: 'p2', type: 'heading', data: { level: 2 }, runs: [{ text: 'Section' }] },
				{ id: 'p3', type: 'bullet', runs: [{ text: 'Item one' }] },
				{
					id: 'p4',
					type: 'toggle',
					data: { open: true },
					runs: [{ text: 'Toggle' }],
					children: [{ id: 'p4a', type: 'paragraph', runs: [{ text: 'Inside' }] }]
				}
			]
		}
	};

	const isCollabDst = $derived(data.scenario === 'collab-dst');
	const initial = $derived(scenarios[data.scenario] ?? scenarios.dst!);
	const backend = $derived<CrdtBackend | undefined>(
		data.scenario === 'collab' || data.scenario === 'dst-crdt'
			? createCrdtBackend({ initial })
			: undefined
	);
	const backendA = $derived<CrdtBackend | undefined>(
		isCollabDst ? createCrdtBackend({ initial: scenarios.dst }) : undefined
	);
	const backendB = $derived<CrdtBackend | undefined>(
		isCollabDst
			? (() => {
					const b = createCrdtBackend();
					if (backendA) b.applyUpdate(backendA.encodeState(), 'remote');
					return b;
				})()
			: undefined
	);
	const plugins = [...edytorPlugins(), commentsPlugin(), suggestionsPlugin()];

	let editor = $state.raw<Editor | undefined>();
	let editorA = $state.raw<Editor | undefined>();
	let editorB = $state.raw<Editor | undefined>();

	$effect(() => {
		const w = window as unknown as Record<string, unknown>;
		w.__EDYTOR__ = editor ?? editorA;
		w.__V9_DST__ = {
			editor,
			editorA,
			editorB,
			backend,
			backendA,
			backendB,
			readDomText,
			readDomSelection,
			caret,
			point,
			rangeSelection,
			insertColumns,
			insertTable,
			insertText,
			deleteBackward,
			deleteForward,
			splitBlock,
			toggleMark,
			nestBlock,
			unnestBlock,
			setBlockType,
			pasteDataTransfer,
			EDYTOR_FRAGMENT_MIME,
			createSuggestionsController,
			createCommentsController
		};
	});
</script>

{#if isCollabDst && backendA && backendB}
	<div style="display:grid;grid-template-columns:1fr 1fr;gap:24px;padding:24px;">
		<div class="edytor-notion" data-testid="peer-a">
			<Edytor backend={backendA} {plugins} aria-label="Peer A" bind:editor={editorA} />
		</div>
		<div class="edytor-notion" data-testid="peer-b">
			<Edytor backend={backendB} {plugins} aria-label="Peer B" bind:editor={editorB} />
		</div>
	</div>
{:else}
	<div
		class="edytor-notion"
		data-testid="editor-shell"
		style="max-width: 720px; margin: 48px auto; padding: 0 48px;"
	>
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
{/if}
