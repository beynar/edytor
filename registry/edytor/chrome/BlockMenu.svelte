<script lang="ts">
	import { untrack } from 'svelte';
	import type { VirtualElement } from '@floating-ui/dom';
	import type { BlockMenuController, BlockMenuItem, BlockMenuState, Editor } from 'edytor';
	import { Input } from '$registry/ui/input/index.js';
	import { Separator } from '$registry/ui/separator/index.js';
	import { cn } from '$registry/utils.js';
	import { float } from './float.js';
	import { iconOf } from './icons.js';
	import { PALETTE } from './palette.js';
	import { surface } from './ui.js';
	import { words } from './words.svelte.js';

	/** Notion's block menu, wired to v9's headless `BlockMenuController`. */
	let {
		controller,
		editor,
		anchor = null
	}: {
		controller: BlockMenuController;
		editor?: Editor;
		anchor?: Element | VirtualElement | null;
	} = $props();

	let ctrlState = $state<BlockMenuState>(untrack(() => controller.state));
	let query = $state('');
	let filteredIndex = $state(0);
	let frameNode = $state<HTMLElement>();
	let menuNode = $state<HTMLElement>();

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			if (next.isOpen && !ctrlState.isOpen) {
				query = '';
				filteredIndex = 0;
			}
			if (!next.isOpen) {
				query = '';
				filteredIndex = 0;
			}
			ctrlState = next;
		});
	});

	$effect(() => {
		if (!ctrlState.isOpen || !menuNode) return;
		const input = menuNode.querySelector('input') as HTMLInputElement | null;
		input?.focus({ preventScroll: true });
	});

	// Scroll active menu row into view during keyboard navigation (Home/End/ArrowUp/ArrowDown)
	$effect(() => {
		void ctrlState.selectedIndex;
		void ctrlState.submenuIndex;
		void filteredIndex;
		if (!ctrlState.isOpen || !frameNode) return;
		const active = frameNode.querySelector('[data-selected="true"]') as HTMLElement | null;
		active?.scrollIntoView?.({ block: 'nearest' });
	});

	$effect(() => {
		if (!ctrlState.isOpen || typeof document === 'undefined') return;
		const onPointerDown = (event: PointerEvent) => {
			if (!(event.target instanceof Node)) return;
			if (frameNode && frameNode.contains(event.target)) return;
			const el =
				event.target.nodeType === 1 ? (event.target as HTMLElement) : event.target.parentElement;
			const handle = el?.closest('[data-edytor-drag-handle]') as HTMLElement | null;
			// Clicking the same block's grip handle toggles the menu closed in its onclick handler.
			if (
				handle &&
				ctrlState.blockId &&
				handle.getAttribute('data-block-id') === ctrlState.blockId
			) {
				return;
			}
			controller.close('blur');
		};
		const onDocKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			if (frameNode && event.target instanceof Node && frameNode.contains(event.target)) return;
			event.preventDefault();
			if (ctrlState.submenu) controller.closeSubmenu();
			else controller.close('escape');
		};
		document.addEventListener('pointerdown', onPointerDown, true);
		document.addEventListener('keydown', onDocKeyDown, true);
		return () => {
			document.removeEventListener('pointerdown', onPointerDown, true);
			document.removeEventListener('keydown', onDocKeyDown, true);
		};
	});

	const labels = $derived(words.blockMenu);
	const hasQuery = $derived(query.trim().length > 0);

	const filteredItems = $derived.by(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return ctrlState.items;
		const flat: BlockMenuItem[] = [];
		for (const item of ctrlState.items) {
			if (item.label.toLowerCase().includes(needle)) flat.push(item);
			if (item.children) {
				for (const child of item.children) {
					if (child.label.toLowerCase().includes(needle)) flat.push(child);
				}
			}
		}
		return flat;
	});

	$effect(() => {
		void query;
		const first = filteredItems.findIndex((item) => !item.disabled);
		filteredIndex = first >= 0 ? first : 0;
	});

	const stepFiltered = (delta: 1 | -1) => {
		const len = filteredItems.length;
		if (!len) return;
		for (let i = 1; i <= len; i++) {
			const idx = (((filteredIndex + delta * i) % len) + len) % len;
			if (!filteredItems[idx]?.disabled) {
				filteredIndex = idx;
				return;
			}
		}
	};

	const onFrameKeyDown = (e: KeyboardEvent) => {
		if (hasQuery) {
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				stepFiltered(1);
				return;
			}
			if (e.key === 'ArrowUp') {
				e.preventDefault();
				stepFiltered(-1);
				return;
			}
			if (e.key === 'Enter') {
				e.preventDefault();
				const item = filteredItems[filteredIndex];
				if (item && !item.disabled) {
					if (item.submenu && !item.run) {
						query = '';
						controller.openSubmenu(item.submenu);
					} else {
						controller.activate(item.id);
					}
				}
				return;
			}
			if (e.key === 'Escape') {
				e.preventDefault();
				controller.close('escape');
				return;
			}
			return;
		}
		controller.handleKeyDown(e);
	};

	const swatchOf = (item: BlockMenuItem): string | undefined => {
		if (item.id.startsWith('color:')) {
			const name = item.id.slice('color:'.length);
			if (name === 'default') return undefined;
			const entry = PALETTE.find((p) => p.name.toLowerCase() === name);
			return `var(--edytor-color-${name}, ${entry?.text ?? 'currentColor'})`;
		}
		if (item.id.startsWith('bg:')) {
			const name = item.id.slice('bg:'.length);
			if (name === 'default') return undefined;
			const entry = PALETTE.find((p) => p.name.toLowerCase() === name);
			return `var(--edytor-background-${name}, ${entry?.background ?? 'transparent'})`;
		}
		return undefined;
	};

	const isTextColorItem = (item: BlockMenuItem) => item.id.startsWith('color:');
	const isBgColorItem = (item: BlockMenuItem) => item.id.startsWith('bg:');
	const isColorItem = (item: BlockMenuItem) => isTextColorItem(item) || isBgColorItem(item);

	const colorTextItems = $derived(ctrlState.submenuItems.filter(isTextColorItem));
	const colorBgItems = $derived(ctrlState.submenuItems.filter(isBgColorItem));

	const isMacPlatform =
		typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform ?? '');

	const HINTS: Record<string, string> = isMacPlatform
		? { duplicate: '⌘D', moveUp: '⌘⇧↑', moveDown: '⌘⇧↓', delete: 'Del' }
		: { duplicate: 'Ctrl+D', moveUp: 'Ctrl+Shift+↑', moveDown: 'Ctrl+Shift+↓', delete: 'Del' };

	const BLOCK_KIND_NAMES: Record<string, string> = {
		paragraph: 'Text',
		heading1: 'Heading 1',
		heading2: 'Heading 2',
		heading3: 'Heading 3',
		bullet: 'Bulleted list',
		ordered: 'Numbered list',
		todo: 'To-do list',
		toggle: 'Toggle list',
		quote: 'Quote',
		callout: 'Callout',
		code: 'Code',
		table: 'Table',
		divider: 'Divider',
		image: 'Image',
		video: 'Video',
		audio: 'Audio',
		file: 'File',
		embed: 'Embed',
		bookmark: 'Web bookmark',
		equation: 'Block equation',
		toc: 'Table of contents',
		columns: 'Columns',
		page: 'Page'
	};

	const targetBlocks = $derived.by(() => {
		const id = ctrlState.blockId;
		if (!editor || !id || !ctrlState.isOpen) return [];
		const sel = editor.selection;
		const ids =
			sel?.kind === 'blocks' && sel.ids.length > 1 && sel.ids.includes(id) ? sel.ids : [id];
		return ids
			.map((bid) => editor.doc.block(bid))
			.filter((b): b is NonNullable<typeof b> => Boolean(b));
	});

	const blockSlugOf = (b: { type: string; data: Record<string, unknown> }): string =>
		b.type === 'heading' ? `heading${Number(b.data?.level) || 1}` : b.type;

	const headingLabel = $derived.by(() => {
		if (targetBlocks.length > 1) return `${targetBlocks.length} blocks`;
		const blk = targetBlocks[0];
		if (!blk) return labels.block;
		return BLOCK_KIND_NAMES[blockSlugOf(blk)] ?? labels.block;
	});

	const isCurrentItem = (item: BlockMenuItem): boolean => {
		if (!targetBlocks.length) return false;
		if (item.id.startsWith('turnInto:')) {
			const slug = item.id.slice('turnInto:'.length);
			return targetBlocks.every((b) => blockSlugOf(b) === slug);
		}
		if (item.id.startsWith('color:')) {
			const name = item.id.slice('color:'.length);
			return targetBlocks.every((b) => String(b.data?.color ?? 'default') === name);
		}
		if (item.id.startsWith('bg:')) {
			const name = item.id.slice('bg:'.length);
			return targetBlocks.every((b) => String(b.data?.background ?? 'default') === name);
		}
		return false;
	};
