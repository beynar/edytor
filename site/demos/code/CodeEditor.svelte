<script lang="ts">
	import {
		Edytor,
		CODE_LANGUAGES,
		codePlugin,
		richTextPlugin,
		setCodeLanguage,
		type Editor,
		type JsonDoc
	} from 'edytor';

	let { initial }: { initial?: JsonDoc } = $props();
	let editor = $state.raw<Editor | undefined>();

	function setActiveLanguage(language: string) {
		const sel = editor?.selection;
		if (!editor || sel?.kind !== 'range') return;
		setCodeLanguage(editor, sel.focus.block, language);
	}
</script>

<div class="bar">
	{#each CODE_LANGUAGES.slice(0, 6) as lang (lang.id)}
		<button type="button" onclick={() => setActiveLanguage(lang.id)}>{lang.label}</button>
	{/each}
</div>

<Edytor {initial} plugins={[richTextPlugin(), codePlugin()]} bind:editor aria-label="Code demo" />
