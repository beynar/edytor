<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { BlockRecord, Editor } from '../core/types.js';

	let {
		snippet,
		block,
		editor,
		contentSlot,
		childrenSlot
	}: {
		snippet: Snippet<[{ block: BlockRecord; editor: Editor; content: Snippet; children: Snippet }]>;
		block: BlockRecord;
		editor: Editor;
		contentSlot: HTMLElement;
		childrenSlot: HTMLElement;
	} = $props();

	const attach = (node: HTMLElement, target: HTMLElement) => {
		node.replaceChildren(target);
	};
</script>

{#snippet content()}<span style="display:contents" use:attach={contentSlot}></span>{/snippet}
{#snippet children()}<span style="display:contents" use:attach={childrenSlot}></span>{/snippet}
{@render snippet({ block, editor, content, children })}
