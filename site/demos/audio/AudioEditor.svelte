<script lang="ts">
	import {
		Edytor,
		audioPlugin,
		insertAudio,
		richTextPlugin,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let url = $state('');

	const audio = audioPlugin({
		upload: async (file) => URL.createObjectURL(file)
	});

	function addAudio() {
		if (!editor || !url.trim()) return;
		insertAudio(editor, { src: url.trim(), caption: 'Voice memo' });
		url = '';
	}
</script>

<form
	onsubmit={(e) => {
		e.preventDefault();
		addAudio();
	}}
>
	<input bind:value={url} placeholder="https://example.com/clip.mp3" aria-label="Audio URL" />
	<button type="submit">Insert audio</button>
</form>

<Edytor {initial} plugins={[richTextPlugin(), audio, ...plugins]} bind:editor aria-label="Audio demo" />
