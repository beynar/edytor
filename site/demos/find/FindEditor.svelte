<script lang="ts">
	import {
		Edytor,
		findControllerOf,
		findPlugin,
		richTextPlugin,
		type BlockId,
		type Editor,
		type FindController,
		type FindState,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let wrapper = $state.raw<HTMLDivElement | undefined>();
	let ctrl = $state.raw<FindController | undefined>();
	let replacement = $state('');
	let findState = $state<FindState>({
		open: false,
		query: '',
		options: { caseSensitive: false, wholeWord: false, regex: false },
		matches: [],
		activeIndex: -1,
		active: null,
		error: null
	});

	$effect(() => {
		if (!editor || !wrapper) return;
		const found = findControllerOf(editor);
		const host = wrapper.querySelector('[data-edytor]') as HTMLElement | null;
		if (!found || !host) return;
		ctrl = found;
		findState = found.state();
		const off = found.subscribe((next) => (findState = next));
		const unmountHighlights = found.mountHighlights(host, (id: BlockId) => {
			const el = host.querySelector(`[data-edytor-block="${CSS.escape(id)}"] [data-edytor-content]`);
			return (el as HTMLElement | null) ?? undefined;
		});
		return () => {
			off();
			unmountHighlights();
			ctrl = undefined;
		};
	});
</script>

{#if findState.open && ctrl}
	<div class="bar" role="search" aria-label="Find and replace">
		<input
			aria-label="Find"
			placeholder="Find…"
			value={findState.query}
			oninput={(e) => ctrl?.setQuery(e.currentTarget.value)}
		/>
		<span>{findState.matches.length ? `${findState.activeIndex + 1} / ${findState.matches.length}` : 'No match'}</span>
		<button
			type="button"
			aria-pressed={findState.options.caseSensitive}
			onclick={() => ctrl?.setQuery(findState.query, { caseSensitive: !findState.options.caseSensitive })}
		>
			Aa
		</button>
		<button type="button" onclick={() => ctrl?.prev()}>↑</button>
		<button type="button" onclick={() => ctrl?.next()}>↓</button>
		<input aria-label="Replace with" placeholder="Replace…" bind:value={replacement} />
		<button type="button" onclick={() => ctrl?.replace(replacement)}>Replace</button>
		<button type="button" onclick={() => ctrl?.replaceAll(replacement)}>All</button>
		<button type="button" onclick={() => ctrl?.close()}>✕</button>
	</div>
{/if}

<div bind:this={wrapper}>
	<Edytor {initial} plugins={[richTextPlugin(), findPlugin(), ...plugins]} bind:editor aria-label="Find demo" />
</div>
