<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { Button } from '$registry/ui/button/index.js';
	import { float } from './float.js';
	import { linkIcon } from './icons.js';
	import { keepFocus } from './keepFocus.js';
	import { words } from './words.svelte.js';

	/** Notion's floating card under a hovered link: URL with Open, Edit and Remove. */
	let {
		href,
		anchor = null,
		onOpen,
		onEdit,
		onRemove
	}: {
		href: string;
		anchor?: Element | VirtualElement | null;
		onOpen?: () => void;
		onEdit?: () => void;
		onRemove?: () => void;
	} = $props();

	const labels = $derived(words.toolbar);

	const openLink = () => {
		if (onOpen) {
			onOpen();
			return;
		}
		if (typeof window !== 'undefined' && href) {
			window.open(href, '_blank', 'noopener,noreferrer');
		}
	};
</script>

<div
	class="link-card"
	data-testid="link-card"
	data-edytor-link-card
	role="toolbar"
	aria-label={labels.card}
	tabindex="-1"
	onmousedown={keepFocus}
	{@attach float(() => anchor, { gap: 4 })}
>
	<span class="link-card-url" style:--link-card-icon={linkIcon} title={href}>{href}</span>
	<Button variant="ghost" data-testid="link-card-open" title={labels.openLink} onclick={openLink}
		>{labels.open}</Button
	>
	{#if onEdit}
		<Button variant="ghost" data-testid="link-card-edit" title={labels.editLink} onclick={onEdit}
			>{labels.edit}</Button
		>
	{/if}
	{#if onRemove}
		<Button
			variant="ghost"
			data-testid="link-card-remove"
			title={labels.removeLink}
			onclick={onRemove}>{labels.remove}</Button
		>
	{/if}
</div>

<style>
	.link-card {
		z-index: 40;
		display: flex;
		align-items: center;
		gap: 2px;
		box-sizing: border-box;
		max-width: 420px;
		height: 36px;
		padding: 0 4px 0 8px;
		border-radius: 10px;
		background: var(--popover);
		box-shadow:
			0 14px 28px -6px rgba(0, 0, 0, 0.1),
			0 2px 4px -1px rgba(0, 0, 0, 0.06),
			0 0 0 1px var(--border);
		color: var(--popover-foreground);
		font-family:
			ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI Variable Display',
			'Segoe UI',
			Helvetica,
			Arial,
			sans-serif;
		font-size: 13px;
		line-height: 20px;
		white-space: nowrap;
		animation: link-card-in 120ms cubic-bezier(0.2, 0, 0, 1);
	}
	@keyframes link-card-in {
		from {
			opacity: 0;
			transform: translateY(-2px);
		}
	}
	.link-card-url {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		margin-right: 4px;
		overflow: hidden;
		color: var(--muted-foreground);
		text-overflow: ellipsis;
	}
	.link-card-url::before {
		content: '';
		flex: none;
		width: 16px;
		height: 16px;
		background: currentColor;
		-webkit-mask: var(--link-card-icon) center / 16px no-repeat;
		mask: var(--link-card-icon) center / 16px no-repeat;
	}
	.link-card :global(button) {
		flex: none;
		height: 28px;
		padding: 0 8px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
		transition: background-color 80ms ease;
	}
	.link-card :global(button:hover) {
		background: var(--accent);
	}
</style>
