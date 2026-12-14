<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { BlockRecord, Editor } from '../core/types.js';

	let {
		snippet,
		block,
		editor,
		value,
		slot,
		contentSlot,
		childrenSlot
	}: {
		snippet: Snippet<[Record<string, unknown>]>;
		block?: BlockRecord;
		editor?: Editor;
		value?: unknown;
		slot?: HTMLElement;
		contentSlot?: HTMLElement;
		childrenSlot?: HTMLElement;
	} = $props();

	const put = (target: HTMLElement) => (node: HTMLElement) => void node.replaceChildren(target);
</script>

{#snippet content()}<span style="display:contents" {@attach put(contentSlot!)}></span>{/snippet}
{#snippet children()}<span style="display:contents" {@attach put((childrenSlot ?? slot)!)}
	></span>{/snippet}
{@render snippet(contentSlot ? { block, editor, content, children } : { value, children })}
