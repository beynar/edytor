<script lang="ts">
	import {
		Edytor,
		getTriggerController,
		mentionPlugin,
		richTextPlugin,
		type Editor,
		type JsonDoc,
		type MentionItem,
		type Plugin,
		type TriggerState
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();

	const people: MentionItem[] = [
		{ id: 'u1', label: 'Ada Lovelace', description: 'Engineering' },
		{ id: 'u2', label: 'Alan Turing', description: 'Research' },
		{ id: 'u3', label: 'Grace Hopper', description: 'Compilers' }
	];

	const mentions = mentionPlugin({
		search: (query) =>
			people.filter((p) => p.label.toLowerCase().includes(query.trim().toLowerCase()))
	});

	let menuState = $state<TriggerState<MentionItem>>({
		open: false,
		query: '',
		items: [],
		selectedIndex: 0,
		loading: false
	});

	$effect(() => {
		if (!editor) return;
		const ctrl = getTriggerController<MentionItem>(editor, '@');
		if (!ctrl) return;
		menuState = ctrl.state;
		return ctrl.subscribe((next) => (menuState = next));
	});
</script>

<Edytor {initial} plugins={[richTextPlugin(), mentions, ...plugins]} bind:editor aria-label="Mention demo" />

{#if menuState.open}
	<div class="cards" role="listbox" aria-label="People">
		{#each menuState.items as person, index (person.id)}
			<button
				type="button"
				class="card"
				data-selected={menuState.selectedIndex === index}
				onmousedown={(e) => e.preventDefault()}
				onclick={() => {
					const ctrl = editor && getTriggerController<MentionItem>(editor, '@');
					if (!ctrl) return;
					ctrl.move(index - ctrl.selectedIndex);
					ctrl.choose();
				}}
			>
				<strong>{person.label}</strong>
				{#if typeof person.description === 'string'}<small>{person.description}</small>{/if}
			</button>
		{/each}
	</div>
{/if}
