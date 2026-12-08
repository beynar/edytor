<script lang="ts">
	import { untrack } from 'svelte';
	import type { VirtualElement } from '@floating-ui/dom';
	import { setMark, type Editor, type ToolbarController, type ToolbarState } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Input } from '$registry/ui/input/index.js';
	import { caretAnchor, float, virtualAnchor } from './float.js';
	import { iconOf, linkIcon } from './icons.js';
	import { keepFocus } from './keepFocus.js';
	import { PALETTE } from './palette.js';
	import { css } from './ui.js';
	import { words } from './words.svelte.js';

	/** Notion's selection toolbar, wired to v9's headless `ToolbarController`. */
	let {
		controller,
		editor,
		host = null,
		anchor,
		onComment
	}: {
		controller: ToolbarController;
		editor: Editor;
		host?: HTMLElement | null;
		anchor?: Element | VirtualElement | null;
		onComment?: () => void;
	} = $props();

	type Panel = 'turn' | 'link' | 'color' | null;

	const TURN_KINDS = [
		{ id: 'paragraph', label: 'Text', type: 'paragraph' },
		{ id: 'heading1', label: 'Heading 1', type: 'heading', data: { level: 1 } },
		{ id: 'heading2', label: 'Heading 2', type: 'heading', data: { level: 2 } },
		{ id: 'heading3', label: 'Heading 3', type: 'heading', data: { level: 3 } },
		{ id: 'bullet', label: 'Bulleted list', type: 'bullet' },
		{ id: 'ordered', label: 'Numbered list', type: 'ordered' },
		{ id: 'todo', label: 'To-do list', type: 'todo', data: { checked: false } },
		{ id: 'toggle', label: 'Toggle list', type: 'toggle', data: { open: true } },
		{ id: 'quote', label: 'Quote', type: 'quote' },
		{ id: 'callout', label: 'Callout', type: 'callout', data: { icon: '💡' } },
		{ id: 'code', label: 'Code', type: 'code', data: { language: '' } }
	] as const;

	const MARKS = [
		{ mark: 'bold', label: 'Bold', icon: 'B' },
		{ mark: 'italic', label: 'Italic', icon: 'I' },
		{ mark: 'underline', label: 'Underline', icon: 'U' },
		{ mark: 'strike', label: 'Strikethrough', icon: 'S' },
		{ mark: 'code', label: 'Code', icon: '</>' }
	] as const;

	let ctrlState = $state<ToolbarState>(untrack(() => controller.state));
	let panel = $state<Panel>(null);
	let linkUrl = $state('');
	let barEl = $state<HTMLElement | null>(null);
	const uid = $props.id();
	const barId = `${uid}-toolbar`;
	const linkFieldId = `${uid}-link`;

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			ctrlState = next;
			if (!next.visible) panel = null;
		});
	});

	$effect(() => {
		if (!host) return;
		if (!ctrlState.visible) {
			if (host.getAttribute('aria-controls') === barId) host.removeAttribute('aria-controls');
			if (host.getAttribute('aria-keyshortcuts') === 'Alt+F10')
				host.removeAttribute('aria-keyshortcuts');
			return;
		}
		host.setAttribute('aria-controls', barId);
		host.setAttribute('aria-keyshortcuts', 'Alt+F10');
		const onHostKey = (e: KeyboardEvent) => {
			if (e.altKey && e.key === 'F10' && barEl) {
				e.preventDefault();
				barEl.querySelector<HTMLElement>('button')?.focus();
			}
		};
		host.addEventListener('keydown', onHostKey);
		return () => {
			host.removeEventListener('keydown', onHostKey);
			if (host.getAttribute('aria-controls') === barId) host.removeAttribute('aria-controls');
			if (host.getAttribute('aria-keyshortcuts') === 'Alt+F10')
				host.removeAttribute('aria-keyshortcuts');
		};
	});

	const onBarKeyDown = (e: KeyboardEvent) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			panel = null;
			host?.focus({ preventScroll: true });
			return;
		}
		if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
			const btns = [...(barEl?.querySelectorAll<HTMLElement>(':scope > button') ?? [])];
			const i = btns.indexOf(document.activeElement as HTMLElement);
			if (i >= 0 && btns.length) {
				e.preventDefault();
				btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length]?.focus();
				return;
			}
		}
		controller.handleKeyDown(e);
	};

	const labels = $derived(words.toolbar);

	const canTurnInto = $derived.by(() => {
		const bt = ctrlState.blockType;
		if (!bt) return true;
		if (bt === 'tableCell') return false;
		const role = editor.roleOf(bt);
		return !role?.void && !role?.container;
	});

	const currentKind = $derived.by(() => {
		const bt = ctrlState.blockType;
		if (!bt) return TURN_KINDS[0];
		if (bt === 'heading') {
			const sel = editor.selection;
			const blockId = sel?.kind === 'range' ? sel.anchor.block : sel?.ids[0];
			const level = blockId ? editor.doc.block(blockId)?.data?.level : 1;
			return (
				TURN_KINDS.find((k) => k.type === 'heading' && 'data' in k && k.data.level === level) ??
				TURN_KINDS[1]
			);
		}
		return TURN_KINDS.find((k) => k.type === bt) ?? TURN_KINDS[0];
	});

	const currentHref = $derived.by(() => {
		const raw = ctrlState.marks.link;
		if (typeof raw === 'string') return raw;
		if (raw && typeof raw === 'object' && 'href' in raw) {
			const h = (raw as { href?: unknown }).href;
			return typeof h === 'string' ? h : '';
		}
		return '';
	});

	const resolvedAnchor = $derived<Element | VirtualElement>(
		anchor ??
			virtualAnchor(() => {
				const el =
					host ??
					(typeof document !== 'undefined'
						? (document.querySelector('[data-edytor]') as HTMLElement | null)
						: null);
				if (el) {
					const r = controller.anchorRect(el);
					if (r) return r;
				}
				return caretAnchor(() => el).getBoundingClientRect();
			})
	);

	const togglePanel = (next: Exclude<Panel, null>) => {
		if (panel === next) {
			panel = null;
			return;
		}
		if (next === 'link') linkUrl = currentHref;
		panel = next;
	};

	$effect(() => {
		const root = host;
		if (!root) return;
		const onOpenLink = () => {
			if (!ctrlState.visible) return;
			linkUrl = currentHref;
			panel = 'link';
		};
		root.addEventListener('edytor:open-link', onOpenLink);
		return () => root.removeEventListener('edytor:open-link', onOpenLink);
	});

	const applyLink = () => {
		const trimmed = linkUrl.trim();
		const sel = editor.selection;
		setMark(editor, 'link', trimmed ? trimmed : null);
		panel = null;
		host?.focus({ preventScroll: true });
		if (sel) editor.setSelection(sel);
	};

	const removeLink = () => {
		const sel = editor.selection;
		setMark(editor, 'link', null);
		linkUrl = '';
		panel = null;
		host?.focus({ preventScroll: true });
		if (sel) editor.setSelection(sel);
	};

	const onLinkKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Enter') {
			event.preventDefault();
			applyLink();
		} else if (event.key === 'Escape') {
			event.preventDefault();
			panel = null;
			host?.focus({ preventScroll: true });
		}
	};
