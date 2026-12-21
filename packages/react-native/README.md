# @edytor/react-native

[Edytor](https://edytor.dev) runs its editing engine, DOM, IME handling, tables and selection in one local WebView. React Native draws the toolbar, menus and sheets. Changing `docKey` reuses the loaded page and starts a new session.

| Entry                       | Includes                       |      HTML |      Gzip |
| --------------------------- | ------------------------------ | --------: | --------: |
| `@edytor/react-native`      | Local editor                   | 321.3 KiB | 119.4 KiB |
| `@edytor/react-native/full` | CRDT, collaboration and review | 546.3 KiB | 201.6 KiB |

The measurements cover the inlined HTML built with Edytor 10.4.0. Run `pnpm build:surface` to measure a local build. The default entry imports only the local surface. Both pages start offline without a server or a remote asset.

## Install

```sh
npm install @edytor/react-native react-native-webview
```

Use React Native 0.74 or newer and react-native-webview 13 or newer. In Expo, use `npx expo install react-native-webview` for the native peer. The built-in pages include the engine. A custom build needs `edytor` 10.4 or newer in the 10.x series and Vite 6 or newer.

**Upgrading from rc.1** — rebuild custom surfaces and ship the new host and HTML together. `flushDoc()` now rejects on failure. Rooms start locked even with `initialAccess="write"`. Supply a stable, account-specific `storageNamespace` to enable IndexedDB. Long presses in text select words by default.

## Quickstart

```tsx
import { View } from 'react-native';
import { EdytorView, useEdytorBridge, type JsonDoc } from '@edytor/react-native';
import { EdytorChrome } from '@edytor/react-native/chrome';

export function NoteScreen({ noteId, initialDoc }: { noteId: string; initialDoc?: JsonDoc }) {
	const bridge = useEdytorBridge();
	return (
		<View style={{ flex: 1 }}>
			<EdytorView
				bridge={bridge}
				docKey={noteId}
				ready={initialDoc !== undefined}
				initialDoc={initialDoc}
				locale="fr-FR"
				placeholder="Écrivez ici…"
			/>
			<EdytorChrome bridge={bridge} locale="fr-FR" />
		</View>
	);
}
```

`ready={false}` keeps the page mounted without an open session. Supply the correct `initialDoc` before setting it to true. A session reads `initialDoc`, `plugins`, `collab`, locale and extension options once. Include account, organisation, document and any immutable configuration identity in `docKey`. Treat switching that key or setting `ready` to false as leaving a document. Save first as shown below. `autoHeight`, `theme`, `readonly`, `insets` and presence updates apply in place. Keep `surfaceHtml`, `surfaceCsp` and `baseUrl` stable for the lifetime of the page.

### Strict delivery and navigation

`bridge.flush()` resolves with `{ status: 'fresh', docKey, epoch, revision, doc, barrier }`. `flushDoc()` returns only the fresh JSON. A bridge-only snapshot is unavailable while an offline copy is loading. Both methods reject with `BridgeError` if the view is unavailable, the injection fails, the session changes, the process exits, a command fails or the request times out. Handle `error.code` and `error.ref` when present. `bridge.getDoc()` is a cached preview and may be stale. The default request timeout is 8 seconds, configurable via `useEdytorBridge({ timeoutMs })`.

| Stage                                       | What success proves                                                                                                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Editor                                      | The surface finishes any active composition before taking the snapshot. If it cannot settle the IME, delivery fails.                                                         |
| `flush()` or `flush({ barrier: 'bridge' })` | The host received that session's current JSON and revision. Await your own database write separately.                                                                        |
| `flush({ barrier: 'local' })`               | Mode A also completed the IndexedDB transaction for that revision. Requires enabled storage.                                                                                 |
| `flush({ barrier: 'server' })`              | Mode A also reached the WebSocket provider's `saved` state with a writable or suggesting grant and a synced room. It can fail on disconnect, revocation, refusal or timeout. |

Local persistence and room acknowledgement are independent. If both are required, freeze input with `prepareToClose({ barrier: 'local' })` and then await a server flush for the same session. A revision is local to one epoch. In Mode B the app owns its own transport acknowledgements.

`prepareToClose(options)` freezes editing, waits for pending comment writes and performs the selected flush. Call `resumeEditing()` if you abandon the transition. To permanently dispose of the view, `await bridge.flushAndDetach(options)` also waits for the surface's close acknowledgement before disconnecting. Use `prepareToClose` while you still need to save, retry, switch documents or delete local storage. Neither React cleanup nor a background callback can guarantee a final write if the OS kills the process.

This example uses [Expo Router's removal guard](https://docs.expo.dev/router/advanced/prevent-screen-removal/) in SDK 58 and newer. `save` is the application's durable write for a local JSON document. Serialize writes per key and deduplicate by revision within the session if also using autosave.

```tsx
import { useRef, useState } from 'react';
import { usePreventRemove } from 'expo-router';
import type { BridgeClient, FlushReceipt } from '@edytor/react-native';

function useDocumentExit(
	bridge: BridgeClient,
	save: (snapshot: FlushReceipt) => Promise<void>,
	report: (error: unknown) => void
) {
	const [guard, setGuard] = useState(true);
	const leaving = useRef(false);

	async function leave(proceed: () => void) {
		if (leaving.current) return;
		const session = bridge.session;
		if (!session) return proceed();
		leaving.current = true;
		try {
			const snapshot = await bridge.prepareToClose();
			if (session.signal.aborted) return;
			await save(snapshot);
			if (!session.signal.aborted) proceed();
		} catch (error) {
			if (!session.signal.aborted) bridge.resumeEditing();
			report(error);
		} finally {
			leaving.current = false;
		}
	}

	usePreventRemove(guard, ({ repeat }) => {
		void leave(() => {
			setGuard(false);
			repeat();
		});
	});
	return leave;
}
```

For an in-place switch, call `const leave = useDocumentExit(bridge, save, report)` and run `void leave(() => setActiveNote(nextNote))`. Replace the key and loaded data together. On routers using [React Navigation's hook](https://reactnavigation.org/docs/use-prevent-remove/), replay `navigation.dispatch(data.action)` from the callback's `data` after the same barrier succeeds.

`onDocChange(doc, { docKey, epoch })` can deliver a final update from the outgoing session. Route it by the supplied identity, including in an async completion. The normal debounce is 300 ms with a 1000 ms maximum wait (`retainDelayMs` and `retainMaxWaitMs`). Mode A with IndexedDB turns these snapshots off by default. `retainDoc` overrides the default. A renderer restart aborts previous work, changes the epoch and uses the latest retained JSON or CRDT state, local storage and the room as applicable. `onRecovered` reports a completed recovery. Edits that reached none of these stores can be lost.

### Commands and document metadata

```tsx
import { useEdytorDocumentData } from '@edytor/react-native';

const title = useEdytorDocumentData(bridge, (snapshot) => snapshot.data.title);
const snapshot = await bridge.getDocumentData();
const receipt = await bridge.patchDocumentData({ title: 'Rapport', icon: '📄' });
if (!receipt.committed) showUnchanged(receipt.result.access);
const result = await bridge.execute({ name: 'toggleMark', mark: 'bold' });
```

The hook selects from `{ data, changedKeys, origin, revision, access }`. `execute(command)` returns `{ docKey, epoch, committed, revision, result }`. A read, a navigation, a veto or a no-op can return `committed: false`. Check the result for commands that do not edit the document. Errors reject. A commit describes the editing transaction. Use a flush barrier when you need delivery or persistence. `request(command)` returns just the result. `command(command)` sends without waiting.

The imperative `EdytorViewRef` exposes the bridge plus `focus`, `blur`, `toggleMark`, `setBlockType`, `insertText`, `patchBlock`, `undo`, `redo`, `sendCommand`, `execute`, the metadata and close methods, and `exportDoc('json' | 'html' | 'markdown' | 'yjs')`. Use the full surface for CRDT export.

## Prewarming

Use `EdytorPrewarmer` to start the web content process and compile the script off screen.

```tsx
import { EdytorPrewarmer } from '@edytor/react-native';

// At the app's root, or on the screen before the editor's.
// Pass `autoRelease` to free the hidden WebView's RAM once warm.
<EdytorPrewarmer autoRelease onWarm={() => setWarm(true)} />;
```

It mounts a hidden 1×1 WebView that loads `SURFACE_CORE_HTML` (or `FullEdytorPrewarmer` from `@edytor/react-native/full`, or your custom `surfaceHtml`). Inside one screen nothing else is needed: a `docKey` change reuses the live page.

## Custom blocks, Web Components & plugins

Build your surface entry with the definitions from `edytor/core`. This example renders a custom metric block as a Web Component.

```ts
// edytor.surface.ts
import { bootSurface } from '@edytor/react-native/surface';
import type { BlockDef } from 'edytor/core';

class MetricBadge extends HTMLElement {
	set metric(v: { label: string; count: number }) {
		this.textContent = `${v.label}: ${v.count}`;
	}
}
customElements.define('metric-badge', MetricBadge);

const metricBlock: BlockDef = {
	tag: 'div',
	role: { void: true },
	mount(el, { block }) {
		const badge = document.createElement('metric-badge') as MetricBadge;
		const sync = (b: typeof block) => {
			badge.metric = { label: String(b.data?.label ?? ''), count: Number(b.data?.count ?? 0) };
		};
		sync(block);
		el.replaceChildren(badge);
		return { update: sync };
	}
};

bootSurface({
	mode: 'core',
	extend: {
		blocks: { metric: metricBlock },
		commands: {
			refreshMetric: (payload, ctx) => {
				ctx.emit('metricRefreshed', payload);
				return { ok: true };
			}
		}
	}
});
```

Compile one HTML string with the CLI or `buildCustomSurface` from `@edytor/react-native/builder`.

```sh
npx edytor-rn-surface --entry ./edytor.surface.ts --css ./editor.css --out ./src/customSurface.ts --name CUSTOM_SURFACE_HTML
```

Pass the HTML to `EdytorView` and use `onCustomEvent`, `ref.patchBlock` and `ref.requestCustom` to communicate with your extension. Synchronous edits inside a custom command are attributed automatically; async handlers that mutate the document after an `await` should return `commandResult(value, committed)` from `@edytor/react-native/surface` so concurrent typing or overlapping commands cannot affect the command's `committed` receipt.

```tsx
<EdytorView
	surfaceHtml={CUSTOM_SURFACE_HTML}
	onCustomEvent={(event, payload) => {
		/* open a native RN sheet */
	}}
/>
```

## Theme and native chrome

Pass the same theme to the view and chrome. The host writes the initial colours into the HTML before the first paint. Later changes update the page in place. Use `styles` for individual visual slots or `components` for panels and primitives. Each replacement receives the controller state and actions.

```tsx
const theme: EdytorTheme = {
	scheme: scheme === 'dark' ? 'dark' : 'light',
	background: scheme === 'dark' ? '#0b1020' : '#ffffff',
	colors: { primary: '#7c3aed' },
	spacing: { sm: 8, md: 12, lg: 20 },
	radius: { sm: 6, md: 10, lg: 14 },
	typography: { fontFamily: 'Inter', fontSize: 17 }
};

<EdytorView bridge={bridge} theme={theme} />;
<EdytorChrome
	bridge={bridge}
	theme={theme}
	styles={myChromeStyles}
	components={{ Toolbar: MyCustomToolbar }}
	onHaptic={(kind) => kind === 'selection' && Haptics.selectionAsync()}
	renderIcon={(name, color, size) => <MyIcon name={name} color={color} size={size} />}
/>;
```

Use hooks to subscribe only to the slices your app needs. In an app using `FullEdytorView` or a custom surface HTML, import hooks from `@edytor/react-native/full` or `@edytor/react-native/hooks` (never from the package root) so Metro/Hermes bundles only one HTML surface.

```tsx
import { useEdytorToolbar, useEdytorSlash, useEdytorState } from '@edytor/react-native/hooks';

const toolbar = useEdytorToolbar(bridge); // marks, isActive, canUndo, toggleMark, undo, …
const slash = useEdytorSlash(bridge); // open, items, selectedIndex, setQuery, choose, …
const blocks = useEdytorState(bridge, (state) => state.doc.blocks);
```

Also `useEdytorTrigger`, `useEdytorBlockMenu`, `useEdytorTable`, `useEdytorFind`, `useEdytorLink` and `useEdytorLayout`. Each re-renders only when its own slice changes.

## Collaboration and storage

Use `FullEdytorView` (and hooks / `FullEdytorPrewarmer`) from `@edytor/react-native/full`, or supply your custom full HTML to `EdytorViewBase` from `@edytor/react-native/view` so neither default surface HTML is bundled. Turn on `plugins={{ review: true }}` if a room can grant suggestion access.

### Mode A lets the WebView own the connection

```tsx
import { FullEdytorView } from '@edytor/react-native/full';

const storageNamespace = JSON.stringify([organisationId, accountId]);
const docKey = JSON.stringify([organisationId, accountId, roomId]);

<FullEdytorView
	bridge={bridge}
	ready={ticket !== undefined}
	docKey={docKey}
	locale="fr"
	plugins={{ review: true, mention: true, pageLink: true }}
	collab={{
		mode: 'webview',
		room: roomId,
		storageNamespace,
		url: ticket?.url,
		token: ticket?.token,
		expiresAt: ticket?.expiresAt,
		storageUrl: stableServerUrl,
		reseed: 'preserve',
		quota: 'manual'
	}}
	user={{ id: me.id, name: me.name, color: '#7c3aed' }}
	onTokenRequest={({ docKey, signal }) => refreshTicket(docKey, signal)}
	onRefused={(refusal, session) => showRefusal(session.docKey, refusal)}
/>;
```

An online room starts read-only, even when there is no seed. Wait for `accessConfirmed` and `roomSynced` before offering edits. The effective grant also respects the host's `readonly` prop. A server-backed session ignores `initialAccess`. An offline-only session omits `url` and uses local access. Keep `ready` false while awaiting the first ticket to avoid opening an offline-only session by mistake.

Read `useEdytorState(bridge, s => s.collab)` for the following independent signals.

| Field                           | Meaning                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `localReady`                    | The offline copy loaded, or the session has no local provider.                                                           |
| `persistenceState`              | `disabled`, `loading`, `ready`, `saving`, `blocked`, `error` or `clearing`. Check this even when the network is healthy. |
| `accessConfirmed`               | `pending` until a grant arrives, then `read`, `comment`, `suggest` or `write`. Resets on disconnect.                     |
| `access`                        | Effective access in this editor.                                                                                         |
| `connectionState`, `roomSynced` | Connection lifecycle and initial sync of the current socket.                                                             |
| `pendingWrites`, `saved`        | The provider's unacknowledged writes and its acknowledgement state for a synced, writable or suggesting room.            |
| `refusal`                       | The server's refusal code and reason, or `null`.                                                                         |

**Storage isolation.** Without a nonempty `storageNamespace`, the RN preset disables IndexedDB. Use a stable, unambiguous organisation and account identity. `offline: false` also disables storage. `storageUrl` is the logical server identity for cache keys across ticket endpoint changes. It defaults to the first URL. Keep tickets out of this identifier. No legacy unscoped database is imported automatically. Sync any unsent legacy edits under the original identity before migrating a shared device.

Before signing out, stop all sessions using the account. Keep the full WebView and its bridge attached until deletion completes. A blocked delete waits for open database connections and reports the blockage. Treat a timeout as an unconfirmed deletion. On engines without `indexedDB.databases()` use `clearDocument` for each known room.

```ts
await bridge.prepareToClose({ barrier: 'server' }); // Choose the durability required by the app.
bridge.close();
await bridge.clearNamespace(storageNamespace);
// To clear a single document instead, use
// await bridge.clearDocument({ storageNamespace, url: stableServerUrl, room: roomId });
```

The corresponding web helpers are `clearNamespace(namespace, onBlocked?)` and `clearDocument({ storageNamespace, url, room }, onBlocked?)` from `edytor/collab`. They target this wire generation and origin. A local quota failure rejects the local barrier. Free space and retry it to write a complete snapshot.

**Ticket rotation.** The stock socket uses a query token. For a subprotocol ticket use the factory below. The host can return `{ url, token, expiresAt }` from `onTokenRequest(session)` or call `bridge.setCredentials(credentials, session)`. `expiresAt` is Unix time in milliseconds. Expiry or a 4401 response pauses reconnection until credentials arrive. A manual rotation supersedes a pending async result. Failed refreshes leave the room locked.

**Refusals.** With `reseed: 'clear'` (the default), a 4410 clears the successfully loaded local room and opens a new epoch with the latest settings. A failed local read prevents that deletion. With `'preserve'`, export or reconcile the old state and start a new session yourself. A 4413 pauses editing. `quota: 'manual'` lets the app call `bridge.retrySync()` after resolving the room quota issue. `quota: 'readonly'` requires a new session.

### Custom transport, French menus and business atoms

Functions live in the custom surface entry. The app supplies only serializable settings across the bridge. The factory keeps presence, remote carets, review, persistence, the handshake and command routing. Pass `backend` options including the same custom semantics as the room, or use `createCollabFactory(init => options)` for per-session choices.

```ts
import { bootSurface, createCollabFactory } from '@edytor/react-native/surface';
import { defaultSemantics, mergeSemantics } from 'edytor/crdt/edytor';

const semantics = mergeSemantics(defaultSemantics, { roles: { metric: { void: true } } });

bootSurface({
	mode: 'full',
	collab: createCollabFactory({
		backend: { semantics }, // Use the same roles as your room.
		createSocket(url, credentials) {
			// The server and app agree on the subprotocol and ticket encoding.
			if (!credentials.token) throw new Error('Ticket required');
			return new WebSocket(url, ['edytor', credentials.token]);
		},
		onStorageError: (error) => console.warn('Local persistence failed', error)
	}),
	extend: {
		locale: 'fr',
		slashItems: (defaults) =>
			defaults
				.filter((item) => item.id !== 'page')
				.map((item) => (item.id === 'todo' ? { ...item, keywords: ['tâche', 'action'] } : item)),
		blockMenu: (defaults, { editor }) =>
			editor.readonly ? defaults.filter((item) => item.id === 'copyLink') : defaults,
		mention: {
			atomName: 'person',
			render: (el, { atom }) => {
				el.textContent = String(atom.data?.name ?? '');
			},
			onSelect: (editor, item, { block, from, to }) =>
				editor.transact((tx) => {
					tx.splice(block, from, to - from, {
						type: 'person',
						data: { id: item.id, name: item.label }
					});
				})
		}
	}
});
```

Build this entry with `--mode full` and the builder above. When `createSocket` is supplied, the factory passes the ticket separately from the dial URL. If the constructor throws synchronously, the session reports a disconnected state and stays read-only. Supply valid credentials with `bridge.setCredentials` to reconnect in the same epoch. Use a WebSocket-compatible transport or `WebSocketPolyfill` for custom headers. Browser WebSockets support subprotocols and cannot set arbitrary request headers. `onState` and `onStorageError` run in the page.

Use `locale="fr"` on the view, chrome and standalone sheets. This sets HTML language on the page and translates the slash catalogue, colour items, block menus, native actions and editor controls. Slash filtering folds accents before the host receives items. Both `/tâche` and `/tache` find the task. Override individual strings with `labels`. A slash array appends items. A function replaces the catalogue and receives the localized defaults and session context. `blockMenu(items, context)` receives the target `blockId`, current `editor.selection` via `editor` and session signal.

Enable `plugins={{ mention: true, pageLink: true }}` on the view. Supply `onTriggerSearch(trigger, query, session)` returning items with `id` and `label`. The extension's `mention` and `pageLink` options support custom search, `atomName`, `onSelect` and rendering. Choose the canonical atom inside the selection transaction so the suggestion itself contains it. `onOpenPageLink(page, session)` handles page navigation.

### Mode B lets the app own sync

Use `collab={{ mode: 'host', state: savedStateBase64 }}` for a native transport. Route `onCrdtUpdate(updates, ref)` to the transport for `ref.docKey`. Detach the receiving subscription on `bridge.session.signal` abort, and check the captured epoch before calling `bridge.applyCrdtUpdate(bytes)`. Use `await bridge.exportDoc('yjs')` for a full binary snapshot. The app owns persistence, authorization, presence and acknowledgement in this mode. Review also works on the full surface without a network provider.

## Native review and comments

```tsx
import { NativeCommentsSheet, NativeReviewSheet } from '@edytor/react-native/chrome';

<FullEdytorView
	bridge={bridge}
	docKey={docKey}
	locale="fr"
	plugins={{ review: { mode: 'suggest' }, comments: true }}
	commentsStore={store}
/>;
{
	showReview && <NativeReviewSheet bridge={bridge} locale="fr" onClose={close} />;
}
{
	showComments && <NativeCommentsSheet bridge={bridge} locale="fr" onClose={close} />;
}
```

Mount each standalone sheet in the app's overlay. The review sheet navigates to changes, switches edit/suggest mode where permitted and exposes individual decisions including rejection of one's own suggestions. The comments sheet handles creation, replies, resolve/reopen and deletion. The `review` and `comments` bridge slices expose change details, offsets, active items and per-item permissions for custom views.

Implement `CommentsStore` on the host. `list(session)` returns `{ seq, threads }`. `send(request, session)` persists `add`, `reply`, `resolve`, `reopen` or `delete`, returning `{ status: 'applied', change }` or `{ status: 'noop', thread }`. Reject on failure so the optimistic update rolls back. `subscribe(receive, session)` returns an unsubscribe function and can deliver snapshots and sequenced changes. Use `displayName(authorId, session)` and `permissions(thread, session)` for names and actions. Enforce permissions on the server too. Without a store the built-in controller holds threads in memory for the session.

## Keyboard, selection and links

`EdytorChrome` listens to keyboard show, hide and frame changes. It measures the overlap with its container, ignores superseded measurements and combines keyboard and visible chrome height into the editor inset. Pass `onChromeLayout={({ chromeVisible, coveredHeight, keyboardHeight, panel }) => …}` to position app overlays. A link or table sheet keeps the chrome visible even when a native field has focus.

For [react-native-keyboard-controller](https://kirillzyusko.github.io/react-native-keyboard-controller/docs/guides/first-animation), wrap the application with `KeyboardProvider`. In a full-height edge-to-edge container, feed both the animated translation and a numeric overlap to the chrome.

```tsx
import { useEffect, useState } from 'react';
import { useKeyboardAnimation } from 'react-native-keyboard-controller';

const { height } = useKeyboardAnimation();
const [overlap, setOverlap] = useState(0);
useEffect(() => {
	const id = height.addListener(({ value }: { value: number }) => setOverlap(Math.abs(value)));
	return () => height.removeListener(id);
}, [height]);

<EdytorChrome
	bridge={bridge}
	locale="fr"
	keyboardHeight={{ translateY: height, height: overlap }}
	onChromeLayout={setOverlayGeometry}
/>;
```

If Android already shrinks the view via `adjustResize`, subtract the resize from the overlap or leave keyboard handling on `'auto'`. Pass `manageInsets={false}` when your screen already accounts for the complete covered area.

Touch dragging uses `plugins={{ dnd: { handleOnly: true } }}` by default. Long presses in text remain available for native word selection. To opt in to a long press on the body use `handleOnly: false` and tune `longPressMs`, `touchSlop` and `dragThreshold`. An expanded text selection cancels touch pickup. The block menu also offers move up and down.

Route `onOpenPageLink(page, session)` to your page router, `onOpenInternalLink(href, session)` to your relative routes, and `onOpenExternalLink(href, session)` to the operating system according to your app policy. `onOpenLink` remains an external-link fallback. Provide `onCopyBlockLink(blockId, session)` to build the canonical document URL and write it to the native clipboard. Never use the WebView's base URL for a share link.

## Native insertion and protected media

```tsx
<EdytorChrome
	bridge={bridge}
	locale="fr"
	onPickMedia={async (kind, { docKey, signal }) => {
		const asset = await pickAsset(kind);
		if (!asset || signal.aborted) return null;
		const saved = await uploadToDocument(docKey, asset, signal);
		return { src: saved.canonicalPath, name: asset.name };
	}}
	onPickerError={report}
/>;

<EdytorView
	bridge={bridge}
	docKey={docKey}
	mediaResolver={async ({ src }, { docKey, signal, progress }) => {
		if (!src.startsWith('/files/')) return validatePublicSource(src);
		return files.temporaryUrl(docKey, src, { signal, progress });
	}}
	onOpenMedia={(media, session) => openAttachment(session.docKey, media.src)}
/>;
```

The picker accepts `image`, `video`, `audio` and `file`, and returns a canonical source or `null` to cancel. A slash pick consumes its trigger before the native picker opens. The supplied handle captures the block, key, epoch and abort signal. Returning a value asks the chrome to insert it once. Moving the caret does not redirect the insertion. Switching documents, deleting the target or losing write access prevents the write.

For your own asynchronous command, use `const handle = await bridge.beginInsertion(slashItemId)` while the menu is open, then `await handle.insert(block)` in a `try` block and `handle.cancel()` in `finally`. Omit the item ID for a toolbar action.

The resolver receives the canonical `src` or bookmark `url` and reports progress in [0, 1]. Return a signed HTTPS URL, a WebView-readable blob URL or supported data URL (raster image, audio, video, PDF or binary attachment). The surface creates and revokes temporary object URLs for inline attachments. A rejected request shows Retry. Source changes and teardown abort outstanding work. Keep authorization headers in the native file client and restrict it to your trusted endpoints. The stored document and exports keep the original reference. Returning a picker preview URL as the canonical source would persist it.

For a custom web editor, register `mediaPlugin({ mediaResolver: createMediaResolver({ resolve, onOpen }) })` from `edytor/core`. Relative file, audio, video and bookmark sources use that resolver. In React Native, `surfaceCsp="offline"` blocks network connections and frames, including sockets. Supply a complete CSP string for an allowlisted server. Disable iframe playback with `plugins={{ embeds: false }}`, restrict it with a list of provider names, or define providers in `extend.embeds`.

### Equations, bookmarks and embeds

Supply `onEditBlock(edit, session)` on the view to present a native form. Return `{ tex }` for equations, `{ url, title?, description? }` for bookmarks, `{ url }` for embeds, or `null` to cancel. `onLinkPreview(url, session)` can return a title and description. `onBlockEdited(result, session)` reports completion, cancellation or error. To edit an existing block, use `await bridge.execute({ name: 'block.edit', blockId })`. Include `atomId` for an inline equation.

The standard page displays TeX without downloading a renderer. For offline math add `katex` to your custom build, import `katex` and `'katex/dist/katex.min.css'` in the entry, and pass `extend: { equation: { katex } }`. The builder includes the fonts in the HTML.

## Imports and diagnostics

The `/surface` subpath ships ESM with declarations. Import `createBridgeClient` from `@edytor/react-native/bridge`, hooks from `@edytor/react-native/hooks`, `EdytorViewBase`/`EdytorPrewarmerBase` from `@edytor/react-native/view`, and `resolveTheme` or `withSurfaceCsp` from `@edytor/react-native/theme` in Node, Bun, or custom-surface apps to avoid loading default surface HTML or native views. `@edytor/react-native/protocol` provides the v1 envelope, commands, state types and binary codec. Frames carry `docKey` and `epoch`. A callback that can do async work receives a session signal. Check it before applying late results.

`debug` defaults to `__DEV__`. Use Safari's Web Inspector on iOS or `chrome://inspect` on Android. `onError` reports surface errors. The default origin is `https://edytor.local/`. Use a secure room endpoint for that origin.

## Development

From this repository run `pnpm install` and `pnpm package` at the root. In `packages/react-native` run the following against the resulting engine.

```sh
pnpm build:surface
pnpm typecheck
pnpm test
pnpm test:surface
pnpm build
pnpm test:packed
```

The browser tests load the generated HTML on Chromium and WebKit with the actual protocol and a simulated React Native message channel. The packed consumer installs both npm archives outside the repository, typechecks and bundles a custom surface, and loads pure subpaths with Node and Bun. Real platform keyboard behaviour and native file pickers still need device testing.
