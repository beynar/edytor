<script lang="ts">
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import {
		Edytor,
		codePlugin,
		columnsPlugin,
		createCrdtBackend,
		createPresence,
		dndPlugin,
		richTextPlugin,
		type BlockSpec,
		type Editor,
		type JsonDoc
	} from '$lib/index.js';
	import {
		Awareness,
		applyAwarenessUpdate,
		encodeAwarenessUpdate
	} from '$lib/crdt/protocols/awareness.js';
	import { BLOCK_ATTR, CONTENT_ATTR } from '$lib/view/domSelection.js';
	import { mountRemoteCarets } from '$lib/view/remoteCarets.js';
	import { EdytorChrome } from '$registry/edytor/chrome/index.js';
	import '$lib/themes/notion.css';

	let { data } = $props();
	const { blocks, cv, peer: withPeer } = untrack(() => data);

	const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor';
	const blockAt = (i: number): BlockSpec => {
		const text = `Block ${i} ${words.slice(0, 20 + ((i * 7) % 50))}`;
		if (i % 25 === 0) return { id: `b${i}`, type: 'heading', data: { level: 2 }, runs: [{ text }] };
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
	const mainAwareness = withPeer ? new Awareness(main.ydoc) : undefined;
	const peerAwareness = peer ? new Awareness(peer.ydoc) : undefined;
	if (peer && mainAwareness && peerAwareness) {
		peer.applyUpdate(main.encodeState(), 'bridge');
		main.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
			if (origin !== 'bridge') peer.applyUpdate(u, 'bridge');
		});
		peer.ydoc.on('update', (u: Uint8Array, origin: unknown) => {
			if (origin !== 'bridge') main.applyUpdate(u, 'bridge');
		});
		mainAwareness.on('update', ({ added, updated, removed }, origin) => {
			if (origin === 'bridge') return;
			applyAwarenessUpdate(
				peerAwareness,
				encodeAwarenessUpdate(mainAwareness, [...added, ...updated, ...removed]),
				'bridge'
			);
		});
		peerAwareness.on('update', ({ added, updated, removed }, origin) => {
			if (origin === 'bridge') return;
			applyAwarenessUpdate(
				mainAwareness,
				encodeAwarenessUpdate(peerAwareness, [...added, ...updated, ...removed]),
				'bridge'
			);
		});
	}

	let mainEl = $state.raw<HTMLElement | undefined>();
	let editor = $state<Editor | undefined>();
	let peerEditor = $state<Editor | undefined>();

	$effect(() => {
		if (!withPeer || !editor || !peerEditor || !mainEl || !mainAwareness || !peerAwareness) return;
		const pMain = createPresence(editor, mainAwareness, { name: 'Main' });
		const pPeer = createPresence(peerEditor, peerAwareness, { name: 'Peer', color: '#2563eb' });
		const editorEl = mainEl.querySelector('[data-edytor]') as HTMLElement | null;
		const contentOf = (id: string): HTMLElement | undefined => {
			if (!editorEl) return undefined;
			const blockEl = editorEl.querySelector(`[${BLOCK_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`);
			return blockEl
				? ([...blockEl.querySelectorAll(`[${CONTENT_ATTR}]`)].find(
						(el) => el.closest(`[${BLOCK_ATTR}]`) === blockEl
					) as HTMLElement | undefined)
				: undefined;
		};
		const carets = editorEl ? mountRemoteCarets(editor, mainEl, contentOf, pMain) : null;
		return () => {
			carets?.destroy();
			pMain.destroy();
			pPeer.destroy();
		};
	});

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
		mainAwareness?.destroy();
		peerAwareness?.destroy();
		main.destroy();
		peer?.destroy();
	});
</script>

<main
	bind:this={mainEl}
	class="edytor-notion"
	class:edytor-long-page={cv}
	style="position: relative; max-width: 720px; margin: 0 auto; padding: 48px 96px;"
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
