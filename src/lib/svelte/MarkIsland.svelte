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
</script>

{#snippet children()}<span style="display:contents" {@attach (el) => void el.replaceChildren(slot)}
	></span>{/snippet}
{@render snippet({ value, children })}
