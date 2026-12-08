<script lang="ts">
	import { untrack } from 'svelte';
	import type { VirtualElement } from '@floating-ui/dom';
	import type { FindController, FindState } from 'edytor';
	import type { Attachment } from 'svelte/attachments';
	import { Button } from '$registry/ui/button/index.js';
	import { Input } from '$registry/ui/input/index.js';
	import { words } from './words.svelte.js';

	/** Notion's find & replace bar, wired to v9's headless `FindController`. */
	let {
		controller,
		anchor = null,
		host = null,
		canReplace = true
	}: {
		controller: FindController;
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
		canReplace?: boolean;
	} = $props();

	const closeAndFocus = () => {
		controller.close();
		host?.focus({ preventScroll: true });
	};

	let ctrlState = $state<FindState>(untrack(() => controller.state()));
	let replacement = $state('');

	$effect(() => {
		ctrlState = controller.state();
		return controller.subscribe((next) => {
			ctrlState = next;
		});
	});

	const labels = $derived(words.find);
	const none = $derived(!ctrlState.matches.length);
	const count = $derived(
		ctrlState.matches.length
			? labels.count(Math.max(0, ctrlState.activeIndex) + 1, ctrlState.matches.length)
			: labels.noResults
	);

	type Control = {
		name: string;
		label?: string;
		hint?: string;
		text: string;
		run: () => unknown;
		pressed?: boolean;
		disabled?: boolean;
	};

	const searching: Control[] = $derived([
		{
			name: 'case',
			label: labels.matchCase,
			hint: labels.matchCase,
			text: 'Aa',
			run: () =>
				controller.setQuery(ctrlState.query, { caseSensitive: !ctrlState.options.caseSensitive }),
			pressed: ctrlState.options.caseSensitive
		},
		{
			name: 'previous',
			label: labels.previous,
			hint: labels.previousHint,
			text: '↑',
			run: () => controller.prev(),
			disabled: none
		},
		{
			name: 'next',
			label: labels.next,
			hint: labels.nextHint,
			text: '↓',
			run: () => controller.next(),
			disabled: none
		},
		{
			name: 'close',
			label: labels.close,
			hint: labels.closeHint,
			text: '✕',
			run: () => closeAndFocus()
		}
	]);

	const replacing: Control[] = $derived([
		{
			name: 'replace',
			text: labels.replace,
			run: () => controller.replace(replacement),
			disabled: none
		},
		{
			name: 'replace-all',
			text: labels.replaceAll,
			run: () => controller.replaceAll(replacement),
			disabled: none
		}
	]);

	const onQueryKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			closeAndFocus();
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (event.shiftKey) controller.prev();
			else controller.next();
		}
	};

	const onReplaceKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') {
			event.preventDefault();
			closeAndFocus();
		} else if (event.key === 'Enter') {
			event.preventDefault();
			controller.replace(replacement);
		}
	};
	const pinTopRight =
		(getAnchor: () => Element | VirtualElement | null): Attachment<HTMLElement> =>
		(node) => {
			node.style.position = 'fixed';
			const update = () => {
				const a = getAnchor();
				const vw = window.innerWidth;
				const vh = window.innerHeight;
				const nw = node.offsetWidth || 340;
				const nh = node.offsetHeight || 44;
				if (!a) {
					node.style.top = '12px';
					node.style.left = `${Math.max(12, vw - nw - 16)}px`;
					return;
				}
				const r = a.getBoundingClientRect();
				const top = Math.max(12, Math.min(r.top + 8, vh - nh - 12));
				const left = Math.max(12, Math.min(r.right - nw - 8, vw - nw - 12));
				node.style.top = `${top}px`;
				node.style.left = `${left}px`;
			};
			update();
			window.addEventListener('scroll', update, true);
			window.addEventListener('resize', update, { passive: true });
			return () => {
				window.removeEventListener('scroll', update, true);
				window.removeEventListener('resize', update);
			};
		};
</script>

{#snippet buttons(list: Control[])}
	{#each list as button (button.name)}
		<Button
			variant="ghost"
			{...{ [`data-edytor-find-${button.name}`]: '' }}
			aria-label={button.label}
			title={button.hint}
			aria-pressed={button.pressed}
			disabled={button.disabled}
			onclick={() => button.run()}>{button.text}</Button
		>
	{/each}
{/snippet}

{#if ctrlState.open}
	<div data-edytor-find role="search" aria-label={labels.bar} {@attach pinTopRight(() => anchor)}>
		<div data-edytor-find-row>
			<Input
				data-edytor-find-query
				type="text"
				placeholder={labels.queryPlaceholder}
				aria-label={labels.query}
				autocomplete="off"
				spellcheck="false"
				value={ctrlState.query}
				oninput={(event) => controller.setQuery(event.currentTarget.value)}
				onkeydown={onQueryKeyDown}
				{@attach (node) => node.focus({ preventScroll: true })}
			/>
			<span data-edytor-find-count aria-live="polite">{ctrlState.query ? count : ''}</span>
			{@render buttons(searching)}
		</div>
		{#if canReplace}
			<div data-edytor-find-row>
				<Input
					data-edytor-find-replacement
					type="text"
					placeholder={labels.replaceWith}
					aria-label={labels.replaceWith}
					autocomplete="off"
					spellcheck="false"
					bind:value={replacement}
					onkeydown={onReplaceKeyDown}
				/>
				{@render buttons(replacing)}
			</div>
		{/if}
	</div>
{/if}

<style>
	[data-edytor-find] {
		z-index: 45;
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 6px 8px;
		border-radius: 8px;
		background: var(--edytor-find-background, var(--popover));
		color: var(--edytor-find-color, var(--popover-foreground));
		box-shadow:
			var(--accent) 0 0 0 1px,
			var(--border) 0 3px 6px,
			var(--border) 0 9px 24px;
		font:
			14px/1.4 ui-sans-serif,
			-apple-system,
			BlinkMacSystemFont,
			'Segoe UI',
			sans-serif;
	}
	[data-edytor-find-row] {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	[data-edytor-find] :global(input) {
		width: 200px;
		min-width: 0;
		padding: 3px 6px;
		border: none;
		border-radius: 4px;
		background: var(--muted);
		box-shadow: var(--border) 0 0 0 1px inset;
		color: inherit;
		font: inherit;
		outline: none;
	}
	[data-edytor-find] :global(input:focus) {
		box-shadow:
			color-mix(in oklab, var(--ring) 57%, transparent) 0 0 0 1px inset,
			color-mix(in oklab, var(--ring) 35%, transparent) 0 0 0 2px;
	}
	[data-edytor-find-count] {
		min-width: 64px;
		color: var(--muted-foreground);
		font-size: 12px;
		text-align: center;
		white-space: nowrap;
	}
	[data-edytor-find] :global(button) {
		min-width: 24px;
		height: 24px;
		padding: 0 6px;
		border: none;
		border-radius: 4px;
		background: transparent;
		color: inherit;
		font: inherit;
		font-size: 13px;
		cursor: pointer;
		white-space: nowrap;
	}
	[data-edytor-find] :global(button:hover:not(:disabled)),
	[data-edytor-find] :global(button[aria-pressed='true']) {
		background: var(--accent);
	}
	[data-edytor-find] :global(button[aria-pressed='true']) {
		color: var(--primary);
	}
	[data-edytor-find] :global(button:disabled) {
		opacity: 0.4;
		cursor: default;
	}
	[data-edytor-find] :global([data-edytor-find-replace]),
	[data-edytor-find] :global([data-edytor-find-replace-all]) {
		box-shadow: var(--border) 0 0 0 1px inset;
	}
</style>
