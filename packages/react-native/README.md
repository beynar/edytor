# @edytor/react-native

[Edytor](https://edytor.dev) in a React Native app: the real editor in a local WebView, with chrome made of native views.

- **The editor is the web one.** The engine, its view, IME handling, tables, find, undo and every headless controller run in a WebView that loads one inlined HTML string. No server, no network request, no asset to host.
- **The chrome is native.** The toolbar, the slash menu, the block menu, the table, link and find sheets are React Native views. They draw the state the editor reports and send commands back. They hold no editing rule of their own, so they cannot disagree with the editor.
- **One WebView per screen, reused.** Changing `docKey` opens another document in the same page in a few milliseconds, without a reload.

|                                                                       | Raw      | Gzip     |
| --------------------------------------------------------------------- | -------- | -------- |
| `@edytor/react-native` (`core` surface — local documents)             | 282.6 KB | 104.6 KB |
| `@edytor/react-native/full` (`full` surface — CRDT, sync, suggesting) | 503.4 KB | 185.0 KB |

Both surfaces hold no Svelte and no React, and the default entry only imports `core` (local apps never bundle `full`). The numbers are for Edytor 10.3.0; `pnpm build:surface` prints them again.

## Install

```sh
npm install @edytor/react-native react-native-webview
```

`react-native-webview` 13 or later, React Native 0.74 or later. With Expo: `npx expo install react-native-webview`. The package has no runtime dependency.

## Quickstart

```tsx
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { EdytorView, useEdytorBridge, type JsonDoc } from '@edytor/react-native';
import { EdytorChrome } from '@edytor/react-native/chrome';

const initialDoc: JsonDoc = {
	children: [{ type: 'paragraph', runs: [{ text: 'Hello from React Native' }] }]
};

export function NoteScreen({ noteId }: { noteId: string }) {
	const bridge = useEdytorBridge();
	const [doc, setDoc] = useState(initialDoc);
	return (
		<View style={{ flex: 1 }}>
			<EdytorView
				bridge={bridge}
				docKey={noteId}
				initialDoc={doc}
				placeholder="Write something…"
				onDocChange={setDoc}
				onOpenLink={(href) => Linking.openURL(href)}
			/>
			<EdytorChrome bridge={bridge} />
		</View>
	);
}
```

`initialDoc` is read when `docKey` changes: the view owns the document while it is open and reports it with `onDocChange` (debounced, and once more when the document is left). `EdytorChrome` goes last in the view that holds the editor: it docks itself at the bottom, above the keyboard.

### The view's handle

```tsx
const ref = useRef<EdytorViewRef>(null);

ref.current?.focus();
ref.current?.toggleMark('bold');
ref.current?.setBlockType('quote');
const markdown = await ref.current?.exportDoc('markdown'); // 'json' | 'html' | 'markdown' | 'yjs'
ref.current?.sendCommand({ name: 'table.insert', rows: 3, cols: 3 });
```

`sendCommand` takes any command of the protocol (`HostCommand`); `request` does the same and resolves with what the command returned, or rejects with a `BridgeError` (`timeout`, `reset`, `crashed`, `destroyed`, `command`).

## Prewarming

The first WebView of an app pays for starting the web content process and compiling the editor's script. `<EdytorPrewarmer>` pays it early, off screen:

```tsx
import { EdytorPrewarmer } from '@edytor/react-native';

// At the app's root, or on the screen before the editor's.
// Pass `autoRelease` to free the hidden WebView's RAM once warm.
<EdytorPrewarmer autoRelease onWarm={() => setWarm(true)} />;
```

It mounts a hidden 1×1 WebView that loads `SURFACE_CORE_HTML` (or `FullEdytorPrewarmer` from `@edytor/react-native/full`, or your custom `surfaceHtml`). Inside one screen nothing else is needed: a `docKey` change reuses the live page.

## Custom blocks, Web Components & plugins

Build your own surface entry with the exact same `edytor/core` API as Svelte and React (`BlockDef`, `MarkDef`, `AtomDef`, `Plugin`, `SlashItem`, HTML Custom Elements via `customElements.define`, and full CSS):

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

Compile it to a single zero-network HTML string with the CLI or JS API (`@edytor/react-native/builder`):

```sh
npx edytor-rn-surface --entry ./edytor.surface.ts --css ./editor.css --out ./src/customSurface.ts --name CUSTOM_SURFACE_HTML
```

Then pass it to `<EdytorView>` and talk to it via `onCustomEvent`, `ref.patchBlock`, and `ref.requestCustom`:

```tsx
<EdytorView
	surfaceHtml={CUSTOM_SURFACE_HTML}
	onCustomEvent={(event, payload) => {
		/* open a native RN sheet */
	}}
/>
```

## Three-tier theming & Chrome customization

1. **Tier 1 — Unified tokens (`EdytorTheme`):** pass one shared `theme` object (colours, `spacing`, `radius`, `typography`, `vars`, `fonts`) to both `<EdytorView>` and `<EdytorChrome>`. Both match automatically with zero dark-mode flash.
2. **Tier 2 — Full stylesheets:** pass `styles` (`ChromeStyles`, a `StyleSheet.create` map of every bar, button, sheet, row and input slot) to `<EdytorChrome>` and pass `--css` / `css` to `buildCustomSurface` for full surface CSS.
3. **Tier 3 — Full component replacement:** pass `components` (`ChromeComponents`) to `<EdytorChrome>` to replace any panel (`Toolbar`, `SlashSheet`, `TriggerMenu`, `BlockActionSheet`, `TableSheet`, `LinkSheet`, `FindBar`) or atomic primitive (`ToolbarButton`, `MenuRow`, `Sheet`, `TextButton`) — each receives strongly-typed controller state, ready-to-call actions and the resolved `chrome` context.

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

- **No flash.** The theme is written into the HTML string before the WebView loads it, and the WebView's own background takes the same colour: the first frame is already dark. A later change goes over the bridge and restyles the page in place.
- **Safe values only.** Every runtime theme value passes a sanitizer on the host and again in the page. A value that could leave its declaration (`;`, `}`, `<`, a comment, `url(`) is dropped and the default kept.
- **120fps performance.** Scrolling emits zero bridge messages unless `autoHeight` or `useEdytorLayout` is active; ordinary typing never re-renders `<NativeToolbar>`; iOS keyboard motion runs on the native UI thread (`useNativeDriver: true`).

## Native chrome

`<EdytorChrome>` shows the right panel for what the editor is doing. Each part is also exported, for a layout of your own:

| Component                | Shows                                                         |
| ------------------------ | ------------------------------------------------------------- |
| `NativeToolbar`          | marks, link, indent, insert, block actions, table, undo, find |
| `NativeSlashSheet`       | the slash menu's filtered items                               |
| `NativeTriggerMenu`      | `@` mentions and `[[` page links                              |
| `NativeBlockActionSheet` | the block menu and its submenus (turn into, colour)           |
| `NativeTableSheet`       | rows, columns, merge and split                                |
| `NativeLinkSheet`        | set, open and remove a link                                   |
| `NativeFindBar`          | find and replace                                              |

The same state is available as hooks, to build chrome from scratch:

```tsx
import { useEdytorToolbar, useEdytorSlash, useEdytorState } from '@edytor/react-native';

const toolbar = useEdytorToolbar(bridge); // marks, isActive, canUndo, toggleMark, undo, …
const slash = useEdytorSlash(bridge); // open, items, selectedIndex, setQuery, choose, …
const blocks = useEdytorState(bridge, (state) => state.doc.blocks);
```

Also `useEdytorTrigger`, `useEdytorBlockMenu`, `useEdytorTable`, `useEdytorFind`, `useEdytorLink` and `useEdytorLayout`. Each re-renders only when its own slice changes.

**Keyboard.** `EdytorChrome` tracks React Native's keyboard events on iOS (animated at 120fps on the native UI thread) and measures the real keyboard overlap against its container bottom on Android, so both classic `adjustResize` and edge-to-edge windows (Android 15+ / Expo 58) work automatically. If something else moves your layout (`react-native-keyboard-controller`), pass the covered height yourself with `keyboardHeight`. Pass `bottomInset` from `react-native-safe-area-context` for the home indicator. The chrome tells the page how much of its bottom is covered, so the caret scrolls into view above it.

**Mentions and page links.** Turn them on with `plugins={{ mention: true, pageLink: true }}` and answer the searches:

```tsx
<EdytorView
	plugins={{ mention: true }}
	onTriggerSearch={async (trigger, query) =>
		(await searchUsers(query)).map((user) => ({ id: user.id, label: user.name }))
	}
/>
```

## Collaboration

Collaboration uses `@edytor/react-native/full` (`FullEdytorView`, or `<EdytorView surfaceHtml={SURFACE_FULL_HTML} collab={…} />`). There are two ways to connect it.

### Mode A: the WebView owns the connection

```tsx
import { FullEdytorView } from '@edytor/react-native/full';

<FullEdytorView
	ref={ref}
	docKey={roomId}
	collab={{ mode: 'webview', room: roomId, url: 'wss://rooms.example.com', token }}
	user={{ id: me.id, name: me.name, color: '#7c3aed' }}
	onTokenRequest={async () => ref.current?.setToken(await refreshToken())}
/>;
```

The page dials the Edytor room over `WebSocket` and keeps an offline copy in `IndexedDB`, exactly as the web editor does. You get presence, remote carets, the room's access levels and reconnection with nothing to write. Use it when the app talks to an Edytor room (`edytor/cloudflare`).

### Mode B: the app owns the connection

```tsx
<FullEdytorView
	ref={ref}
	docKey={docId}
	collab={{ mode: 'host', state: savedStateBase64 }}
	onCrdtUpdate={(updates) => updates.forEach((update) => transport.send(update))}
/>;

transport.onMessage((update: Uint8Array) => ref.current?.applyCrdtUpdate(update));
```

The page posts every local update and applies the ones you hand it; the bytes cross the bridge as base64. The transport, the storage and the authentication are yours (your own socket, a native SDK, Bluetooth, a file). Updates are idempotent and commutative: deliver them in any order, more than once. `exportDoc('yjs')` returns the full state to store or to seed a peer with.

|                     | Mode A (`webview`)            | Mode B (`host`)                  |
| ------------------- | ----------------------------- | -------------------------------- |
| Transport           | the page's `WebSocket`        | yours                            |
| Offline copy        | the page's `IndexedDB`        | yours                            |
| Presence and carets | yes                           | no                               |
| Works in background | no (the WebView is suspended) | yes (the app can queue and send) |
| Server              | an Edytor room                | anything that relays bytes       |

Suggesting mode works in both, and alone: `plugins={{ review: { mode: 'suggest' } }}`.

## Native media & image picker

`<EdytorChrome>` exposes an optional `onPickMedia(kind)` hook (`'image' | 'video' | 'audio' | 'file'`) with zero native dependencies of its own. When provided, tapping the `'image'` toolbar action or picking **Image / Video / Audio / File** from the slash menu invokes your picker and inserts the returned block into the editor:

```tsx
import * as ImagePicker from 'expo-image-picker';
import { DEFAULT_TOOLBAR, EdytorChrome } from '@edytor/react-native/chrome';

<EdytorChrome
	bridge={bridge}
	toolbar={[...DEFAULT_TOOLBAR.slice(0, 12), 'image', ...DEFAULT_TOOLBAR.slice(12)]}
	onPickMedia={async (kind) => {
		if (kind !== 'image') return null;
		const res = await ImagePicker.launchImageLibraryAsync({
			mediaTypes: ['images'],
			base64: true,
			quality: 0.85
		});
		if (res.canceled || !res.assets[0]) return null;
		const asset = res.assets[0];
		// Upload `asset.uri` to your CDN and return `{ src: uploadedUrl }`,
		// or inline as a data URI for local/offline drafts:
		const src = asset.base64 ? `data:image/jpeg;base64,${asset.base64}` : asset.uri;
		return { src, alt: asset.fileName ?? 'Photo' };
	}}
/>;
```

## Recovery & saving before leaving a screen

Edits are posted to `onDocChange` after a short `300 ms` pause (configurable via `retainDelayMs`) and at least once every `1000 ms` during continuous typing (`retainMaxWaitMs`).

iOS and Android can kill a WebView's process under memory pressure. `<EdytorView>` flushes pending edits automatically when the app moves to the background (`AppState` → `inactive`/`background`, plus `visibilitychange`/`pagehide`), and on process termination reloads the page and rebuilds the document from the last content it reported (a Mode B document from its CRDT state, a Mode A document from its room). `onRecovered` tells you it happened. Set `retainDoc={false}` to opt out for very large documents.

Because React Native tears down the native WebView immediately when a screen unmounts, await `ref.current?.flushDoc()` before navigating away (for example in React Navigation's `beforeRemove` listener) if you must guarantee zero loss of the last 300 ms of typing:

```tsx
useEffect(() => {
	const unsub = navigation.addListener('beforeRemove', (e) => {
		e.preventDefault();
		void editorRef.current?.flushDoc().finally(() => navigation.dispatch(e.data.action));
	});
	return unsub;
}, [navigation]);
```

## Debugging

`debug` (default: `__DEV__`) makes the page inspectable.

- **iOS**: Safari → Settings → Advanced → _Show features for web developers_. Run the app in the simulator or on a device, then **Develop → [device] → Edytor**. On a device, also enable Settings → Safari → Advanced → _Web Inspector_.
- **Android**: open `chrome://inspect` in desktop Chrome with the device or emulator connected, then **inspect** the WebView listed under the app.

In the console, `window.__edytorRecv` is the bridge's receiving end, and the page posts its frames through `window.ReactNativeWebView.postMessage`. `onError` reports the page's uncaught errors to the app.

**Local servers.** The page's origin is `https://edytor.local/`, so a Mode A room on `ws://` (a development server) is blocked as mixed content. In development, pass `baseUrl="http://localhost/"` (and allow cleartext traffic on Android).

## Limits

- **Equations** show their source: KaTeX is not bundled and the page loads nothing.
- **Media uploads** are host-owned via `onPickMedia` on `<EdytorChrome>` (or `insertBlocks`): upload files on the native side and return `https:` or `data:` URLs.
- **Comments** (`plugins={{ comments: true }}`) are kept in the page's memory; there is no thread store on the host yet.
- **Presence** is Mode A only.

## Protocol

`@edytor/react-native/protocol` is the wire format, with no React in it: the `v: 1` envelope, the message and command unions, the state snapshot types, and the base64 codec. Use it to drive a surface from something other than this package's view.

## Development

The package lives in the Edytor repository and uses its toolchain; it has no install of its own.

```sh
pnpm install            # at the repository root
cd packages/react-native
pnpm build:surface      # build both surfaces against the root dist/ (runs `pnpm package` if absent)
pnpm typecheck          # the React Native side, the surface, the tests
pnpm test               # unit tests (protocol, theme, bridge client)
pnpm test:surface --project=chromium --project=mobile-chromium   # the built HTML in real browsers
pnpm build              # dist/
```

The surface tests load the exact HTML strings an app's WebView loads, with `window.ReactNativeWebView.postMessage` wired to the package's own bridge client. `--project=webkit` runs them in WKWebView's engine.
