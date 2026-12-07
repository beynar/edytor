<script lang="ts">
	import { untrack } from 'svelte';
	import type { VirtualElement } from '@floating-ui/dom';
	import type { SlashItem, SlashMenuController, SlashMenuState } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { Input } from '$registry/ui/input/index.js';
	import { Kbd } from '$registry/ui/kbd/index.js';
	import { Separator } from '$registry/ui/separator/index.js';
	import { cn } from '$registry/utils.js';
	import { caretAnchor, float } from './float.js';
	import { iconOf } from './icons.js';
	import { keepFocus } from './keepFocus.js';
	import { row } from './ui.js';
	import { words } from './words.svelte.js';

	/** Notion's slash menu, wired to v9's headless `SlashMenuController`. */
	let {
		controller,
		anchor,
		host = null,
		searchable = false,
		onSearch
	}: {
		controller: SlashMenuController;
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
		searchable?: boolean;
		onSearch?: (query: string) => void;
	} = $props();

	let ctrlState = $state<SlashMenuState>(untrack(() => controller.state));
	const uid = $props.id();
	const listId = `${uid}-list`;

	$effect(() => {
		ctrlState = controller.state;
		return controller.subscribe((next) => {
			ctrlState = next;
		});
	});

	const labels = $derived(words.slashMenu);
	const resolvedAnchor = $derived(anchor ?? caretAnchor(() => host));

	const groups = $derived.by(() => {
		const runs: { name: string; rows: { command: SlashItem; index: number }[] }[] = [];
		ctrlState.items.forEach((command, index) => {
			const name = command.group ?? '';
			const run = runs.at(-1);
			if (run && run.name === name) run.rows.push({ command, index });
			else runs.push({ name, rows: [{ command, index }] });
		});
		return runs;
	});

	let menuEl = $state<HTMLElement>();

	$effect(() => {
		if (!ctrlState.open || !searchable || typeof document === 'undefined') return;
		const onDocDown = (e: PointerEvent) => {
			if (!(e.target instanceof Node)) return;
			if (menuEl?.contains(e.target)) return;
			const el = e.target.nodeType === 1 ? (e.target as HTMLElement) : e.target.parentElement;
			if (el?.closest('[data-testid="block-add"]')) return;
			controller.close();
		};
		document.addEventListener('pointerdown', onDocDown, true);
		return () => document.removeEventListener('pointerdown', onDocDown, true);
	});

	const onSearchKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			controller.move(1);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			controller.move(-1);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			controller.choose();
			host?.focus({ preventScroll: true });
		} else if (event.key === 'Escape') {
			event.preventDefault();
			controller.close();
			host?.focus({ preventScroll: true });
		}
	};

	$effect(() => {
		if (!host || searchable) return;
		if (!ctrlState.open) {
			if (host.getAttribute('aria-controls') === listId) host.removeAttribute('aria-controls');
			host.removeAttribute('aria-activedescendant');
			return;
		}
		host.setAttribute('aria-controls', listId);
		const optId = ctrlState.items[ctrlState.selectedIndex]
			? `${listId}-opt-${ctrlState.selectedIndex}`
			: '';
		if (optId) host.setAttribute('aria-activedescendant', optId);
		else host.removeAttribute('aria-activedescendant');
		return () => {
			if (host.getAttribute('aria-controls') === listId) host.removeAttribute('aria-controls');
			host.removeAttribute('aria-activedescendant');
		};
	});

	const selectIndex = (index: number) => {
		const delta = index - ctrlState.selectedIndex;
		if (delta !== 0) controller.move(delta);
	};
</script>

