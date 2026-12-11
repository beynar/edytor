<script lang="ts">
	import { onDestroy } from 'svelte';
	import {
		Edytor,
		createCrdtBackend,
		createPresence,
		createWebsocketSync,
		mountRemoteCarets,
		type BlockId,
		type Editor,
		type MediaPluginOptions
	} from 'edytor';
	import { aiPlugin, getProposals, type Proposal, type ProposalsController } from 'edytor/ai';
	import { Awareness } from 'edytor/crdt/edytor';
	import { demoDocument } from './demo-document';
	import { EdytorChrome, defaultSlashItems, edytorPlugins } from '$registry/edytor/chrome/index.js';
	import 'edytor/themes/notion.css';
	import '$registry/edytor/chrome/tokens.css';
	import './live-editor.css';
	import { aiSlashItems, askAI } from './ai-demo';

	/** The public demo room (site/room): one shared document per UTC day. */
	const SERVER = 'wss://edytor-room.beynar.workers.dev/rooms';
	/**
	 * The server render (prerendered at build time) shows the seed document and
	 * opens nothing, so what depends on the browser (today's room, the guest id,
	 * a random name) is read only there; the room's label shows once mounted, so
	 * the server and hydrated markup agree.
	 */
	const browser = typeof window !== 'undefined';
	const room = browser ? `demo-${new Date().toISOString().slice(0, 10)}` : 'demo';
	let roomLabel = $state('');
	$effect(() => {
		roomLabel = room;
	});

	const NAMES = ['Ada', 'Grace', 'Alan', 'Linus', 'Margaret', 'Tim', 'Barbara', 'Dennis', 'Radia', 'Ken'];
	const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d'];
	const pick = <T,>(items: T[]) => items[Math.floor(Math.random() * items.length)]!;

	/** A stable guest id per browser: the room binds this browser's edits to it. */
	const guestId = () => {
		try {
			const saved = localStorage.getItem('edytor-demo-guest');
			if (saved) return saved;
			const id = crypto.randomUUID();
			localStorage.setItem('edytor-demo-guest', id);
			return id;
		} catch {
			return crypto.randomUUID();
		}
	};

	const guest = browser ? guestId() : 'server';
	/** The actor id is the user id the demo room's `authorize` gives this guest (`guest:<id>`). */
	const actor = { id: `guest:${guest}`, name: `${pick(NAMES)} (guest)`, color: pick(COLORS) };

	const backend = createCrdtBackend(browser ? undefined : { initial: demoDocument });
	const awareness = new Awareness(backend.ydoc);
	awareness.setLocalStateField('user', { name: actor.name, color: actor.color });

	let editor = $state.raw<Editor | undefined>();
	let proposalsCtrl = $state.raw<ProposalsController | null>(null);
	let editorContainer = $state.raw<HTMLDivElement | undefined>();

	const toBarState = (list: readonly Proposal[]) => ({
		suggesting: false,
		items: list.map((p) => ({
			id: p.id,
			mode: 'local' as const,
			streaming: p.status === 'streaming',
			label: p.label ?? 'AI',
			canAccept: !p.stale,
			canReject: true
		}))
	});

	const chromeSuggestions = $derived.by(() => {
		const ctrl = proposalsCtrl;
		if (!ctrl) return null;
		return {
			get state() {
				return toBarState(ctrl.list());
			},
			accept: (id: string) => ctrl.accept(id),
			reject: (id: string) => ctrl.reject(id),
			canAccept: (id?: string) => (id ? !ctrl.get(id)?.stale : true),
			canReject: () => true,
			subscribe: (fn: (s: ReturnType<typeof toBarState>) => void) =>
				ctrl.subscribe((list) => fn(toBarState(list)))
		};
	});

	/** Everyone here, from presence: Notion's avatar stack. */
	let people = $state<Array<{ id: number; name: string; color: string }>>([]);

	$effect(() => {
		if (!browser) return;
		const sync = createWebsocketSync({ server: SERVER, room, params: { guest } });
		const stop = sync({
			doc: backend.ydoc,
			awareness,
			synced: () => {
				if (backend.order().length === 0) backend.seed(demoDocument);
			}
		});
		const read = () => {
			people = [...awareness.getStates()].map(([id, state]) => {
				const user = state?.user as { name?: unknown; color?: unknown } | undefined;
				return {
					id,
					name: String(user?.name ?? 'Guest'),
					color: String(user?.color ?? '#a19e99')
				};
			});
		};
		read();
		awareness.on('change', read);
		return () => {
			awareness.off('change', read);
			if (typeof stop === 'function') void stop();
		};
	});

	const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
		const blockEl = root.querySelector(`[data-edytor-block="${id.replace(/["\\]/g, '\\$&')}"]`);
		return blockEl
			? ([...blockEl.querySelectorAll('[data-edytor-content]')].find(
					(el) => el.closest('[data-edytor-block]') === blockEl
				) as HTMLElement | undefined)
			: undefined;
	};

	$effect(() => {
		const ed = editor;
		const host = editorContainer;
		if (!ed || !browser) return;
		const presence = createPresence(ed, awareness, { name: actor.name, color: actor.color });
		const editorEl = host?.querySelector('[data-edytor]') as HTMLElement | null;
		const carets =
			host && editorEl ? mountRemoteCarets(ed, host, (id) => contentOf(editorEl, id), presence) : null;
		const ctrl = getProposals(ed) ?? null;
		ctrl?.attachHost(editorEl);
		proposalsCtrl = ctrl;
		return () => {
			carets?.destroy();
			presence.destroy();
			ctrl?.attachHost(null);
			proposalsCtrl = null;
		};
	});

	onDestroy(() => {
		awareness.destroy();
		backend.destroy();
	});

	/**
	 * A dropped or pasted image goes into the shared page itself, as a `data:` URL
	 * every visitor of the room sees (the demo has no file storage); a larger file
	 * is refused.
	 */
	const MAX_IMAGE = 200 * 1024;
	const inlineImage: NonNullable<MediaPluginOptions['upload']> = (file) =>
		new Promise((resolve, reject) => {
			if (!file.type.startsWith('image/') || file.size > MAX_IMAGE)
				return reject(new Error('The demo takes images up to 200 KB.'));
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result));
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(file);
		});

	const plugins = [
		...edytorPlugins({
			upload: inlineImage,
			comments: false
		}),
		aiPlugin()
	];
	const slashItems = [...defaultSlashItems(), ...aiSlashItems(() => proposalsCtrl)];
