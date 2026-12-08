<script lang="ts">
	import type { VirtualElement } from '@floating-ui/dom';
	import type { MentionItem, TriggerController } from 'edytor';
	import * as Avatar from '$registry/ui/avatar/index.js';
	import { Button } from '$registry/ui/button/index.js';
	import { cn } from '$registry/utils.js';
	import TriggerMenu from './TriggerMenu.svelte';
	import { row as rowClass } from './ui.js';
	import { words } from './words.svelte.js';

	/** Notion's `@` mention menu, wired to v9's headless `TriggerController<MentionItem>`. */
	let {
		controller,
		anchor,
		host = null
	}: {
		controller: TriggerController<MentionItem>;
		anchor?: Element | VirtualElement | null;
		host?: HTMLElement | null;
	} = $props();

	/** An avatar URL allowed for `<img>` (`http(s):` or raster `data:image/`). */
	const avatarOf = (src: unknown) =>
		typeof src === 'string' && /^(https?:|data:image\/)/i.test(src.trim()) ? src : undefined;
</script>

<TriggerMenu {controller} trigger="@" {anchor} {host} said={words.mention}>
	{#snippet row(item: MentionItem, _index: number, helpers)}
		{@const description = typeof item.description === 'string' ? item.description : undefined}
		<Button
			variant="ghost"
			role="option"
			aria-selected={helpers.selected}
			class={cn(rowClass, 'row h-auto min-h-8 py-1')}
			data-selected={helpers.selected}
			data-testid="trigger-menu-item"
			onmousemove={helpers.select}
			onclick={helpers.pick}
		>
			<Avatar.Root class="avatar size-5 text-[11px] font-semibold" aria-hidden="true">
				{#if avatarOf(item.avatar)}<Avatar.Image src={avatarOf(item.avatar)} alt="" />{/if}
				<Avatar.Fallback>{item.label.trim().charAt(0).toUpperCase()}</Avatar.Fallback>
			</Avatar.Root>
			<span class="name truncate">{item.label}</span>
			{#if description}<span class="description text-muted-foreground ml-auto truncate text-xs"
					>{description}</span
				>{/if}
		</Button>
	{/snippet}
</TriggerMenu>
