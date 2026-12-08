<script lang="ts">
	import { untrack } from 'svelte';
	import type { BlockId, Editor } from 'edytor';
	import { buttonVariants } from '$registry/ui/button/index.js';
	import { DEFAULT_CODE_LANGUAGES } from './LanguageMenu.svelte';
	import { words } from './words.svelte.js';

	const ghost = buttonVariants({ variant: 'ghost', size: 'xs' });

	/**
	 * Notion's code block header: language picker button (or plain label when
	 * readonly) and Copy button, wired to a v9 `Editor` and `blockId`.
	 */
	let {
		editor,
		blockId,
		language,
		editable,
		onOpenLanguages
	}: {
		editor: Editor;
		blockId: BlockId;
		language?: string;
		editable?: boolean;
		onOpenLanguages?: (trigger: HTMLElement) => void;
	} = $props();

	let currentLang = $state<string>(
		untrack(() => language ?? String(editor.doc.block(blockId)?.data?.language ?? ''))
	);
	let copied = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;

	$effect(() => {
		if (language !== undefined) {
			currentLang = language;
			return;
		}
		currentLang = String(editor.doc.block(blockId)?.data?.language ?? '');
		return editor.onChange((c) => {
			if (c.dirty.has(blockId)) {
				currentLang = String(editor.doc.block(blockId)?.data?.language ?? '');
			}
		});
	});

	$effect(() => () => clearTimeout(timer));

	const labels = $derived(words.code);
	const canEdit = $derived(editable ?? !editor.readonly);
	const displayLabel = $derived.by(() => {
		const raw = currentLang.trim().toLowerCase();
		const id = raw === 'js' ? 'javascript' : raw === 'ts' ? 'typescript' : raw || 'javascript';
		return DEFAULT_CODE_LANGUAGES.find((l) => l.id === id)?.label ?? (currentLang || 'Plain text');
	});

	const copy = async () => {
		const text = editor.doc.textOf(blockId);
		try {
			await navigator.clipboard?.writeText(text);
			copied = true;
			clearTimeout(timer);
			timer = setTimeout(() => (copied = false), 1500);
		} catch {
			// Ignore clipboard failures in restricted contexts
		}
	};
</script>

{#if canEdit}
	<button
		type="button"
		class={ghost}
		data-edytor-code-language
		aria-label="{labels.language}: {displayLabel}"
		onclick={(e) => onOpenLanguages?.(e.currentTarget as HTMLElement)}
		>{displayLabel}<svg aria-hidden="true" viewBox="0 0 10 10" width="10" height="10"
			><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.4" /></svg
		></button
	>
{:else}
	<span data-edytor-code-language>{displayLabel}</span>
{/if}
<button
	type="button"
	class={ghost}
	data-edytor-code-copy
	onmousedown={(e) => e.preventDefault()}
	onclick={(e) => {
		e.preventDefault();
		e.stopPropagation();
		void copy();
	}}>{copied ? labels.copied : labels.copy}</button
>

<style>
	button,
	span {
		font-size: 12px;
		line-height: 20px;
		color: var(--edytor-code-chrome-color, color-mix(in oklab, var(--foreground) 75%, transparent));
	}
	button[data-edytor-code-language] {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		margin: 0;
		padding: 0 4px 0 6px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		font-family: inherit;
		cursor: pointer;
	}
	button[data-edytor-code-language] svg {
		opacity: 0.7;
	}
	button[data-edytor-code-language]:hover,
	button[data-edytor-code-language]:global([aria-expanded='true']) {
		background: var(--edytor-code-chrome-hover, var(--accent));
	}
	button:focus-visible {
		outline: 2px solid var(--edytor-code-accent, var(--primary));
		outline-offset: 1px;
	}
	span[data-edytor-code-language] {
		padding: 0 6px;
	}
	[data-edytor-code-copy] {
		padding: 0 6px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		font-family: inherit;
		cursor: pointer;
		opacity: 0;
		transition: opacity 150ms ease;
	}
	:global([data-edytor-type='code']:hover) [data-edytor-code-copy],
	:global([data-edytor-type='code']:hover) [data-edytor-code-copy],
	[data-edytor-code-copy]:focus-visible {
		opacity: 1;
	}
	@media (hover: none) {
		[data-edytor-code-copy] {
			opacity: 1;
		}
	}
	[data-edytor-code-copy]:hover {
		background: var(--edytor-code-chrome-hover, var(--accent));
	}
</style>