</script>

{#snippet list(items: readonly BlockMenuItem[], flyout: boolean, offset = 0)}
	{#each items as item, index (item.id)}
		{@const realIndex = offset + index}
		{#if !flyout && !hasQuery && (item.id === 'delete' || item.id === 'duplicate' || (index > 0 && items[index - 1]?.id === 'color'))}
			<Separator class="block-menu-divider -mx-1 my-1 w-auto" />
		{/if}
		{@const current = isCurrentItem(item)}
		{@const hint = !flyout ? HINTS[item.id] : undefined}
		<button
			type="button"
			role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
			aria-checked={item.checked}
			class={isBgColorItem(item)
				? 'block-menu-row block-menu-color block-menu-bg'
				: isTextColorItem(item)
					? 'block-menu-row block-menu-color'
					: item.danger
						? 'block-menu-row danger'
						: 'block-menu-row'}
			disabled={item.disabled}
			data-checked={item.checked === undefined ? undefined : String(item.checked)}
			data-current={current ? 'true' : undefined}
			data-selected={(flyout
				? ctrlState.submenuIndex
				: hasQuery
					? filteredIndex
					: ctrlState.selectedIndex) === realIndex}
			data-submenu={item.submenu ? 'true' : undefined}
			data-testid={`block-menu-${item.id}`}
			style:--block-menu-icon={isColorItem(item) ? undefined : iconOf(item.icon ?? item.id)}
			style:--block-menu-swatch={swatchOf(item)}
			onmouseenter={() => {
				if (hasQuery) {
					filteredIndex = realIndex;
				} else if (!flyout) {
					if (item.submenu) controller.openSubmenu(item.submenu);
					else controller.closeSubmenu();
				}
			}}
			onclick={() => {
				if (item.submenu && !item.run) controller.openSubmenu(item.submenu);
				else controller.activate(item.id);
			}}
		>
			<span class="block-menu-label">{item.label}</span>
			{#if hint}
				<span class="block-menu-hint" aria-hidden="true">{hint}</span>
			{/if}
		</button>
	{/each}
{/snippet}

{#if ctrlState.isOpen}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="block-menu-frame" bind:this={frameNode} onkeydown={onFrameKeyDown}>
		<div
			class={cn('block-menu', surface)}
			data-testid="block-menu"
			data-edytor-block-menu
			tabindex="-1"
			bind:this={menuNode}
			{@attach float(() => anchor, { placement: 'right-start', fallback: ['left-start'] })}
		>
			<div class="block-menu-search">
				<Input
					class="h-7 px-2"
					placeholder={labels.search}
					aria-label={labels.searchLabel}
					bind:value={query}
				/>
			</div>
			<div class="block-menu-rows" role="menu" aria-label={labels.menu}>
				{#if !hasQuery}
					<div class="block-menu-heading" role="presentation">{headingLabel}</div>
				{/if}
				{@render list(filteredItems, false)}
				{#if filteredItems.length === 0}
					<div class="block-menu-empty" role="presentation">{labels.noResults}</div>
				{/if}
			</div>
		</div>
		{#if ctrlState.submenu && !hasQuery}
			<div
				class={cn('block-menu block-menu-flyout', surface)}
				role="menu"
				aria-label={ctrlState.submenu === 'color' ? labels.color : labels.turnInto}
				{@attach float(() => menuNode, {
					placement: 'right-start',
					gap: 4,
					fallback: ['left-start']
				})}
			>
				<div class="block-menu-rows" role="presentation">
					{#if ctrlState.submenu === 'color'}
						<div class="block-menu-heading" role="presentation">{labels.textColor}</div>
						{@render list(colorTextItems, true, 0)}
						{#if colorBgItems.length}
							<div class="block-menu-heading" role="presentation">{labels.backgroundColor}</div>
							{@render list(colorBgItems, true, colorTextItems.length)}
						{/if}
					{:else}
						<div class="block-menu-heading" role="presentation">{labels.turnInto}</div>
						{@render list(ctrlState.submenuItems, true)}
					{/if}
				</div>
			</div>
		{/if}
	</div>
{/if}

<style>
	.block-menu-frame {
		z-index: 45;
		display: flex;
		align-items: flex-start;
		gap: 4px;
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
	}
	.block-menu {
		z-index: 45;
		width: 265px;
		max-height: min(70vh, 480px);
		display: flex;
		flex-direction: column;
		overflow: hidden;
		transform-origin: top left;
		animation: block-menu-in 140ms cubic-bezier(0.2, 0, 0, 1);
	}
	.block-menu-flyout {
		width: 220px;
		max-height: min(480px, calc(100vh - 16px));
	}
	@keyframes block-menu-in {
		from {
			opacity: 0;
			transform: scale(0.98);
		}
	}
	.block-menu-search {
		padding: 8px 8px 4px;
	}
	.block-menu-rows {
		overflow-y: auto;
		padding: 4px;
	}
	.block-menu-heading {
		padding: 6px 8px 4px;
		color: var(--muted-foreground);
		font-size: 12px;
		font-weight: 500;
		line-height: 16px;
		user-select: none;
	}
	.block-menu-row {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		height: 28px;
		padding: 0 8px;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: inherit;
		font: inherit;
		text-align: left;
		white-space: nowrap;
		cursor: pointer;
	}
	.block-menu-row:disabled {
		opacity: 0.4;
		cursor: default;
	}
	.block-menu-row::before {
		content: '';
		flex: none;
		width: 20px;
		height: 20px;
		background: var(--popover-foreground);
		-webkit-mask: var(--block-menu-icon) center / 20px no-repeat;
		mask: var(--block-menu-icon) center / 20px no-repeat;
	}
	.block-menu-label {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.block-menu-hint {
		margin-left: auto;
		color: var(--muted-foreground);
		font-size: 12px;
	}
	.block-menu-row[data-current='true']::after {
		margin-left: auto;
		color: var(--popover-foreground);
		content: '✓';
		font-size: 13px;
	}
	.block-menu-row[data-submenu]::after {
		margin-left: auto;
		color: var(--muted-foreground);
		content: '›';
		font-size: 16px;
	}
	/* A block switch (e.g. a table's Header row / Header column / Full width): Notion's small toggle. */
	.block-menu-row[data-checked]::after {
		content: '';
		flex: none;
		margin-left: auto;
		width: 26px;
		height: 14px;
		border-radius: 7px;
		background:
			radial-gradient(circle at 7px 50%, var(--popover) 5px, transparent 5.5px), var(--border);
	}
	.block-menu-row[data-checked='true']::after {
		background:
			radial-gradient(circle at 19px 50%, var(--popover) 5px, transparent 5.5px), var(--primary);
	}
	.block-menu-row[data-selected='true']:not(:disabled),
	.block-menu-row:hover:not(:disabled) {
		background: var(--accent);
	}
	.block-menu-row.danger:hover:not(:disabled),
	.block-menu-row.danger[data-selected='true']:not(:disabled) {
		color: var(--destructive);
	}
	.block-menu-row.danger:hover:not(:disabled)::before,
	.block-menu-row.danger[data-selected='true']:not(:disabled)::before {
		background: var(--destructive);
	}
	.block-menu-color::before {
		content: 'A';
		display: grid;
		place-items: center;
		box-sizing: border-box;
		border-radius: 4px;
		box-shadow: inset 0 0 0 1px var(--border);
		background: transparent;
		-webkit-mask: none;
		mask: none;
		color: var(--block-menu-swatch, var(--popover-foreground));
		font-size: 13px;
		font-weight: 500;
	}
	.block-menu-bg::before {
		background: var(--block-menu-swatch, transparent);
		color: var(--popover-foreground);
	}
	.block-menu-empty {
		padding: 6px 8px;
		color: var(--muted-foreground);
	}
</style>
