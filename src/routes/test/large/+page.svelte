<script lang="ts">
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import {
		Edytor,
		codePlugin,
		columnsPlugin,
		createCrdtBackend,
		dndPlugin,
		richTextPlugin,
		type BlockSpec,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';
	import '$lib/themes/notion.css';

	let { data } = $props();
	const { blocks, cv, peer: withPeer } = untrack(() => data);

	const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor';
	const blockAt = (i: number): BlockSpec => {
		const text = `Block ${i} ${words.slice(0, 20 + ((i * 7) % 50))}`;
		if (i % 25 === 0)
			return { id: `b${i}`, type: 'heading', data: { level: 2 }, runs: [{ text }] };
		if (i % 10 === 3) return { id: `b${i}`, type: 'bullet', runs: [{ text }] };
		if (i % 10 === 7)
			return {
				id: `b${i}`,
				type: 'paragraph',
				runs: [{ text: `${text} ` }, { text: 'bold part', marks: { bold: true } }]
			};
		return { id: `b${i}`, type: 'paragraph', runs: [{ text }] };
	};
	const initial: JsonDoc = {
		children: Array.from({ length: blocks }, (_, i) => blockAt(i))
	};
	const plugins = [richTextPlugin(), codePlugin(), columnsPlugin(), dndPlugin()];

	const start = performance.now();
	const main = createCrdtBackend({ initial });
	const created = performance.now();
	const peer = withPeer ? createCrdtBackend() : undefined;
	if (peer) {
		peer.applyUpdate(main.encodeState(), 'bridge');
		main.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
			if (origin !== 'bridge') peer.applyUpdate(u, 'bridge');
		});
		peer.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
			if (origin !== 'bridge') main.applyUpdate(u, 'bridge');
		});
	}

	let editor = $state<Editor | undefined>();
	let peerEditor = $state<Editor | undefined>();

	onMount(async () => {
		await tick();
		const mounted = performance.now();
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				Object.assign(window, {
					__large: { start, created, mounted, painted: performance.now(), blocks },
					__edytor: editor,
					__peer: peerEditor
				});
			})
		);
	});

	onDestroy(() => {
		main.destroy();
		peer?.destroy();
	});
</script>

<main
	class="edytor-notion"
	class:edytor-long-page={cv}
	style="max-width: 720px; margin: 0 auto; padding: 48px 96px;"
>
	<Edytor bind:editor backend={main} {plugins}>
		<EdytorChrome />
	</Edytor>
	{#if peer}
		<div data-large-peer style="display: none">
			<Edytor bind:editor={peerEditor} backend={peer} {plugins} />
		</div>
	{/if}
</main>
