<script lang="ts">
	/** Notion's rubber-band marquee selection rectangle. */
	let {
		rect = null,
		adding = false
	}: {
		rect?: { left: number; top: number; width: number; height: number } | null;
		adding?: boolean;
	} = $props();
</script>

{#if rect}
	<div
		class="marquee"
		data-edytor-marquee
		data-adding={adding ? 'true' : undefined}
		style:left="{rect.left}px"
		style:top="{rect.top}px"
		style:width="{rect.width}px"
		style:height="{rect.height}px"
	></div>
{/if}

<style>
	.marquee {
		position: absolute;
		box-sizing: border-box;
		pointer-events: none;
		background: var(--edytor-marquee-background, color-mix(in oklab, var(--ring) 14%, transparent));
		border: var(
			--edytor-marquee-border,
			1px solid color-mix(in oklab, var(--ring) 40%, transparent)
		);
		border-radius: var(--edytor-marquee-radius, 2px);
	}
</style>
