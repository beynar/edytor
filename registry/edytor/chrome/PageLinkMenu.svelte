<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import type { PageLinkItem, TriggerController } from 'edytor';
	import { Button } from '$registry/ui/button/index.js';
	import { cn } from '$registry/utils.js';
	import TriggerMenu from './TriggerMenu.svelte';
	import { row as rowClass } from './ui.js';
	import { words } from './words.svelte.js';

	/** Notion's `[[` page link menu, wired to v9's headless `TriggerController<PageLinkItem>`. */
	let {
		controller,
		anchor,
		host = null
	}: {
		controller: TriggerController<PageLinkItem>;
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
	} = $props();
</script>

<TriggerMenu {controller} trigger="[[" {anchor} {host} said={words.pageLink}>
	{#snippet row(item: PageLinkItem, _index: number, helpers)}
		<Button
			variant="ghost"
			role="option"
			aria-selected={helpers.selected}
			class={cn(rowClass, 'row')}
			data-selected={helpers.selected}
			data-testid="trigger-menu-item"
			onmousemove={helpers.select}
			onclick={helpers.pick}
		>
			<span aria-hidden="true">{item.icon ?? '📄'}</span>
			<span class="title truncate">{item.title}</span>
		</Button>
	{/snippet}
</TriggerMenu>
