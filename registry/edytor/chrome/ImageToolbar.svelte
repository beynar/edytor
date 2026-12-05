<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import { setBlockData, type BlockId, type Editor } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Input } from '$registry/ui/input/index.js';
	import { float } from './float.js';
	import { alignIcons, altIcon } from './icons.js';
	import { keepFocus } from './keepFocus.js';
	import { words } from './words.svelte.js';

	/** Notion's image toolbar (alignment and alt text) wired to a v9 `Editor` and `blockId`. */
	let {
		editor,
		blockId,
		anchor = null
	}: {
		editor: Editor;
		blockId: BlockId;
		anchor?: Element | VirtualElement | null;
	} = $props();

	let align = $state<'left' | 'center' | 'right'>('center');
	let alt = $state('');
	let editingAlt = $state(false);
	let toolbarEl = $state<HTMLElement>();

	$effect(() => {
		if (!editingAlt || typeof document === 'undefined') return;
		const onDocDown = (e: PointerEvent) => {
			if (!(e.target instanceof Node)) return;
			if (toolbarEl?.contains(e.target)) return;
			editingAlt = false;
		};
		document.addEventListener('pointerdown', onDocDown, true);
		return () => document.removeEventListener('pointerdown', onDocDown, true);
	});

	const readBlock = () => {
		const data = editor.doc.block(blockId)?.data;
		const rawAlign = data?.align;
		align = rawAlign === 'left' || rawAlign === 'right' ? rawAlign : 'center';
		alt = typeof data?.alt === 'string' ? data.alt : '';
	};

	$effect(() => {
		readBlock();
		return editor.onChange(readBlock);
	});

	const labels = $derived(words.image);
	const buttons = $derived([
		{ align: 'left' as const, label: labels.alignLeft, icon: alignIcons.left },
		{ align: 'center' as const, label: labels.alignCenter, icon: alignIcons.center },
		{ align: 'right' as const, label: labels.alignRight, icon: alignIcons.right },
		{ align: undefined, label: labels.alt, icon: altIcon }
	]);

	const setAlign = (next: 'left' | 'center' | 'right') => {
		align = next;
		setBlockData(editor, blockId, { align: next });
	};

	const setAlt = (next: string) => {
		alt = next;
		setBlockData(editor, blockId, { alt: next });
	};
</script>

<div
	bind:this={toolbarEl}
	data-image-toolbar
	role="toolbar"
	tabindex="-1"
	aria-label={labels.toolbar}
	onmousedown={keepFocus}
	{@attach anchor
		? float(() => anchor, {
				placement: 'top-end',
				gap: ({ rects }) => ({ mainAxis: -rects.floating.height - 6, crossAxis: -6 })
			})
		: () => {}}
>
	{#each buttons as btn (btn.icon)}
		<Button
			variant="ghost"
			data-edytor-image-align={btn.align}
			data-edytor-image-alt-toggle={btn.align ? undefined : ''}
			aria-label={btn.label}
			title={btn.label}
			aria-pressed={btn.align ? align === btn.align : undefined}
			aria-expanded={btn.align ? undefined : editingAlt}
			onclick={() => (btn.align ? setAlign(btn.align) : (editingAlt = !editingAlt))}
			><span aria-hidden="true" style:mask-image={btn.icon}></span></Button
		>
	{/each}
	{#if editingAlt}
		<div data-edytor-image-alt-panel>
			<Input
				data-edytor-image-alt
				aria-label={labels.alt}
				placeholder={labels.altPlaceholder}
				value={alt}
				oninput={(event) => setAlt(event.currentTarget.value)}
				onkeydown={(event) => {
					if (event.key === 'Escape' || event.key === 'Enter') {
						event.preventDefault();
						editingAlt = false;
					}
				}}
				{@attach (node) => node.focus({ preventScroll: true })}
			/>
		</div>
	{/if}
</div>

<style>
	[data-image-toolbar] {
		z-index: 40;
		position: relative;
		display: flex;
		gap: 2px;
		width: max-content;
		margin-left: auto;
		padding: 2px;
		border-radius: 6px;
		background: var(--edytor-image-toolbar-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--accent),
			0 3px 6px var(--border);
		font-size: 13px;
	}

	[data-image-toolbar] :global(button) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 26px;
		height: 26px;
		padding: 0;
		border: 0;
		border-radius: 4px;
		background: transparent;
		color: var(--muted-foreground);
		cursor: pointer;
	}

	[data-image-toolbar] :global(button:hover),
	[data-image-toolbar] :global(button[aria-pressed='true']),
	[data-image-toolbar] :global(button[aria-expanded='true']) {
		background: var(--accent);
		color: var(--popover-foreground);
	}

	[data-image-toolbar] :global(button span) {
		width: 18px;
		height: 18px;
		background: currentColor;
		mask-size: contain;
		mask-repeat: no-repeat;
	}

	[data-edytor-image-alt-panel] {
		position: absolute;
		top: 34px;
		right: 0;
		width: 240px;
		padding: 4px;
		border-radius: 6px;
		background: var(--edytor-image-toolbar-background, var(--popover));
		box-shadow:
			0 0 0 1px var(--accent),
			0 3px 6px var(--border);
	}

	[data-image-toolbar] :global([data-edytor-image-alt]) {
		box-sizing: border-box;
		width: 100%;
		height: 28px;
		padding: 0 8px;
		border: 0;
		border-radius: 4px;
		background: var(--muted);
		box-shadow: inset 0 0 0 1px var(--border);
		font: inherit;
		outline: 0;
	}
</style>
