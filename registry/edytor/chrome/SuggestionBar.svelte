<script lang="ts">
	import { Button } from '$registry/ui/button/index.js';
	import { words } from './words.svelte.js';

	export type BarController = {
		accept(id: string): boolean;
		reject(id: string): boolean;
		canAccept?(id?: string): boolean;
		canReject?(id?: string): boolean;
	};

	export type BarSuggestion = {
		readonly id: string;
		readonly mode?: 'local' | 'tracked';
		readonly author?: {
			readonly id: string;
			readonly name?: string;
			readonly color?: string;
		};
		readonly streaming?: boolean;
		readonly label?: string;
		readonly meta?: Record<string, unknown>;
		readonly canAccept?: boolean;
		readonly canReject?: boolean;
	};

	/**
	 * Notion AI / review bar under a suggestion, wired to `edytor/review`'s headless
	 * `ReviewController` (or any compatible `BarController`).
	 */
	let {
		controller,
		suggestion,
		readonly = false,
		onRetry
	}: {
		controller: BarController;
		suggestion: BarSuggestion;
		readonly?: boolean;
		onRetry?: () => void;
	} = $props();

	const labels = $derived(words.suggestions);
	const keep = (event: MouseEvent) => event.preventDefault();
	const isMac =
		typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');
	const isTracked = $derived(suggestion.mode !== 'local');
	const metaLabel = $derived(
		suggestion.label ??
			(typeof suggestion.meta?.label === 'string' ? suggestion.meta.label : undefined)
	);
	const authorName = $derived(
		suggestion.author
			? labels.author(suggestion.author.name || suggestion.author.id, undefined)
			: undefined
	);
	const allowAccept = $derived(
		!readonly && (suggestion.canAccept ?? controller.canAccept?.(suggestion.id) ?? true)
	);
	const allowReject = $derived(
		!readonly && (suggestion.canReject ?? controller.canReject?.(suggestion.id) ?? true)
	);
</script>

<div data-suggestion-bar>
	<span data-edytor-suggestion-label style:--edytor-range-color={suggestion.author?.color}
		>{suggestion.streaming
			? labels.writing(metaLabel)
			: isTracked && authorName
				? authorName
				: (metaLabel ?? labels.suggestion)}</span
	>
	{#if allowAccept}
		<Button
			variant="ghost"
			data-edytor-suggestion-accept
			onmousedown={keep}
			onclick={() => controller.accept(suggestion.id)}
			>{labels.accept}
			{#if !isTracked}<kbd>{isMac ? '⌘↵' : `${labels.ctrl}+↵`}</kbd>{/if}</Button
		>
	{/if}
	{#if allowReject}
		<Button
			variant="ghost"
			data-edytor-suggestion-reject={isTracked ? '' : undefined}
			data-edytor-suggestion-discard={isTracked ? undefined : ''}
			onmousedown={keep}
			onclick={() => controller.reject(suggestion.id)}
			>{isTracked ? labels.reject : labels.discard}
			{#if !isTracked}<kbd>{labels.escape}</kbd>{/if}</Button
		>
	{/if}
	{#if !allowAccept && !allowReject}
		<span data-edytor-suggestion-pending>{labels.pending}</span>
	{/if}
	{#if onRetry && !readonly}
		<Button variant="ghost" data-edytor-suggestion-retry onmousedown={keep} onclick={onRetry}
			>{labels.retry}</Button
		>
	{/if}
</div>

<style>
	[data-suggestion-bar] {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px;
		border-radius: 8px;
		background: var(--edytor-suggestion-bar-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--accent),
			0 3px 6px var(--border),
			0 9px 24px var(--border);
		font-size: 13px;
		line-height: 1.2;
		white-space: nowrap;
		user-select: none;
	}
	[data-edytor-suggestion-label] {
		padding: 0 6px;
		color: var(--edytor-range-color, var(--edytor-suggestion-accent, var(--primary)));
		font-weight: 500;
	}
	[data-edytor-suggestion-pending] {
		padding: 0 6px;
		color: var(--muted-foreground);
	}
	[data-suggestion-bar] :global(button) {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		height: 26px;
		padding: 0 8px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
	}
	[data-suggestion-bar] :global(button:hover) {
		background: var(--accent);
	}
	kbd {
		color: var(--muted-foreground);
		font: inherit;
		font-size: 11px;
	}
</style>
