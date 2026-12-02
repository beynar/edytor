<script lang="ts">
	import { onMount } from 'svelte';
	import type { Edytor } from '$lib/edytor.svelte.js';
	import {
		getRenderedRemoteSelections,
		type RenderedRemoteSelection,
		type RemoteSelectionRect
	} from './remoteSelection.js';

	let { edytor }: { edytor: Edytor } = $props();
	let selections: RenderedRemoteSelection[] = $state([]);

	const box = (r: RemoteSelectionRect, color: string, width?: boolean) =>
		`left:${r.left}px;top:${r.top}px;${width ? `width:${r.width}px;` : ''}height:${r.height}px;--edytor-remote-color:${color}`;

	onMount(() => {
		const off = edytor.overlay.add((origin) => {
			const next = getRenderedRemoteSelections(edytor, origin);
			if (next.length || selections.length) return () => (selections = next);
		});
		edytor.awareness.on('change', edytor.overlay.invalidate);
		return () => {
			off();
			edytor.awareness.off('change', edytor.overlay.invalidate);
		};
	});
</script>

<div data-edytor-remote-presence contenteditable="false" aria-hidden="true">
	{#each selections as s (s.clientId)}
		{#each s.rects as r, i (`${i}:${r.left}:${r.top}:${r.width}:${r.height}`)}
			<span data-edytor-remote-selection data-client-id={s.clientId} style={box(r, s.color, true)}
			></span>
		{/each}
		<span
			data-edytor-remote-cursor
			data-edytor-remote-block={s.block ? '' : undefined}
			data-client-id={s.clientId}
			style={box(s.cursor, s.color)}
		>
			{#if s.label}<span data-edytor-remote-cursor-label>{s.label}</span>{/if}
		</span>
	{/each}
</div>

<style>
	[data-edytor-remote-presence] {
		left: 0;
		top: 0;
		pointer-events: none;
		position: absolute;
		z-index: 20;
	}
	[data-edytor-remote-selection] {
		position: absolute;
	}
	[data-edytor-remote-cursor] {
		position: absolute;
		width: 2px;
	}
	[data-edytor-remote-cursor-label] {
		left: 0;
		position: absolute;
		top: -1.6em;
		transform: translateX(-1px);
		white-space: nowrap;
	}
</style>