{#if ctrlState.open}
	<div
		bind:this={menuEl}
		class="slash-menu bg-popover text-popover-foreground ring-foreground/10 rounded-lg shadow-md ring-1"
		data-testid="slash-menu"
		tabindex="-1"
		role="presentation"
		onmousedown={searchable ? undefined : keepFocus}
		{@attach float(() => resolvedAnchor)}
	>
		{#if searchable}
			<Input
				class="slash-search mx-2 mt-2 h-8 w-auto"
				placeholder={labels.filter}
				aria-label={labels.filterLabel}
				role="combobox"
				aria-expanded="true"
				aria-autocomplete="list"
				aria-controls={listId}
				value={ctrlState.query}
				oninput={(event) => {
					const val = event.currentTarget.value;
					controller.setQuery?.(val);
					onSearch?.(val);
				}}
				onkeydown={onSearchKeyDown}
				{@attach (node) => node.focus({ preventScroll: true })}
			/>
		{:else}
			<div class="slash-query sr-only" data-testid="slash-menu-query" aria-live="polite">
				/{ctrlState.query}
			</div>
		{/if}
		<div class="slash-items" id={listId} role="listbox" aria-label={labels.list}>
			{#if ctrlState.items.length === 0}
				<div class="slash-empty text-muted-foreground px-2 py-1.5" data-testid="slash-menu-empty">
					{labels.noResults}
				</div>
			{/if}
			{#each groups as group, at (`${at}:${group.name}`)}
				<div
					role="group"
					aria-label={group.name ? (labels.groups[group.name] ?? group.name) : undefined}
				>
					{#if group.name}<div
							class="slash-heading text-muted-foreground px-2 pt-2 pb-1 text-xs font-medium"
							aria-hidden="true"
						>
							{labels.groups[group.name] ?? group.name}
						</div>{/if}
					{#each group.rows as { command, index } (command.id)}
						<Button
							id={`${listId}-opt-${index}`}
							variant="ghost"
							role="option"
							aria-selected={ctrlState.selectedIndex === index}
							class={cn(row, 'slash-item')}
							data-selected={ctrlState.selectedIndex === index}
							data-command-id={command.id}
							data-glyph={iconOf(command.id) ? undefined : '⋮'}
							style={iconOf(command.id) ? `--slash-icon: ${iconOf(command.id)}` : undefined}
							data-testid="slash-menu-item"
							onmousemove={() => selectIndex(index)}
							onclick={() => {
								selectIndex(index);
								controller.choose();
							}}>{command.label}</Button
						>
					{/each}
				</div>
			{/each}
		</div>
		<Separator />
		<Button
			variant="ghost"
			class="slash-footer text-muted-foreground h-9 w-full justify-between rounded-none px-3 font-normal"
			tabindex={-1}
			onclick={() => controller.close()}
			><span>{labels.close}</span><Kbd class="text-foreground/70 bg-transparent"
				>{labels.closeKey}</Kbd
			></Button
		>
	</div>
{/if}

<style>
	.slash-menu {
		z-index: 40;
		width: 324px;
		max-height: min(40vh, 380px);
		min-height: 120px;
		display: flex;
		flex-direction: column;
		font-size: 14px;
		line-height: 20px;
		overflow: hidden;
		transform-origin: top left;
		animation: slash-in 140ms cubic-bezier(0.2, 0, 0, 1);
	}
	@keyframes slash-in {
		from {
			opacity: 0;
			transform: translateY(-4px) scale(0.98);
		}
	}
	.slash-items {
		flex: 1;
		overflow-y: auto;
		padding: 4px;
	}
	.slash-items :global(.slash-item::before) {
		content: attr(data-glyph);
		display: grid;
		flex: none;
		place-items: center;
		width: 20px;
		height: 20px;
		font-size: 13px;
		font-weight: 600;
		line-height: 1;
	}
	.slash-items :global(.slash-item[style*='--slash-icon']::before) {
		content: '';
		background: currentColor;
		-webkit-mask: var(--slash-icon) center / 20px no-repeat;
		mask: var(--slash-icon) center / 20px no-repeat;
	}
	.slash-items :global(.slash-item[data-hint]::after) {
		content: attr(data-hint);
		margin-left: auto;
		color: var(--muted-foreground);
		font-size: 12px;
	}
</style>
