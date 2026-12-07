<script lang="ts">
	import {
		Edytor,
		bookmarkPlugin,
		insertBookmark,
		richTextPlugin,
		safeWebUrl,
		type BlockRecord,
		type Editor,
		type JsonDoc,
		type Plugin
	} from 'edytor';
	import type { Snippet } from 'svelte';

	let { initial, plugins = [] }: { initial?: JsonDoc; plugins?: Plugin[] } = $props();
	let editor = $state.raw<Editor | undefined>();

	type BookmarkProps = { block: BlockRecord; editor: Editor; content: Snippet; children: Snippet };

	const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, '');

	async function addUnfurledBookmark(url: string) {
		if (!editor) return;
		const safe = safeWebUrl(url);
		if (!safe) return;
		const host = hostOf(safe);
		insertBookmark(editor, {
			url: safe,
			title: `A page on ${host}`,
			description: `Preview metadata fetched for ${host}.`
		});
	}
</script>

{#snippet bookmarkCard({ block }: BookmarkProps)}
	{@const href = safeWebUrl(block.data.url)}
	{#if href}
		<a class="card" {href} target="_blank" rel="noopener noreferrer" contenteditable="false">
			<span class="host">{hostOf(href)}</span>
			<strong>{typeof block.data.title === 'string' ? block.data.title : href}</strong>
			{#if typeof block.data.description === 'string' && block.data.description}
				<span class="about">{block.data.description}</span>
			{/if}
		</a>
	{/if}
{/snippet}

<button type="button" onclick={() => void addUnfurledBookmark('https://edytor.dev')}>
	Insert bookmark
</button>

<Edytor
	{initial}
	plugins={[richTextPlugin(), bookmarkPlugin(), ...plugins]}
	blocks={{ bookmark: { role: { void: true }, snippet: bookmarkCard } }}
	bind:editor
	aria-label="Bookmark demo"
/>

<style>
	.card {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 12px 16px;
		border: 1px solid #e3d5b8;
		border-left: 4px solid #d98e04;
		border-radius: 8px;
		background: #fffaf0;
		color: #3b2f14;
		text-decoration: none;
	}
	.host {
		font: 600 11px/1 ui-monospace, monospace;
		text-transform: uppercase;
		color: #a86c00;
	}
	.about {
		font-size: 13px;
		color: #6b5a36;
	}
</style>
