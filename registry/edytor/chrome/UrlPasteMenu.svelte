<script module lang="ts">
	export type UrlPasteOption = {
		readonly id: string;
		readonly icon?: string;
		readonly label?: string;
		readonly run: () => void;
	};
</script>

<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { Button } from '$registry/ui/button/index.js';
	import { float } from './float.js';
	import { keepFocus } from './keepFocus.js';
	import { words } from './words.svelte.js';

	/** The floating menu opened when pasting a URL (Link / Embed / Bookmark). */
	let {
		options,
		anchor = null,
		onClose
	}: {
		options: readonly UrlPasteOption[];
		anchor?: Element | VirtualElement | null;
		onClose?: () => void;
	} = $props();

	let selectedIndex = $state(0);

	$effect(() => {
		if (selectedIndex >= options.length) selectedIndex = Math.max(0, options.length - 1);
	});

	const pick = (option: UrlPasteOption) => {
		option.run();
		onClose?.();
	};

	const onkeydown = (event: KeyboardEvent) => {
		if (!options.length) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			selectedIndex = (selectedIndex + 1) % options.length;
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			event.stopPropagation();
			selectedIndex = (selectedIndex - 1 + options.length) % options.length;
		} else if (event.key === 'Enter') {
			event.preventDefault();
			event.stopPropagation();
			const opt = options[selectedIndex];
			if (opt) pick(opt);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			onClose?.();
		}
	};
	$effect(() => {
		if (!options.length || typeof window === 'undefined') return;
		window.addEventListener('keydown', onkeydown, true);
		return () => window.removeEventListener('keydown', onkeydown, true);
	});
</script>

{#if options.length > 0}
	<div
		class="url-paste-menu"
		data-edytor-url-paste-menu
		role="listbox"
		aria-label={words.urlPaste.menu}
		tabindex="-1"
		onmousedown={keepFocus}
		{@attach anchor ? float(() => anchor, { gap: 4 }) : () => {}}
	>
		{#each options as option, index (option.id)}
			<Button
				variant="ghost"
				role="option"
				aria-selected={selectedIndex === index}
				class="url-paste-option"
				data-selected={selectedIndex === index}
				data-edytor-url-paste-option={option.id}
				onmousemove={() => (selectedIndex = index)}
				onclick={() => pick(option)}
				>{#if option.icon}<span aria-hidden="true">{option.icon}</span>{/if}{option.label ??
					words.urlPaste[option.id] ??
					option.id}</Button
			>
		{/each}
	</div>
{/if}

<style>
	.url-paste-menu {
		z-index: 45;
		display: flex;
		flex-direction: column;
		min-width: 200px;
		padding: 4px;
		border-radius: 10px;
		background: var(--popover);
		color: var(--popover-foreground);
		box-shadow:
			0 14px 28px -6px rgba(0, 0, 0, 0.1),
			0 2px 4px -1px rgba(0, 0, 0, 0.06),
			0 0 0 1px var(--border);
		font-size: 14px;
		line-height: 20px;
		font-family:
			ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI Variable Display',
			'Segoe UI',
			Helvetica,
			Arial,
			sans-serif;
	}
	.url-paste-menu :global(.url-paste-option) {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 28px;
		padding: 0 8px;
		border-radius: 6px;
		color: inherit;
		font: inherit;
		text-align: left;
		white-space: nowrap;
		cursor: pointer;
	}
	.url-paste-menu :global(.url-paste-option span) {
		display: grid;
		place-items: center;
		width: 20px;
	}
	.url-paste-menu :global(.url-paste-option[data-selected='true']) {
		background: var(--border);
	}
</style>
