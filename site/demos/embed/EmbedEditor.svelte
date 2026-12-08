<script lang="ts">
	import {
		Edytor,
		embedPlugin,
		embedSourceOf,
		insertEmbed,
		onUrlPaste,
		richTextPlugin,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();
	let pasted = $state<{ blockId: string; url: string } | null>(null);

	$effect(() => {
		if (!editor) return;
		return onUrlPaste(editor, (detail) => {
			if (embedSourceOf(detail.url)) pasted = detail;
		});
	});

	function convertToEmbed() {
		if (!editor || !pasted) return;
		insertEmbed(editor, pasted.url);
		pasted = null;
	}
</script>

{#if pasted}
	<div class="strip" role="dialog" aria-label="Embed pasted link">
		<button type="button" onclick={convertToEmbed}>Embed player</button>
		<button type="button" onclick={() => (pasted = null)}>Keep as link</button>
	</div>
{/if}

<Edytor {initial} plugins={[richTextPlugin(), embedPlugin(), ...plugins]} bind:editor aria-label="Embed demo" />
