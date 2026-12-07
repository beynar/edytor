<script lang="ts">
	import {
		Edytor,
		filePlugin,
		richTextPlugin,
		safeMediaSrc,
		type BlockRecord,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';
	import type { Snippet } from 'svelte';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();

	const files = filePlugin({
		upload: async (file) => URL.createObjectURL(file)
	});

	type FileBlockProps = { block: BlockRecord; editor: Editor; content: Snippet; children: Snippet };

	const extension = (name: string) => (name.split('.').pop() ?? 'file').slice(0, 4).toUpperCase();
</script>

{#snippet fileRow({ block }: FileBlockProps)}
	{@const href = safeMediaSrc(block.data.src)}
	{@const name = typeof block.data.name === 'string' && block.data.name ? block.data.name : 'Attachment'}
	{#if href}
		<a class="ticket" {href} target="_blank" rel="noopener noreferrer" contenteditable="false">
			<span class="badge">{extension(name)}</span>
			<span class="name">{name}</span>
		</a>
	{/if}
{/snippet}

<Edytor
	{initial}
	plugins={[richTextPlugin(), files, ...plugins]}
	blocks={{ file: { role: { void: true }, snippet: fileRow } }}
	aria-label="File demo"
/>

<style>
	.ticket {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 10px 14px;
		border: 1px dashed #c9a96e;
		border-radius: 10px;
		background: #fdf8ee;
		color: #4a3b1c;
		text-decoration: none;
	}
	.badge {
		padding: 2px 8px;
		border-radius: 6px;
		background: #4a3b1c;
		color: #fdf8ee;
		font: 700 11px/18px ui-monospace, monospace;
	}
	.name {
		font-weight: 600;
	}
</style>
