<script lang="ts">
	import { Edytor, attachMarquee, richTextPlugin, type Editor, type JsonDoc, type Plugin } from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let pageEl = $state.raw<HTMLDivElement | undefined>();
	let selectedCount = $state(0);

	$effect(() => {
		if (!editor || !pageEl) return;
		const host = pageEl.querySelector('[data-edytor]') as HTMLElement | null;
		const offSel = editor.onSelection((sel) => {
			selectedCount = sel?.kind === 'blocks' ? sel.ids.length : 0;
		});
		const marquee = host ? attachMarquee(editor, host, { container: pageEl, threshold: 6 }) : null;
		return () => {
			offSel();
			marquee?.destroy();
		};
	});
</script>

{#if selectedCount > 0}
	<p class="status">{selectedCount} {selectedCount === 1 ? 'block' : 'blocks'} selected</p>
{/if}

<div class="surface" bind:this={pageEl}>
	<Edytor {initial} plugins={[richTextPlugin(), ...plugins]} bind:editor aria-label="Marquee demo" />
</div>

<style>
	.surface {
		padding: 24px 64px;
	}
	.surface :global([data-edytor-marquee]) {
		border: 1.5px dashed #7c5cdc !important;
		background: rgb(124 92 220 / 0.1) !important;
		border-radius: 6px !important;
	}
</style>
