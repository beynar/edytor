<script lang="ts">
	import {
		Edytor,
		equationPlugin,
		insertEquation,
		richTextPlugin,
		setEquationTex,
		type Editor,
		type JsonDoc
	} from 'edytor';

	let { initial }: { initial?: JsonDoc } = $props();
	let editor = $state.raw<Editor | undefined>();
	let wrapper = $state.raw<HTMLDivElement | undefined>();
	let editingBlockId = $state<string | null>(null);
	let tex = $state('');

	$effect(() => {
		if (!wrapper) return;
		const onOpen = (event: Event) => {
			const detail = (event as CustomEvent<{ blockId?: string; atomId?: string }>).detail;
			if (!editor || !detail?.blockId || detail.atomId) return;
			const blk = editor.doc.block(detail.blockId);
			if (blk?.type !== 'equation') return;
			editingBlockId = blk.id;
			tex = String(blk.data.tex ?? '');
		};
		wrapper.addEventListener('edytor:open-equation', onOpen);
		return () => wrapper?.removeEventListener('edytor:open-equation', onOpen);
	});

	function updateTex(next: string) {
		tex = next;
		if (editor && editingBlockId) setEquationTex(editor, editingBlockId, next);
	}
</script>

<button type="button" onclick={() => editor && insertEquation(editor, 'a^2 + b^2 = c^2')}>
	Insert equation
</button>

<div bind:this={wrapper}>
	<Edytor {initial} plugins={[richTextPlugin(), equationPlugin()]} bind:editor />
</div>

{#if editingBlockId}
	<div role="dialog" aria-label="Equation">
		<textarea
			aria-label="TeX"
			rows={2}
			value={tex}
			oninput={(e) => updateTex(e.currentTarget.value)}
		></textarea>
		<button type="button" onclick={() => (editingBlockId = null)}>Done</button>
	</div>
{/if}
