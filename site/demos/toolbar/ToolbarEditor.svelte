<script lang="ts">
	import {
		Edytor,
		createToolbarController,
		richTextPlugin,
		setMark,
		type AnchorRect,
		type Editor,
		type JsonDoc,
		type Plugin,
		type ToolbarController,
		type ToolbarState
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let wrapper = $state.raw<HTMLDivElement | undefined>();
	let toolbar = $state.raw<ToolbarController | undefined>();
	let toolbarState = $state<ToolbarState>({
		visible: false,
		marks: {},
		blockType: null,
		collapsed: true,
		activeIndex: 0
	});
	let rect = $state<AnchorRect | null>(null);

	$effect(() => {
		if (!editor) return;
		const ctrl = createToolbarController(editor);
		toolbar = ctrl;
		const sync = (next: ToolbarState) => {
			toolbarState = next;
			const host = wrapper?.querySelector('[data-edytor]') as HTMLElement | null;
			rect = next.visible && host ? ctrl.anchorRect(host) : null;
		};
		sync(ctrl.state);
		const off = ctrl.subscribe(sync);
		return () => {
			off();
			ctrl.destroy();
			toolbar = undefined;
		};
	});

	const highlights = [
		{ name: 'Yellow', value: '#fde68a' },
		{ name: 'Mint', value: '#bbf7d0' },
		{ name: 'Sky', value: '#bae6fd' }
	];
</script>

<div bind:this={wrapper}>
	<Edytor {initial} plugins={[richTextPlugin(), ...plugins]} bind:editor aria-label="Toolbar demo" />
</div>

{#if toolbarState.visible && toolbar && rect}
	<div
		class="pill"
		role="toolbar"
		aria-label="Text formatting"
		style:position="fixed"
		style:top="{Math.max(8, rect.top - 42)}px"
		style:left="{rect.left}px"
		onkeydown={(e) => toolbar?.handleKeyDown(e)}
	>
		<button
			type="button"
			aria-pressed={Boolean(toolbarState.marks.bold)}
			onmousedown={(e) => e.preventDefault()}
			onclick={() => toolbar?.toggleMark('bold')}>B</button
		>
		<button
			type="button"
			aria-pressed={Boolean(toolbarState.marks.italic)}
			onmousedown={(e) => e.preventDefault()}
			onclick={() => toolbar?.toggleMark('italic')}>I</button
		>
		{#each highlights as swatch (swatch.value)}
			<button
				type="button"
				aria-label="Highlight {swatch.name}"
				style:background={swatch.value}
				onmousedown={(e) => e.preventDefault()}
				onclick={() => editor && setMark(editor, 'highlight', swatch.value)}
			>
				&nbsp;
			</button>
		{/each}
		<button
			type="button"
			aria-label="Clear highlight"
			onmousedown={(e) => e.preventDefault()}
			onclick={() => editor && setMark(editor, 'highlight', null)}>✕</button
		>
	</div>
{/if}
