<script lang="ts">
	import {
		Edytor,
		imagePlugin,
		insertImage,
		richTextPlugin,
		setBlockData,
		setImageWidth,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let draftUrl = $state('');

	const image = imagePlugin({
		upload: async (file) => URL.createObjectURL(file)
	});

	function addFromUrl() {
		if (!editor || !draftUrl.trim()) return;
		insertImage(editor, { src: draftUrl.trim(), alt: 'Embedded image', width: 480 });
		draftUrl = '';
	}

	function alignSelected(align: 'left' | 'center' | 'right') {
		if (!editor || editor.selection?.kind !== 'blocks') return;
		const id = editor.selection.ids[0];
		if (id && editor.doc.block(id)?.type === 'image') {
			setBlockData(editor, id, { align });
		}
	}

	function resetWidth() {
		if (!editor || editor.selection?.kind !== 'blocks') return;
		const id = editor.selection.ids[0];
		if (id) setImageWidth(editor, id, null);
	}
</script>

<div class="bar">
	<input bind:value={draftUrl} placeholder="https://example.com/photo.jpg" aria-label="Image URL" />
	<button type="button" onclick={addFromUrl}>Insert</button>
	<button type="button" onclick={() => alignSelected('left')}>Left</button>
	<button type="button" onclick={() => alignSelected('center')}>Center</button>
	<button type="button" onclick={() => alignSelected('right')}>Right</button>
	<button type="button" onclick={resetWidth}>Auto width</button>
</div>

<Edytor {initial} plugins={[richTextPlugin(), image, ...plugins]} bind:editor aria-label="Image demo" />
