<script lang="ts">
	import { getContext } from 'svelte';
	import type { Edytor } from '../edytor.svelte.js';
	import type { Suggestion } from '../session/suggestions.svelte.js';
	import {
		partsOf,
		previewCells,
		segmentDeltas,
		type Cell,
		type Segment
	} from '../surface/cells.js';
	import { jsonContentToItems } from '../utils/json.js';
	import { editorEnglish, labelsOf } from '../labels.js';
	import Block from './Block.svelte';
	import RenderText from './Text.svelte';
	import RenderInlineBlock from './InlineBlock.svelte';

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
	const ghostParts = $derived(
		blockId === undefined
			? []
			: partsOf(
					jsonContentToItems(suggestion.content[0]?.content ?? [], false, () => suggestion.id)
				)
	);
	const cell = $derived(blockId === undefined ? undefined : edytor.cells?.get(blockId));
	const transform = $derived(cell?.type ? edytor.definitionOf(cell.type).transformText : undefined);
	const ghost = (segment: Segment) =>
		segmentDeltas(
			{ id: blockId!, type: cell?.type ?? '', data: undefined } as Cell,
			segment,
			transform
		);
	const cancel = (event: Event) => event.preventDefault();
</script>

{#if blockId !== undefined}
	<span
		data-edytor-text-suggestion
		contenteditable="false"
		style="user-select: none; pointer-events: none"
		>{#each ghostParts as part, index (index)}{#if part.kind === 'text'}<RenderText
					text={undefined}
					deltas={ghost(part)}
					newline={part.text.endsWith('\n')}
				/>{:else if edytor.inlineBlocks.get(part.type)?.snippet}<RenderInlineBlock
					block={undefined}
					{part}
				/>{/if}{/each}</span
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
