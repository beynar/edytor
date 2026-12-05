<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { setEquationTex, type BlockId, type Editor } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Textarea } from '$registry/ui/textarea/index.js';
	import { float } from './float.js';
	import { words } from './words.svelte.js';

	/**
	 * Notion's equation editor panel, wired to v9's `setEquationTex` (or a custom
	 * `onChange` callback for inline equations).
	 */
	let {
		editor,
		blockId,
		expression = $bindable(''),
		display = true,
		error = null,
		anchor = null,
		onChange,
		onClose
	}: {
		editor?: Editor;
		blockId?: BlockId;
		expression?: string;
		display?: boolean;
		error?: string | null;
		anchor?: Element | VirtualElement | null;
		onChange?: (tex: string) => void;
		onClose?: () => void;
	} = $props();

	const labels = $derived(words.equation);

	const update = (next: string) => {
		expression = next;
		if (onChange) onChange(next);
		else if (editor && blockId) setEquationTex(editor, blockId, next);
	};

	const onkeydown = (event: KeyboardEvent) => {
		if (
			event.key === 'Escape' ||
			(event.key === 'Enter' && (!display || event.metaKey || event.ctrlKey))
		) {
			event.preventDefault();
			onClose?.();
		}
	};
</script>

<div
	data-edytor-equation-editor
	role="dialog"
	aria-label={labels.editor}
	{@attach anchor
		? float(() => anchor, {
				placement: display ? 'bottom' : 'bottom-start',
				gap: 6
			})
		: () => {}}
>
	<div data-edytor-equation-editor-row>
		<Textarea
			aria-label={labels.editor}
			placeholder={labels.placeholder}
			rows={display ? 3 : 1}
			spellcheck="false"
			autocomplete="off"
			autocapitalize="off"
			value={expression}
			oninput={(event) => update(event.currentTarget.value)}
			{onkeydown}
			{@attach (node) => node.focus({ preventScroll: true })}
		></Textarea>
		<Button
			variant="ghost"
			data-edytor-equation-done
			onmousedown={(event) => event.preventDefault()}
			onclick={() => onClose?.()}>{labels.done} <span aria-hidden="true">↵</span></Button
		>
	</div>
	{#if error}
		<div data-edytor-equation-editor-error role="status">{error}</div>
	{/if}
</div>

<style>
	[data-edytor-equation-editor] {
		z-index: 45;
		box-sizing: border-box;
		width: 400px;
		max-width: calc(100vw - 32px);
		padding: 8px;
		border-radius: 8px;
		background: var(--edytor-equation-editor-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--accent),
			0 3px 6px var(--border),
			0 9px 24px var(--border);
		font-size: 14px;
	}

	[data-edytor-equation-editor-row] {
		display: flex;
		gap: 8px;
		align-items: flex-start;
	}

	[data-edytor-equation-editor] :global(textarea) {
		flex: 1;
		box-sizing: border-box;
		min-height: 32px;
		padding: 6px 8px;
		border: 0;
		border-radius: 4px;
		background: var(--muted);
		box-shadow: inset 0 0 0 1px var(--border);
		font:
			13px/1.5 ui-monospace,
			SFMono-Regular,
			Menlo,
			monospace;
		outline: 0;
		resize: vertical;
	}

	[data-edytor-equation-editor] :global([data-edytor-equation-done]) {
		flex: none;
		height: 32px;
		padding: 0 12px;
		border: 0;
		border-radius: 4px;
		background: var(--primary);
		color: var(--primary-foreground);
		font: inherit;
		font-weight: 500;
		cursor: pointer;
	}

	[data-edytor-equation-editor-error] {
		margin-top: 6px;
		color: var(--destructive);
		font-size: 12px;
	}
</style>
