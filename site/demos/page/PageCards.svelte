<script lang="ts">
	import {
		Edytor,
		pagePlugin,
		richTextPlugin,
		type BlockRecord,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';
	import type { Snippet } from 'svelte';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();

	function openPage(data: Record<string, unknown>) {
		const pageId = typeof data.pageId === 'string' ? data.pageId : '';
		if (pageId) console.log('open sub-page', pageId);
	}

	const pages = pagePlugin({ onOpen: (_id, data) => openPage(data) });

	type PageBlockProps = { block: BlockRecord; editor: Editor; content: Snippet; children: Snippet };
</script>

{#snippet pageCard({ block }: PageBlockProps)}
	<button
		type="button"
		class="card"
		contenteditable="false"
		onclick={() => openPage(block.data)}
	>
		<span class="icon" aria-hidden="true">{typeof block.data.icon === 'string' ? block.data.icon : '▤'}</span>
		<span class="title">{typeof block.data.title === 'string' && block.data.title ? block.data.title : 'Untitled'}</span>
		<span class="go" aria-hidden="true">Open →</span>
	</button>
{/snippet}

<Edytor
	{initial}
	plugins={[richTextPlugin(), pages, ...plugins]}
	blocks={{ page: { role: { void: true }, snippet: pageCard } }}
	aria-label="Page demo"
/>

<style>
	.card {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		padding: 8px 12px;
		border: 1px solid #d9d7d2;
		border-left: 4px solid #6b5bd2;
		border-radius: 8px;
		background: #faf9ff;
		color: #2b2850;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	.title {
		flex: 1;
		font-weight: 600;
	}
	.go {
		color: #8a86b8;
		font-size: 12px;
	}
</style>
