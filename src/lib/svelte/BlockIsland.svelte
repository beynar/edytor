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

	const put = (target: HTMLElement) => (node: HTMLElement) => void node.replaceChildren(target);
</script>

{#snippet content()}<span style="display:contents" {@attach put(contentSlot)}></span>{/snippet}
{#snippet children()}<span style="display:contents" {@attach put(childrenSlot)}></span>{/snippet}
{@render snippet({ block, editor, content, children })}
