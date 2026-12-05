<script lang="ts" generics="T">
	import type { VirtualElement } from '@floating-ui/dom';
	import { untrack, type Snippet } from 'svelte';
	import type { TriggerController, TriggerState } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { cn } from '$registry/utils.js';
	import { caretAnchor, float } from './float.js';
	import { keepFocus } from './keepFocus.js';
	import { row as rowClass, surface } from './ui.js';
	import { words } from './words.svelte.js';

	/**
	 * A trigger's floating menu (`@`, `[[`, or any custom trigger), wired to
	 * v9's headless `TriggerController<T>`.
	 */
	let {
		controller,
		trigger = '',
		anchor,
		host = null,
		labelOf = (item: T) => {
			if (typeof item === 'string') return item;
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				if (typeof rec.label === 'string') return rec.label;
				if (typeof rec.title === 'string') return rec.title;
				if (typeof rec.id === 'string') return rec.id;
			}
			return String(item);
		},
		keyOf = (item: T, index: number) => {
			if (item && typeof item === 'object' && 'id' in item) {
				const id = (item as { id?: unknown }).id;
				if (typeof id === 'string' || typeof id === 'number') return `${index}:${id}`;
			}
			return String(index);
		},
		row,
		said = words.trigger
	}: {
		controller: TriggerController<T>;
		trigger?: string;
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
		labelOf?: (item: T) => string;
		keyOf?: (item: T, index: number) => string;
		row?: Snippet<[T, number, { selected: boolean; select: () => void; pick: () => void }]>;
		said?: { menu: string; searching: string; noResults: string };
	} = $props();

	let ctrlState = $state<TriggerState<T>>(untrack(() => controller.state));

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			ctrlState = next;
		});
	});

	const resolvedAnchor = $derived(anchor ?? caretAnchor(() => host));

	const selectIndex = (index: number) => {
		const delta = index - ctrlState.selectedIndex;
		if (delta !== 0) controller.move(delta);
	};

	const pickIndex = (index: number) => {
		selectIndex(index);
		controller.choose();
	};
</script>

{#if ctrlState.open}
	<div
		class={cn('edytor-trigger-menu', surface)}
		data-testid="trigger-menu"
		data-trigger={trigger}
		role="presentation"
		onmousedown={keepFocus}
		{@attach float(() => resolvedAnchor)}
	>
		<div
			class="edytor-trigger-items"
			role="listbox"
			aria-label={said.menu}
			aria-busy={ctrlState.loading}
		>
			{#each ctrlState.items as item, index (keyOf(item, index))}
				{@const selected = ctrlState.selectedIndex === index}
				{#if row}
					{@render row(item, index, {
						selected,
						select: () => selectIndex(index),
						pick: () => pickIndex(index)
					})}
				{:else}
					<Button
						variant="ghost"
						role="option"
						aria-selected={selected}
						class={cn(rowClass, 'edytor-trigger-item block truncate leading-7')}
						data-selected={selected}
						data-testid="trigger-menu-item"
						onmousemove={() => selectIndex(index)}
						onclick={() => pickIndex(index)}
					>
						{labelOf(item)}
					</Button>
				{/if}
			{/each}
			{#if ctrlState.items.length === 0}
				<div
					class="edytor-trigger-empty text-muted-foreground px-2 py-1.5"
					data-testid="trigger-menu-empty"
				>
					{ctrlState.loading ? said.searching : said.noResults}
				</div>
			{/if}
		</div>
	</div>
{/if}

<style>
	.edytor-trigger-menu {
		z-index: 40;
		width: 280px;
		max-height: min(40vh, 320px);
		display: flex;
		flex-direction: column;
		font-size: 14px;
		line-height: 20px;
		overflow: hidden;
	}
	.edytor-trigger-items {
		flex: 1;
		overflow-y: auto;
		padding: 4px;
	}
</style>
