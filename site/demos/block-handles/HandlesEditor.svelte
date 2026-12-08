<script lang="ts">
	import {
		Edytor,
		attachBlockDnd,
		createBlockHandlesController,
		dndPlugin,
		richTextPlugin,
		type BlockHandlesController,
		type BlockHandlesState,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let wrapper = $state.raw<HTMLDivElement | undefined>();
	let handles = $state.raw<BlockHandlesController | undefined>();
	let handleState = $state<BlockHandlesState>({
		blockId: null,
		blockType: null,
		canMoveUp: false,
		canMoveDown: false
	});

	$effect(() => {
		if (!editor || !wrapper) return;
		const host = wrapper.querySelector('[data-edytor]') as HTMLElement | null;
		const ctrl = createBlockHandlesController(editor);
		const dnd = host ? attachBlockDnd(editor, host) : null;
		handles = ctrl;
		handleState = ctrl.state;
		const off = ctrl.subscribe((next) => (handleState = next));
		return () => {
			off();
			dnd?.destroy();
			ctrl.destroy();
			handles = undefined;
		};
	});
</script>

{#if handleState.blockId && handles}
	<div class="bar" role="toolbar" aria-label="Block actions">
		<span class="badge">{handleState.blockType}</span>
		<button type="button" disabled={!handleState.canMoveUp} onclick={() => handles?.moveUp()}>Move up</button>
		<button type="button" disabled={!handleState.canMoveDown} onclick={() => handles?.moveDown()}>Move down</button>
		<button type="button" onclick={() => handles?.duplicate()}>Duplicate</button>
		<button type="button" onclick={() => handles?.remove()}>Delete</button>
	</div>
{/if}

<div bind:this={wrapper}>
	<Edytor {initial} plugins={[richTextPlugin(), dndPlugin(), ...plugins]} bind:editor aria-label="Block handles demo" />
</div>
