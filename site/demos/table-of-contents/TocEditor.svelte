<script lang="ts">
	import {
		Edytor,
		createTocController,
		richTextPlugin,
		tocPlugin,
		type Editor,
		type JsonDoc,
		type Plugin,
		type TocController,
		type TocEntry
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let ctrl = $state.raw<TocController | undefined>();
	let entries = $state<readonly TocEntry[]>([]);

	$effect(() => {
		if (!editor) return;
		const toc = createTocController(editor);
		ctrl = toc;
		entries = toc.entries();
		const off = toc.subscribe((next) => (entries = next));
		return () => {
			off();
			toc.destroy();
			ctrl = undefined;
		};
	});
</script>

<div class="layout">
	<aside class="outline" aria-label="Outline">
		{#if entries.length}
			{#each entries as heading (heading.id)}
				<button
					type="button"
					class="entry"
					style:margin-inline-start="{(heading.level - 1) * 14}px"
					onclick={() => ctrl?.jumpTo(heading.id)}
				>
					<span class="level">H{heading.level}</span>
					{heading.text || 'Untitled'}
				</button>
			{/each}
		{:else}
			<p class="none">Add headings to populate the outline.</p>
		{/if}
	</aside>

	<Edytor {initial} plugins={[richTextPlugin(), tocPlugin(), ...plugins]} bind:editor aria-label="TOC demo" />
</div>

<style>
	.layout {
		display: grid;
		grid-template-columns: 200px minmax(0, 1fr);
		gap: 16px;
	}
	.entry {
		display: flex;
		align-items: baseline;
		gap: 6px;
		border: 0;
		background: transparent;
		font: inherit;
		font-size: 13px;
		cursor: pointer;
	}
	.level {
		font: 600 10px/1 ui-monospace, monospace;
		color: #8b8883;
	}
</style>
