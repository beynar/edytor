<script lang="ts">
	import {
		Edytor,
		insertVideo,
		richTextPlugin,
		videoPlugin,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let url = $state('');

	const video = videoPlugin({
		upload: async (file) => URL.createObjectURL(file)
	});

	function addVideo() {
		if (!editor || !url.trim()) return;
		insertVideo(editor, { src: url.trim(), caption: 'Demo clip' });
		url = '';
	}
</script>

<form
	onsubmit={(e) => {
		e.preventDefault();
		addVideo();
	}}
>
	<input bind:value={url} placeholder="https://example.com/clip.mp4" aria-label="Video URL" />
	<button type="submit">Insert video</button>
</form>

<Edytor {initial} plugins={[richTextPlugin(), video, ...plugins]} bind:editor aria-label="Video demo" />
