<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { CALLOUT_ICONS, setBlockData, type BlockId, type Editor } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { float } from './float.js';
	import { words } from './words.svelte.js';

	/** Notion's callout icon picker, wired to v9's `CALLOUT_ICONS` and `setBlockData`. */
	let {
		editor,
		blockId,
		current = '',
		icons = CALLOUT_ICONS,
		columns = 6,
		anchor = null,
		onClose
	}: {
		editor: Editor;
		blockId: BlockId;
		current?: string;
		icons?: readonly string[];
		columns?: number;
		anchor?: Element | VirtualElement | null;
		onClose?: () => void;
	} = $props();

	let selectedIndex = $state(0);
	const total = $derived(icons.length + 1);

	const pick = (index: number) => {
		const icon = index < icons.length ? icons[index]! : '';
		setBlockData(editor, blockId, { icon });
		onClose?.();
	};

	const onkeydown = (event: KeyboardEvent) => {
		if (event.key === 'ArrowRight') {
			event.preventDefault();
			selectedIndex = (selectedIndex + 1) % total;
		} else if (event.key === 'ArrowLeft') {
			event.preventDefault();
			selectedIndex = (selectedIndex - 1 + total) % total;
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			selectedIndex = Math.min(total - 1, selectedIndex + columns);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			selectedIndex = Math.max(0, selectedIndex - columns);
		} else if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			pick(selectedIndex);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			onClose?.();
		}
	};
</script>

<div
	class="callout-icons"
	role="listbox"
	tabindex="-1"
	aria-label={words.calloutIcons.picker}
	{onkeydown}
	{@attach (node) => node.focus({ preventScroll: true })}
	{@attach anchor ? float(() => anchor, { gap: 4 }) : () => {}}
>
	<div class="callout-icons-grid" role="none" style:--callout-icon-columns={columns}>
		{#each icons as icon, index (index)}
			<Button
				variant="ghost"
				role="option"
				aria-selected={selectedIndex === index}
				data-edytor-callout-icon-choice
				data-selected={selectedIndex === index}
				data-current={icon === current}
				onmouseenter={() => (selectedIndex = index)}
				onclick={() => pick(index)}>{icon}</Button
			>
		{/each}
	</div>
	<Button
		variant="ghost"
		role="option"
		aria-selected={selectedIndex === icons.length}
		class="callout-icons-remove"
		data-edytor-callout-icon-remove
		data-selected={selectedIndex === icons.length}
		onmouseenter={() => (selectedIndex = icons.length)}
		onclick={() => pick(icons.length)}>{words.calloutIcons.remove}</Button
	>
</div>

<style>
	.callout-icons {
		z-index: 45;
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 6px;
		border-radius: 10px;
		background: var(--popover);
		color: var(--popover-foreground);
		box-shadow:
			0 14px 28px -6px rgba(0, 0, 0, 0.1),
			0 2px 4px -1px rgba(0, 0, 0, 0.06),
			0 0 0 1px var(--border);
		font-family:
			ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI Variable Display',
			'Segoe UI',
			Helvetica,
			Arial,
			sans-serif;
		font-size: 14px;
		line-height: 20px;
		outline: 0;
	}
	.callout-icons-grid {
		display: grid;
		grid-template-columns: repeat(var(--callout-icon-columns), 32px);
		gap: 2px;
	}
	.callout-icons :global(button) {
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
	}
	.callout-icons-grid :global(button) {
		width: 32px;
		height: 32px;
		padding: 0;
		font-size: 20px;
		line-height: 32px;
	}
	.callout-icons :global(button[data-selected='true']) {
		background: var(--accent);
	}
	.callout-icons :global(button[data-current='true']) {
		box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--ring) 57%, transparent);
	}
	.callout-icons :global(.callout-icons-remove) {
		padding: 4px 8px;
		text-align: start;
		color: var(--muted-foreground);
	}
</style>
