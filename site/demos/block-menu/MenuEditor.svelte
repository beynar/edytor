<script lang="ts">
	import {
		Edytor,
		createBlockMenuController,
		richTextPlugin,
		type BlockMenuController,
		type BlockMenuState,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let wrapper = $state.raw<HTMLDivElement | undefined>();
	let ctrl = $state.raw<BlockMenuController | undefined>();
	let menuState = $state<BlockMenuState>({
		isOpen: false,
		blockId: null,
		items: [],
		selectedIndex: 0,
		submenu: null,
		submenuItems: [],
		submenuIndex: 0,
		focusReturn: 'document'
	});

	$effect(() => {
		if (!editor || !wrapper) return;
		const menu = createBlockMenuController(editor, { focusReturn: 'document' });
		ctrl = menu;
		menuState = menu.state;
		const off = menu.subscribe((next) => (menuState = next));
		const onOpen = (event: Event) => {
			const detail = (event as CustomEvent<{ blockId?: string }>).detail;
			if (detail?.blockId) menu.open(detail.blockId);
		};
		wrapper.addEventListener('edytor:open-block-menu', onOpen);
		return () => {
			wrapper?.removeEventListener('edytor:open-block-menu', onOpen);
			off();
			menu.destroy();
			ctrl = undefined;
		};
	});
</script>

<div bind:this={wrapper}>
	<Edytor {initial} plugins={[richTextPlugin(), ...plugins]} bind:editor aria-label="Block menu demo" />
</div>

{#if menuState.isOpen && ctrl}
	<div class="palette" role="menu" tabindex="-1" onkeydown={(e) => ctrl?.handleKeyDown(e)}>
		{#each menuState.items as item, i (item.id)}
			<button
				type="button"
				role="menuitem"
				data-selected={i === menuState.selectedIndex}
				data-danger={item.danger}
				disabled={item.disabled}
				onclick={() => ctrl?.activate(item.id)}
			>
				{item.label}
				{#if item.submenu}<span>›</span>{/if}
			</button>
		{/each}
	</div>
{/if}
