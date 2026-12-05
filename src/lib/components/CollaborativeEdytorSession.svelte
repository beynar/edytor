<script lang="ts" module>
	import type { EdytorProps } from './Edytor.svelte';
	import { SyncRefusedError } from '../crdt/providers/room.js';
	import type { WebsocketSyncOptions } from '$lib/collaboration/index.js';
	import type { PresenceOptions } from '$lib/collaboration/awarenessSelection.js';

	export type CollaborativeEdytorProps = EdytorProps & {
		/**
		 * What this view shares of its selection with peers (`share`: `'caret'`,
		 * `'block'` or `'none'`) and how often (`throttle`, ms). Follows changes.
		 */
		presence?: PresenceOptions;
		/**
		 * The document's id. Alone: a local IndexedDB copy under that name. With
		 * `server`: the room on that server, plus the local copy (1 to 256
		 * characters, not `.` or `..`, with no lone surrogate: another id is
		 * refused `4400` through `onSyncRefused`, never dialed). Read once.
		 */
		room?: string;
		/** The sync server's base URL (`wss://…/rooms`); the view dials `<server>/<room>`. Read once. */
		server?: string;
		/** Query parameters sent with each dial (auth token…). Updates reach the next reconnect. */
		params?: Record<string, string>;
		/**
		 * With `server`: the room closed the connection with `4401` (expired
		 * credentials). Pass fresh `params` before the redial, due in `nextRetryMs`.
		 */
		onSyncExpired?: WebsocketSyncOptions['onExpired'];
		/**
		 * The server refused a provider of this view's document for good (see
		 * `document.syncRefusal`): a refusal standing at mount, then each new one.
		 */
		onSyncRefused?: (refusal: SyncRefusedError) => void;
		/**
		 * Keep the view read-only, and seed nothing, until its document was
		 * fetched once (a provider synced): a first visit offline shows no
		 * `value` that the room's content would later duplicate. For the
		 * document this view owns (with `document`, set it there). Read once.
		 */
		requireHydration?: boolean;
	};
</script>

<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { DEV } from 'esm-env';
	import type { EdytorContext } from './Edytor.svelte';
	import EdytorView from './EdytorView.svelte';
	import { createViewDocument } from '../crdt/document.js';
	import { CLOSE, validRoomId } from '../crdt/providers/room.js';
	import type { EdytorSync } from '$lib/collaboration/index.js';
	import { DEFAULT_PRESENCE_THROTTLE } from '$lib/collaboration/awarenessSelection.js';
	import { createIndexeddbSync, createWebsocketSync } from '$lib/collaboration/providers.js';
	import { createPresencePlugin } from '$lib/plugins/presence/presencePlugin.js';
	import { brandOf } from '$lib/plugins/brand.js';

	const invalidRoom = (persistName: string): EdytorSync =>
		Object.assign(
			({ failed, attach }: Parameters<EdytorSync>[0]) => {
				const release =
					typeof indexedDB === 'undefined' ? undefined : attach?.(createIndexeddbSync(persistName));
				failed?.(new SyncRefusedError(CLOSE.invalidDocument, 'invalid document id'), undefined);
				return release ?? undefined;
			},
			{ bound: Infinity }
		);

	let {
		edytor = $bindable(),
		document: edytorDocument,
		actor,
		requireHydration,
		presence,
		plugins: userPlugins,
		sync,
		room,
		server,
		params,
		onSyncExpired,
		onSyncRefused,
		value,
		adopt,
		rebuild,
		...rest
	}: CollaborativeEdytorProps & {
		rebuild?: () => void;
		adopt?: (view: EdytorContext) => void;
	} = $props();

	const ownedDoc = untrack(() => edytorDocument === undefined);
	const doc = untrack(() => {
		if (edytorDocument !== undefined) {
			if (DEV && (actor !== undefined || requireHydration !== undefined)) {
				throw new Error(
					'EdytorOptions: `document` cannot be combined with `actor`/`requireHydration`: set them on the document.'
				);
			}
			return edytorDocument;
		}
		return createViewDocument({ actor, requireHydration });
	});

	const dialParams: Record<string, string> = untrack(() => ({ ...params }));
	$effect(() => {
		for (const key of Object.keys(dialParams)) delete dialParams[key];
		Object.assign(dialParams, params);
	});

	const initialSync = untrack((): EdytorSync | undefined => {
		if (typeof window === 'undefined') return undefined;
		if (sync || room === undefined) return sync;
		if (server === undefined) return createIndexeddbSync(room);
		const persistName = `edytor:${actor ? `${actor.id}@` : ''}${server.replace(/\/+$/, '')}/${room}`;
		if (!validRoomId(room)) return invalidRoom(persistName);
		return createWebsocketSync({
			server,
			room,
			params: dialParams,
			onExpired: (state) => onSyncExpired?.(state),
			persistName
		});
	});

	const ownPresence = untrack(() => !(userPlugins ?? []).some((p) => brandOf(p) === 'presence'));
	const initialPlugins = untrack(() => {
		const list = userPlugins ?? [];
		return ownPresence ? [...list, createPresencePlugin(presence)] : list;
	});

	let offRefused: (() => void) | undefined;
	onMount(() => {
		const refusal = doc.syncRefusal;
		offRefused = doc.onSyncRefused((next) => {
			onSyncRefused?.(next);
			if (next.code === CLOSE.reseeded && !edytorDocument) rebuild?.();
		});
		if (refusal) {
			try {
				onSyncRefused?.(refusal);
			} catch (error) {
				console.error('[edytor] onSyncRefused failed; continuing', error);
			}
		}
	});
	onDestroy(() => {
		offRefused?.();
	});

	$effect(() => {
		if (!edytor?.presence || (!ownPresence && presence === undefined)) return;
		edytor.presence.throttle = presence?.throttle ?? DEFAULT_PRESENCE_THROTTLE;
		edytor.presence.share = presence?.share ?? 'caret';
	});
</script>

<EdytorView
	{...rest}
	{value}
	document={doc}
	ownDocument={ownedDoc}
	hasSync={Boolean(sync) || room !== undefined}
	sync={initialSync}
	plugins={initialPlugins}
	makeSnapshotDocument={createViewDocument}
	adopt={(view) => {
		edytor = view;
		adopt?.(view);
	}}
/>
