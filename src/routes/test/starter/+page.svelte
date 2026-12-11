<script lang="ts">
	import { page } from '$app/state';
	import {
		StarterEditor,
		type StarterProperty,
		type Uploader
	} from '$registry/edytor/starter/index.js';
	import type { Editor, JsonDoc } from '$lib/index.js';

	const params = page.url.searchParams;
	const readonly = params.get('readonly') === '1';
	const dark = params.get('theme') === 'dark';
	const comments = params.get('comments') === '1';
	const review = params.get('review') === '1' || comments;
	const people = [
		{ id: 'ada', label: 'Ada Lovelace' },
		{ id: 'alan', label: 'Alan Turing' }
	];
	const properties: StarterProperty[] = [
		{
			id: 'status',
			name: 'Status',
			type: 'select',
			options: [
				{ value: 'todo', label: 'To do', color: 'gray' },
				{ value: 'doing', label: 'Doing', color: 'blue' },
				{ value: 'done', label: 'Done', color: 'green' }
			]
		},
		{
			id: 'tags',
			name: 'Tags',
			type: 'multi-select',
			options: [{ value: 'docs' }, { value: 'design' }, { value: 'eng' }]
		},
		{ id: 'due', name: 'Due', type: 'date' },
		{ id: 'owner', name: 'Owner', type: 'person' },
		{ id: 'estimate', name: 'Estimate', type: 'number' },
		{ id: 'done', name: 'Shipped', type: 'checkbox' },
		{ id: 'link', name: 'Link', type: 'url' },
		{ id: 'notes', name: 'Notes', type: 'text', hidden: true }
	];
	const upload: Uploader = async (file) => URL.createObjectURL(file);
	const initial: JsonDoc = {
		data: { title: 'Starter page', properties: { status: 'doing', due: '2026-10-13' } },
		children: [
			{ id: 'p1', type: 'paragraph', runs: [{ text: 'First block' }] },
			{ id: 'p2', type: 'paragraph', runs: [{ text: 'Second block' }] }
		]
	};
	let editor = $state.raw<Editor | undefined>();
	$effect(() => {
		const ed = editor;
		(window as unknown as { __edytor?: unknown }).__edytor = ed
			? {
					synced: true,
					get data() {
						return ed.doc.docData();
					},
					historyUndo: () => ed.undo(),
					editor: ed
				}
			: undefined;
	});
</script>

<div class={dark ? 'dark' : undefined} data-test-scheme={dark ? 'dark' : 'light'}>
	<StarterEditor
		{initial}
		{readonly}
		{people}
		{properties}
		{upload}
		{comments}
		{review}
		user="ada"
		bind:editor
	/>
</div>
