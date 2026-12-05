<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		snippet,
		value,
		slot
	}: {
		snippet: Snippet<[{ value: unknown; children: Snippet }]>;
		value: unknown;
		slot: HTMLElement;
	} = $props();

	const attachSlot = (el: HTMLElement) => {
		el.replaceChildren(slot);
	};
</script>

{#snippet children()}<span style="display:contents" use:attachSlot></span>{/snippet}
{@render snippet({ value, children })}