</script>

<div class="live-editor-frame edytor-notion">
	<div class="live-editor-bar">
		<span class="live-crumb">🌱 Edit this page with everyone</span>
		<span class="live-room" title="One shared page per day">{roomLabel}</span>
		<span class="live-people">
			{#each people.slice(0, 5) as person (person.id)}
				<span class="live-avatar" style:background={person.color} title={person.name}
					>{person.name.slice(0, 1)}</span
				>
			{/each}
		</span>
		<span class="live-count"
			>Live · {Math.max(1, people.length)} {people.length > 1 ? 'people' : 'person'} editing</span
		>
		<button
			type="button"
			class="live-ai"
			title="A canned AI draft, shown only to you until you accept it"
			onmousedown={(event) => event.preventDefault()}
			onclick={() => editor && proposalsCtrl && askAI(editor, proposalsCtrl)}>✦ Ask AI</button
		>
	</div>
	<div class="live-editor" style="position:relative" bind:this={editorContainer}>
		<Edytor {backend} {plugins} bind:editor aria-label="Edit this page with everyone">
			<EdytorChrome
				slashMenu={slashItems}
				suggestions={chromeSuggestions}
				marquee={{ container: '.live-editor' }}
				upload={inlineImage}
			/>
		</Edytor>
	</div>
</div>

<style>
	.live-editor-frame {
		overflow: hidden;
		border: 1px solid var(--border);
		border-radius: 1.25rem;
		background: var(--background);
		color: var(--foreground);
		box-shadow:
			0 1px 2px rgb(0 0 0 / 0.06),
			0 12px 40px -12px rgb(0 0 0 / 0.18);
		text-align: left;
	}
	.live-editor-bar {
		display: flex;
		align-items: center;
		gap: 10px;
		height: 44px;
		padding: 0 12px 0 16px;
		border-bottom: 1px solid var(--border);
		font-size: 14px;
		color: var(--foreground);
	}
	.live-crumb {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.live-room {
		color: var(--muted-foreground);
		font-size: 12px;
	}
	.live-people {
		display: flex;
		margin-left: auto;
		padding-left: 5px;
	}
	.live-avatar {
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		margin-left: -5px;
		border-radius: 999px;
		box-shadow: 0 0 0 2px var(--background);
		color: #fff;
		font-size: 11px;
		font-weight: 600;
	}
	.live-count {
		color: var(--muted-foreground);
		white-space: nowrap;
	}
	.live-ai {
		height: 28px;
		padding: 0 10px;
		border: 0;
		border-radius: 6px;
		background: rgba(35, 131, 226, 0.1);
		color: #2383e2;
		font: inherit;
		font-size: 13px;
		font-weight: 500;
		white-space: nowrap;
		cursor: pointer;
	}
	.live-ai:hover {
		background: rgba(35, 131, 226, 0.18);
	}
	:global(:root[data-theme='dark']) .live-ai {
		background: rgba(96, 165, 250, 0.15);
		color: #60a5fa;
	}
	:global(:root[data-theme='dark']) .live-ai:hover {
		background: rgba(96, 165, 250, 0.24);
	}
	/* The page grows with its content, up to twice the viewport's height, then scrolls. */
	.live-editor {
		max-height: 200vh;
		overflow-y: auto;
		padding: 36px 56px 40px 72px;
	}
	@media (max-width: 640px) {
		.live-room,
		.live-crumb {
			display: none;
		}
		.live-editor {
			padding: 20px 16px 24px 52px;
		}
	}
</style>
