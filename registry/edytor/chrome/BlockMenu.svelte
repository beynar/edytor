<script lang="ts">
	import { untrack } from 'svelte';
	import type { VirtualElement } from '@floating-ui/dom';
	import type { BlockMenuController, BlockMenuItem, BlockMenuState } from 'edytor';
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
		anchor = null
	}: {
		controller: BlockMenuController;
		anchor?: Element | VirtualElement | null;
	} = $props();

	let ctrlState = $state<BlockMenuState>(untrack(() => controller.state));
	let query = $state('');
	let frameNode = $state<HTMLElement>();
	let menuNode = $state<HTMLElement>();

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			if (next.isOpen && !ctrlState.isOpen) query = '';
			if (!next.isOpen) query = '';
			ctrlState = next;
		});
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
		document.addEventListener('pointerdown', onPointerDown, true);
		return () => document.removeEventListener('pointerdown', onPointerDown, true);
	});

	const labels = $derived(words.blockMenu);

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

	const swatchOf = (item: BlockMenuItem): string | undefined => {
		if (!item.id.startsWith('color:')) return undefined;
		const name = item.id.slice('color:'.length);
		if (name === 'default') return undefined;
		const entry = PALETTE.find((p) => p.name.toLowerCase() === name);
		return `var(--edytor-color-${name}, ${entry?.text ?? 'currentColor'})`;
	};

	const isColorItem = (item: BlockMenuItem) => item.id.startsWith('color:');
</script>

{#snippet list(items: readonly BlockMenuItem[], flyout: boolean)}
	{#each items as item, index (item.id)}
		{#if !flyout && !query && (item.id === 'delete' || item.id === 'duplicate')}
			<Separator class="block-menu-divider -mx-1 my-1 w-auto" />
		{/if}
		<button
			type="button"
			role="menuitem"
			class={isColorItem(item)
				? 'block-menu-row block-menu-color'
				: item.danger
					? 'block-menu-row danger'
					: 'block-menu-row'}
			disabled={item.disabled}
			data-selected={(flyout ? ctrlState.submenuIndex : ctrlState.selectedIndex) === index}
			data-submenu={item.submenu ? 'true' : undefined}
			data-testid={`block-menu-${item.id}`}
			style:--block-menu-icon={isColorItem(item) ? undefined : iconOf(item.id)}
			style:--block-menu-swatch={swatchOf(item)}
			onmouseenter={() => {
				if (!flyout) {
					if (item.submenu) controller.openSubmenu(item.submenu);
					else controller.closeSubmenu();
				}
			}}
			onclick={() => {
				if (item.submenu && !item.run) controller.openSubmenu(item.submenu);
				else controller.activate(item.id);
			}}>{item.label}</button
		>
	{/each}
{/snippet}

{#if ctrlState.isOpen}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="block-menu-frame"
		bind:this={frameNode}
		onkeydown={(e) => controller.handleKeyDown(e)}
	>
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
				{#if !query}
					<div class="block-menu-heading" role="presentation">{labels.block}</div>
				{/if}
				{@render list(filteredItems, false)}
				{#if filteredItems.length === 0}
					<div class="block-menu-empty" role="presentation">{labels.noResults}</div>
				{/if}
			</div>
		</div>
		{#if ctrlState.submenu && !query}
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
					<div class="block-menu-heading" role="presentation">
						{ctrlState.submenu === 'color' ? labels.textColor : labels.turnInto}
					</div>
					{@render list(ctrlState.submenuItems, true)}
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
	.block-menu-row[data-submenu]::after {
		margin-left: auto;
		color: var(--muted-foreground);
		content: '›';
		font-size: 16px;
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
	.block-menu-empty {
		padding: 6px 8px;
		color: var(--muted-foreground);
	}
</style>
