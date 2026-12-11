<script lang="ts">
	import { BROWSER } from 'esm-env';
	import type { StaticNode } from '../ssr/tree.js';
	import SsrNodes from './SsrNodes.svelte';

	let { nodes }: { nodes: readonly StaticNode[] } = $props();
</script>

{#if !BROWSER}
	{#each nodes as node, i (i)}
		{#if typeof node === 'string'}{node}{:else if node.children?.length}<svelte:element
				this={node.tag}
				{...node.attrs}><SsrNodes nodes={node.children} /></svelte:element
			>{:else}<svelte:element this={node.tag} {...node.attrs} />{/if}
	{/each}
{/if}