</script>

{#if ctrlState.visible}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="selection-toolbar-frame"
		onmousedown={keepFocus}
		{@attach float(() => resolvedAnchor, { placement: 'top' })}
	>
		<div
			bind:this={barEl}
			id={barId}
			class="selection-toolbar"
			data-testid="selection-toolbar"
			role="toolbar"
			aria-label={labels.bar}
			tabindex="-1"
			onkeydown={onBarKeyDown}
		>
			{#if canTurnInto}
				<Button
					variant="ghost"
					class="toolbar-type"
					data-stop="turn"
					aria-haspopup="menu"
					aria-expanded={panel === 'turn'}
					onclick={() => togglePanel('turn')}
					>{currentKind.label ?? labels.text}<span class="toolbar-chevron" aria-hidden="true"
					></span></Button
				>
				<span class="toolbar-divider" aria-hidden="true"></span>
			{/if}
			<Button
				variant="ghost"
				class="toolbar-link"
				data-stop="link"
				data-testid="toolbar-link"
				aria-pressed={Boolean(currentHref)}
				aria-expanded={panel === 'link'}
				onclick={() => togglePanel('link')}
				style={css({ '--toolbar-icon': linkIcon })}>{labels.link}</Button
			>
			<span class="toolbar-divider" aria-hidden="true"></span>
			{#each MARKS as item (item.mark)}
				<Button
					variant="ghost"
					class={`toolbar-mark mark-${item.mark}`}
					data-stop={`mark:${item.mark}`}
					aria-label={item.label}
					title={item.label}
					data-testid={`toolbar-${item.mark}`}
					aria-pressed={Boolean(ctrlState.marks[item.mark])}
					onclick={() => controller.toggleMark(item.mark)}>{item.icon}</Button
				>
			{/each}
			<span class="toolbar-divider" aria-hidden="true"></span>
			<Button
				variant="ghost"
				class="toolbar-color"
				data-stop="color"
				aria-label={labels.color}
				title={labels.textColor}
				aria-expanded={panel === 'color'}
				onclick={() => togglePanel('color')}
				>A<span class="toolbar-chevron" aria-hidden="true"></span></Button
			>
			{#if onComment}
				<span class="toolbar-divider" aria-hidden="true"></span>
				<Button
					variant="ghost"
					class="toolbar-comment"
					data-stop="comment"
					data-testid="toolbar-comment"
					aria-label="Comment"
					title="Comment"
					onclick={() => {
						panel = null;
						onComment();
					}}>Comment</Button
				>
			{/if}
		</div>

		{#if panel === 'turn'}
			<div class="toolbar-panel" role="menu" aria-label={labels.turnInto}>
				<div class="toolbar-heading">{labels.turnInto}</div>
				{#each TURN_KINDS as kind (kind.id)}
					<Button
						variant="ghost"
						role="menuitem"
						class="toolbar-row"
						data-current={kind.id === currentKind.id}
						onclick={() => {
							controller.setBlockType(kind.type, 'data' in kind ? { ...kind.data } : undefined);
							panel = null;
						}}
						style={css({ '--toolbar-icon': iconOf(kind.id) })}>{kind.label}</Button
					>
				{/each}
			</div>
		{:else if panel === 'link'}
			<div class="toolbar-panel toolbar-link-panel">
				<label class="sr-only" for={linkFieldId}>{labels.linkUrl}</label>
				<Input
					id={linkFieldId}
					data-testid="toolbar-link-input"
					placeholder={labels.linkPlaceholder}
					bind:value={linkUrl}
					onkeydown={onLinkKeyDown}
					{@attach (node) => node.focus({ preventScroll: true })}
				/>
				<Button
					variant="ghost"
					class="toolbar-link-action"
					data-testid="toolbar-link-apply"
					title={labels.applyLink}
					onclick={applyLink}>{labels.apply}</Button
				>
				<Button
					variant="ghost"
					class="toolbar-link-action"
					data-testid="toolbar-link-remove"
					title={labels.removeLink}
					onclick={removeLink}>{labels.remove}</Button
				>
			</div>
		{:else if panel === 'color'}
			<div class="toolbar-panel" role="menu" aria-label={labels.color}>
				{#each ['textColor', 'highlight'] as const as mark (mark)}
					{@const text = mark === 'textColor'}
					<div class="toolbar-heading">{text ? labels.textColor : labels.backgroundColor}</div>
					<div class="toolbar-swatches">
						{#each PALETTE as color (color.name)}
							{@const name = labels.colors[color.name] ?? color.name}
							<Button
								variant="ghost"
								role="menuitem"
								class="toolbar-swatch"
								title={text ? labels.colorText(name) : labels.colorBackground(name)}
								onclick={() => {
									setMark(editor, mark, text ? color.text : color.background);
									panel = null;
								}}
								style={css({
									color: text ? (color.text ?? 'inherit') : undefined,
									background: text ? undefined : (color.background ?? 'transparent')
								})}>{text ? 'A' : ''}</Button
							>
						{/each}
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/if}

<style>
	.selection-toolbar-frame {
		z-index: 40;
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 6px;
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
		color: var(--popover-foreground);
		animation: toolbar-in 120ms cubic-bezier(0.2, 0, 0, 1);
	}
	@keyframes toolbar-in {
		from {
			opacity: 0;
			transform: translateY(2px);
		}
	}
	.selection-toolbar,
	.toolbar-panel {
		border-radius: 10px;
		background: var(--popover);
		box-shadow:
			0 14px 28px -6px rgba(0, 0, 0, 0.1),
			0 2px 4px -1px rgba(0, 0, 0, 0.06),
			0 0 0 1px var(--border);
	}
	.selection-toolbar {
		display: flex;
		align-items: center;
		gap: 1px;
		height: 36px;
		padding: 0 4px;
		white-space: nowrap;
	}
	.selection-toolbar-frame :global(button) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 4px;
		height: 28px;
		min-width: 28px;
		padding: 0 6px;
		border-radius: 6px;
		color: inherit;
		font: inherit;
		cursor: pointer;
		transition: background-color 80ms ease;
	}
	.selection-toolbar-frame :global(button:hover),
	.selection-toolbar-frame :global(button[aria-expanded='true']) {
		background: var(--accent);
	}
	.selection-toolbar-frame :global(button[aria-pressed='true']) {
		color: var(--primary);
	}
	.selection-toolbar-frame :global(.toolbar-type) {
		padding: 0 6px 0 8px;
		font-weight: 500;
	}
	.toolbar-chevron {
		width: 12px;
		height: 12px;
		background: var(--muted-foreground);
		-webkit-mask: var(--toolbar-chevron) center / 12px no-repeat;
		mask: var(--toolbar-chevron) center / 12px no-repeat;
		--toolbar-chevron: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5l3 3 3-3' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
	}
	.selection-toolbar-frame :global(.toolbar-link::before),
	.selection-toolbar-frame :global(.toolbar-row::before) {
		content: '';
		width: 18px;
		height: 18px;
		background: currentColor;
		-webkit-mask: var(--toolbar-icon) center / 18px no-repeat;
		mask: var(--toolbar-icon) center / 18px no-repeat;
	}
	.toolbar-divider {
		width: 1px;
		height: 20px;
		margin: 0 3px;
		background: var(--border);
	}
	.selection-toolbar-frame :global(.mark-bold) {
		font-weight: 700;
	}
	.selection-toolbar-frame :global(.mark-italic) {
		font-style: italic;
		font-family: Georgia, serif;
	}
	.selection-toolbar-frame :global(.mark-underline) {
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	.selection-toolbar-frame :global(.mark-strike) {
		text-decoration: line-through;
	}
	.selection-toolbar-frame :global(.mark-code) {
		font-family: 'SFMono-Regular', Menlo, Consolas, monospace;
		font-size: 12px;
	}
	.selection-toolbar-frame :global(.toolbar-color) {
		font-weight: 500;
		text-decoration: underline;
		text-decoration-thickness: 2px;
		text-underline-offset: 3px;
	}
	.toolbar-panel {
		position: absolute;
		top: calc(100% + 6px);
		left: 0;
		box-sizing: border-box;
		width: 240px;
		max-height: 320px;
		overflow-y: auto;
		padding: 4px;
		animation: toolbar-in 120ms cubic-bezier(0.2, 0, 0, 1);
	}
	.toolbar-heading {
		padding: 6px 8px 4px;
		color: var(--muted-foreground);
		font-size: 12px;
		font-weight: 500;
		line-height: 16px;
	}
	.selection-toolbar-frame :global(.toolbar-row) {
		justify-content: flex-start;
		gap: 8px;
		width: 100%;
		padding: 0 8px;
	}
	.selection-toolbar-frame :global(.toolbar-row[data-current='true']::after) {
		content: '✓';
		margin-left: auto;
		color: var(--popover-foreground);
		font-size: 13px;
	}
	.toolbar-link-panel {
		display: flex;
		align-items: center;
		gap: 4px;
		width: 380px;
	}
	.toolbar-link-panel :global(input) {
		flex: 1;
		height: 28px;
		padding: 0 8px;
		border-radius: 6px;
		background: var(--muted);
		box-shadow: inset 0 0 0 1px var(--border);
		color: inherit;
		font: inherit;
		outline: 0;
	}
	.toolbar-link-panel :global(input:focus) {
		box-shadow:
			inset 0 0 0 1px color-mix(in oklab, var(--ring) 57%, transparent),
			0 0 0 2px color-mix(in oklab, var(--ring) 35%, transparent);
	}
	.selection-toolbar-frame :global(.toolbar-link-action) {
		color: var(--muted-foreground);
		font-size: 13px;
	}
	.toolbar-swatches {
		display: grid;
		grid-template-columns: repeat(5, 28px);
		gap: 4px;
		padding: 2px 6px 6px;
	}
	.selection-toolbar-frame :global(.toolbar-swatch) {
		width: 28px;
		padding: 0;
		box-shadow: inset 0 0 0 1px var(--border);
		font-weight: 500;
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
	}
</style>
