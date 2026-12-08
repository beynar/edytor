<script lang="ts">
	import type { Snippet } from 'svelte';
	import { page } from '$app/state';
	import {
		Edytor,
		codePlugin,
		richTextPlugin,
		tablePlugin,
		type BlockRecord,
		type BlockSpec,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';

	let editor = $state<Editor | undefined>();
	$effect(() => {
		(window as unknown as { __EDYTOR__: unknown }).__EDYTOR__ = editor;
	});

	const paragraph = (id: string, text: string): BlockSpec => ({
		id,
		type: 'paragraph',
		runs: [{ text }]
	});
	const cell = (id: string): BlockSpec => ({
		id,
		type: 'tableCell',
		runs: [{ text: id }]
	});
	const docs: Record<string, BlockSpec[]> = {
		table: [
			paragraph('one', 'before the table'),
			{
				id: 'T',
				type: 'table',
				children: [
					{ id: 'R1', type: 'tableRow', children: [cell('a'), cell('b')] },
					{ id: 'R2', type: 'tableRow', children: [cell('c'), cell('d')] },
					{ id: 'R3', type: 'tableRow', children: [cell('e'), cell('f')] }
				]
			},
			paragraph('two', 'after the table')
		],
		code: [
			paragraph('one', 'before the code'),
			{
				id: 'code',
				type: 'code',
				data: { language: 'sql' },
				runs: [{ text: 'select 1' }]
			},
			paragraph('two', 'after the code')
		]
	};
	const initial: JsonDoc = {
		children: docs[page.url.searchParams.get('doc') ?? ''] ?? [
			paragraph('one', 'hello world'),
			paragraph('two', 'second line'),
			paragraph('three', 'third line')
		]
	};
</script>

{#snippet customBold({ value, children }: { value: unknown; children: Snippet })}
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
		<div>{@render content()}</div>
		<div>{@render children()}</div>
	</aside>
{/snippet}

<main>
	<Edytor
		{initial}
		plugins={[richTextPlugin(), tablePlugin(), codePlugin()]}
		marks={{ bold: { snippet: customBold } }}
		blocks={{ callout: { snippet: customCallout } }}
		aria-label="Custom editor"
		bind:editor
	>
		<EdytorChrome />
	</Edytor>
</main>

<style>
	main {
		max-width: 720px;
		margin: 48px auto;
		padding: 0 64px;
	}
</style>
