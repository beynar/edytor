<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { BlockRecord, Editor, JsonDoc } from '../../lib/core/types.js';
	import { richTextPlugin } from '../../lib/plugins/richText.js';
	import Edytor from '../../lib/svelte/Edytor.svelte';

	let {
		initial,
		onEditor,
		onMarkMount
	}: {
		initial: JsonDoc;
		onEditor: (ed: Editor) => void;
		onMarkMount?: () => void;
	} = $props();

	let editor = $state<Editor | undefined>();
	$effect(() => {
		if (editor) onEditor(editor);
	});
</script>

{#snippet customBold({ value, children }: { value: unknown; children: Snippet })}
	{@const _ = onMarkMount?.()}
	<strong class="custom-svelte-bold" data-weight={String(value)}>{@render children()}</strong>
{/snippet}

{#snippet customCallout({
	block,
	content,
	children
}: {
	block: BlockRecord;
	content: Snippet;
	children: Snippet;
})}
	<aside class="custom-callout" data-tone={String(block.data.tone ?? 'info')}>
		<div class="callout-body">{@render content()}</div>
		<div class="callout-kids">{@render children()}</div>
	</aside>
{/snippet}

<Edytor
	{initial}
	plugins={[richTextPlugin()]}
	marks={{ bold: { snippet: customBold } }}
	blocks={{ callout: { snippet: customCallout } }}
	bind:editor
/>
