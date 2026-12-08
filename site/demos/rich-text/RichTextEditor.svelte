<script lang="ts">
	import {
		Edytor,
		richTextPlugin,
		toggleTodo,
		type BlockRecord,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';
	import type { Snippet } from 'svelte';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();

	type TodoProps = { block: BlockRecord; editor: Editor; content: Snippet; children: Snippet };
</script>

{#snippet todoBlock({ block, editor, content, children }: TodoProps)}
	<div class="custom-todo" data-done={Boolean(block.data.checked)}>
		<button
			type="button"
			class="check"
			contenteditable="false"
			aria-label="Toggle todo"
			onclick={() => toggleTodo(editor, block.id)}
		>
			{block.data.checked ? '✓' : ''}
		</button>
		<div class="todo-body">{@render content()}</div>
		<div class="todo-children">{@render children()}</div>
	</div>
{/snippet}

<Edytor
	{initial}
	plugins={[richTextPlugin(), ...plugins]}
	blocks={{ todo: { snippet: todoBlock } }}
	aria-label="Rich text demo"
/>

<style>
	.custom-todo {
		display: grid;
		grid-template-columns: 22px minmax(0, 1fr);
		gap: 6px;
		align-items: start;
	}
	.todo-children {
		grid-column: 2;
	}
	.check {
		width: 18px;
		height: 18px;
		padding: 0;
		border: 2px solid #a8a5a0;
		border-radius: 50%;
		background: #fff;
		color: #fff;
		font: 700 11px/14px system-ui, sans-serif;
		cursor: pointer;
	}
	.custom-todo[data-done='true'] .check {
		border-color: #1a7f4b;
		background: #1a7f4b;
	}
</style>
