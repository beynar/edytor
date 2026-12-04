<script lang="ts">
	import { getContext } from 'svelte';
	import type { Edytor } from '../edytor.svelte.js';
	import type { Suggestion } from '../session/suggestions.svelte.js';
	import { previewCells } from '../surface/cells.js';
	import { jsonContentToItems } from '../utils/json.js';
	import { editorEnglish, labelsOf } from '../labels.js';
	import Block from './Block.svelte';
	import Content from './Content.svelte';

	let { suggestion, blockId }: { suggestion: Suggestion; blockId?: string } = $props();

	const edytor = getContext<Edytor>('edytor');
	const cells = $derived(
		blockId !== undefined
			? []
			: previewCells(
					'end' in suggestion.at ? suggestion.content.slice(1) : suggestion.content,
					suggestion.id
				)
	);
	const ghostRuns = $derived(
		blockId === undefined
			? undefined
			: jsonContentToItems(suggestion.content[0]?.content ?? [], false, () => suggestion.id)
	);
	const cancel = (event: Event) => event.preventDefault();
</script>

{#if blockId !== undefined}
	<span
		data-edytor-text-suggestion
		contenteditable="false"
		style="user-select: none; pointer-events: none"
		><Content id={blockId} preview={ghostRuns} transformPreview /></span
	>
{:else}
	<div
		data-edytor-suggestion={suggestion.id}
		data-status={suggestion.status}
		contenteditable="false"
		aria-label={suggestion.label ?? labelsOf(edytor, 'editor', editorEnglish).suggestion}
		role="group"
		use:edytor.surface.own={suggestion.id}
		onmousedown={cancel}
	>
		{#each cells as cell (cell.id)}<Block kid={cell} />{/each}
	</div>
{/if}

<style>
	[data-edytor-suggestion] {
		user-select: none;
		-webkit-user-select: none;
	}
	/* The content is shown, not used: no link, box or button inside answers a pointer. */
	[data-edytor-suggestion] > :global(*) {
		pointer-events: none;
	}
</style>
