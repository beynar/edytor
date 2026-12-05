<script lang="ts">
	import { untrack } from 'svelte';
	import type { CommentsController, CommentsState } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { words } from './words.svelte.js';

	/** Notion's top of the comments margin: toggle showing resolved threads. */
	let {
		controller,
		showResolved = $bindable(false)
	}: {
		controller: CommentsController;
		showResolved?: boolean;
	} = $props();

	let ctrlState = $state<CommentsState>(untrack(() => controller.state));

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			ctrlState = next;
		});
	});

	const resolvedCount = $derived(ctrlState.threads.filter((t) => t.resolved).length);
</script>

{#if resolvedCount > 0}
	<Button
		variant="ghost"
		data-edytor-comments-toggle
		aria-pressed={showResolved}
		onclick={() => (showResolved = !showResolved)}
		>{showResolved
			? words.comments.hideResolved
			: words.comments.showResolved(resolvedCount)}</Button
	>
{/if}

<style>
	:global([data-edytor-comments-toggle]) {
		border: 0;
		border-radius: 6px;
		padding: 2px 8px;
		background: transparent;
		color: var(--muted-foreground);
		font:
			13px/1.45 ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI',
			Helvetica,
			sans-serif;
		cursor: pointer;
	}
	:global([data-edytor-comments-toggle]:hover) {
		background: var(--accent);
	}
</style>
