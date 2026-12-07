<script lang="ts">
	import {
		Edytor,
		columnsPlugin,
		insertColumns,
		richTextPlugin,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
</script>

<div class="actions">
	<button type="button" onclick={() => editor && insertColumns(editor, 2)}>Insert 2 columns</button>
	<button type="button" onclick={() => editor && insertColumns(editor, 3)}>Insert 3 columns</button>
</div>

<div class="card-columns">
	<Edytor {initial} plugins={[richTextPlugin(), columnsPlugin(), ...plugins]} bind:editor aria-label="Columns demo" />
</div>

<style>
	.card-columns :global([data-edytor-column]) {
		padding: 12px 14px;
		border: 1px solid #e3e0d8;
		border-top: 3px solid #d9822b;
		border-radius: 10px;
		background: #fffaf2;
	}
</style>
