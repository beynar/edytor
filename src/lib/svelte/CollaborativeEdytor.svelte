<script lang="ts">
	import { BROWSER } from 'esm-env';
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { createLocalBackend } from '../core/local.js';
	import { createCrdtBackend } from '../crdt/v9/backend.js';
	import type { DocumentSemanticsConfig } from '../crdt/document.js';
	import { createPresence, type PresenceHandle } from '../crdt/v9/presence.js';
	import { applyRoomAccess, connectSync, type RoomAccess } from '../crdt/v9/sync.js';
	import type { BlockId, DocBackend, Editor, JsonDoc, KeyHandler, Plugin } from '../core/types.js';
	import { BLOCK_ATTR, CONTENT_ATTR } from '../view/domSelection.js';
	import { mountRemoteCarets } from '../view/remoteCarets.js';
	import EdytorView, { type SvelteBlockDef, type SvelteMarkDef } from './EdytorView.svelte';

	let {
		room,
		url,
		offline = true,
		token,
		user,
		initial,
		plugins,
		blocks,
		marks,
		keymap,
		defaultBlockType,
		semantics,
		placeholder,
		readonly = false,
		ssr,
		initialAccess,
		onAccess,
		id,
		'aria-label': ariaLabel,
		'aria-labelledby': ariaLabelledby,
		'aria-describedby': ariaDescribedby,
		class: className = '',
		children,
		editor = $bindable<Editor | undefined>(undefined),
		presence = $bindable<PresenceHandle | undefined>(undefined)
	}: {
		room: string;
		url?: string;
		offline?: boolean;
		token?: string | (() => string | Promise<string>);
		user?: { name: string; color?: string };
		initial?: JsonDoc;
		plugins?: readonly Plugin[];
		blocks?: Record<string, SvelteBlockDef>;
		marks?: Record<string, SvelteMarkDef>;
		keymap?: Record<string, KeyHandler>;
		defaultBlockType?: string;
		semantics?: DocumentSemanticsConfig;
		placeholder?: string;
		readonly?: boolean;
		ssr?: boolean;
		initialAccess?: RoomAccess;
		onAccess?: (access: RoomAccess) => void;
		id?: string;
		'aria-label'?: string;
		'aria-labelledby'?: string;
		'aria-describedby'?: string;
		class?: string;
		children?: Snippet<[{ editor: Editor }]>;
		editor?: Editor;
		presence?: PresenceHandle;
	} = $props();

	let generation = $state(0);
	const roomKey = $derived(`${room}\0${url ?? ''}\0${offline ? 1 : 0}\0${generation}`);

	const makeSession = (): {
		backend: DocBackend;
		sync: ReturnType<typeof connectSync> | null;
	} => {
		if (!BROWSER) {
			return {
				backend: createLocalBackend({ initial }),
				sync: null
			};
		}
		const backend = createCrdtBackend({
			defaultType: defaultBlockType,
			...(semantics !== undefined ? { semantics } : {})
		});
		const sync = connectSync(backend, {
			room,
			url,
			offline,
			token,
			user,
			initialAccess,
			onSynced: () => {
				if (initial && backend.order().length === 0) backend.seed(initial);
			},
			onReseed: () => {
				generation++;
			}
		});
		return { backend, sync };
	};

	let session = $state.raw(untrack(makeSession));
	let lastKey = untrack(() => roomKey);
	let lastToken = untrack(() => token);

	$effect(() => {
		const k = roomKey;
		if (k === lastKey) return;
		lastKey = k;
		const prev = untrack(() => session);
		prev.sync?.destroy();
		prev.backend.destroy();
		session = untrack(makeSession);
		lastToken = untrack(() => token);
	});

	$effect(() => {
		const t = token;
		if (t === lastToken) return;
		lastToken = t;
		untrack(() => session).sync?.setToken(t);
	});

	let wrapper = $state.raw<HTMLDivElement | undefined>(undefined);

	const contentOf = (root: HTMLElement, id: BlockId): HTMLElement | undefined => {
		const blockEl = root.querySelector(`[${BLOCK_ATTR}="${id.replace(/["\\]/g, '\\$&')}"]`);
		return blockEl
			? ([...blockEl.querySelectorAll(`[${CONTENT_ATTR}]`)].find(
					(el) => el.closest(`[${BLOCK_ATTR}]`) === blockEl
				) as HTMLElement | undefined)
			: undefined;
	};

	$effect(() => {
		const ed = editor;
		const host = wrapper;
		const { sync } = session;
		if (!ed || !sync) return;
		const p = createPresence(
			ed,
			sync.awareness,
			untrack(() => user)
		);
		presence = p;
		const editorEl = host?.querySelector('[data-edytor]') as HTMLElement | null;
		const carets =
			host && editorEl ? mountRemoteCarets(ed, host, (id) => contentOf(editorEl, id), p) : null;
		return () => {
			carets?.destroy();
			p.destroy();
			presence = undefined;
		};
	});

	$effect(() => {
		const ed = editor;
		const { sync } = session;
		if (!ed || !sync) return;
		return applyRoomAccess(ed, sync, { readonly, onAccess: (a) => untrack(() => onAccess)?.(a) });
	});

	$effect(() => {
		if (!user || !session.sync) return;
		const prev = session.sync.awareness.getLocalState()?.user as { color?: string } | undefined;
		const color = user.color ?? (typeof prev?.color === 'string' ? prev.color : undefined);
		session.sync.awareness.setLocalStateField('user', {
			name: user.name,
			...(color ? { color } : {})
		});
	});

	onDestroy(() => {
		session.sync?.destroy();
		session.backend.destroy();
	});
</script>

<div style="position:relative" bind:this={wrapper}>
	{#key session.backend}
		<EdytorView
			backend={session.backend}
			{plugins}
			{blocks}
			{marks}
			{keymap}
			{defaultBlockType}
			{placeholder}
			readonly={untrack(() => readonly || initialAccess === 'read' || initialAccess === 'comment')}
			{ssr}
			ssrDoc={initial}
			{id}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledby}
			aria-describedby={ariaDescribedby}
			class={className}
			{children}
			bind:editor
		/>
	{/key}
</div>
