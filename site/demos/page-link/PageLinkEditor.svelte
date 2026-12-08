<script lang="ts">
	import {
		Edytor,
		pageLinkPlugin,
		richTextPlugin,
		type JsonDoc,
		type PageLinkItem,
		type Plugin,
		type TriggerController,
		type TriggerState
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();

	const pages: PageLinkItem[] = [
		{ id: 'p1', title: 'Roadmap', icon: '🗺️', href: '/pages/p1' },
		{ id: 'p2', title: 'Meeting notes', icon: '📝', href: '/pages/p2' },
		{ id: 'p3', title: 'Design system', icon: '🎨', href: '/pages/p3' }
	];

	let controller = $state.raw<TriggerController<PageLinkItem> | undefined>();
	let menuState = $state<TriggerState<PageLinkItem>>({
		open: false,
		query: '',
		items: [],
		selectedIndex: 0,
		loading: false
	});

	const pageLinks = pageLinkPlugin({
		search: (query) =>
			pages.filter((page) => page.title.toLowerCase().includes(query.trim().toLowerCase())),
		onController: (ctrl) => {
			controller = ctrl;
		}
	});

	$effect(() => {
		if (!controller) return;
		menuState = controller.state;
		return controller.subscribe((next) => (menuState = next));
	});
</script>

<Edytor {initial} plugins={[richTextPlugin(), pageLinks, ...plugins]} aria-label="Page link demo" />

{#if menuState.open && controller}
	<div class="grid" role="listbox" aria-label="Pages">
		{#each menuState.items as page, index (page.id)}
			<button
				type="button"
				class="tile"
				data-selected={menuState.selectedIndex === index}
				onmousedown={(e) => e.preventDefault()}
				onclick={() => {
					if (!controller) return;
					controller.move(index - menuState.selectedIndex);
					controller.choose();
				}}
			>
				<span aria-hidden="true">{page.icon ?? '📄'}</span>
				<span>{page.title}</span>
			</button>
		{:else}
			<div>{menuState.loading ? 'Searching…' : 'No matching pages'}</div>
		{/each}
	</div>
{/if}
