<div align="center">
  <img src="cover.jpg" alt="Edytor Logo" width="60%"/>

<p>A collaborative block editor for Svelte 5, built on a framework-agnostic core and a vendored Yjs v14 CRDT engine</p>

[![CI](https://github.com/beynar/edytor/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/beynar/edytor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Svelte v5](https://img.shields.io/badge/Svelte-v5-FF3E00.svg)](https://svelte.dev)

<p>
    <a href="https://edytor.dev/docs">Documentation</a> •
    <a href="#quick-start">Quick start</a> •
    <a href="https://edytor.dev/docs/reference/migration">Migration &amp; Changelog</a> •
    <a href="SECURITY.md">Security</a>
  </p>
</div>

Edytor is a heavily customizable, collaborative rich-text block editor for Svelte 5 (with a zero-Svelte `edytor/core` engine underneath). Compose only the plugins you need, mount your own Svelte snippets or DOM views, and sync in real time with offline-first IndexedDB + Cloudflare Durable Objects.

> **10.0.** Edytor `10.0.0` unifies the v9 `JsonDoc` default across `edytor/export`, `edytor/cloudflare`, and snapshots; ships CRDT-native collaborative review (`edytor/review`), streaming AI proposals & headless agent peers (`edytor/ai`, `edytor/ai/agent`), default SSR, and React 18/19 bindings (`edytor/react`); and unifies `CommentThread` across every entry point. Upgrading from 8.x or 9.x? See [Migration](/docs/reference/migration) and [`edytor/migrate`](#migrating-from-v8).

## Highlights

- **Tiny, opt-in core (`edytor/core` & `edytor`).** `<Edytor>` ships only a bare `paragraph` block by default — add `richTextPlugin()`, `markdownShortcutsPlugin()`, `codePlugin()`, `columnsPlugin()`, `tablePlugin()`, `mediaPlugin()`, `equationPlugin()`, `tocPlugin()`, `findPlugin()`, `dndPlugin()`, `commentsPlugin()`, `mentionPlugin()`, and `pageLinkPlugin()` à la carte, plus `edytor/review`, `edytor/ai`, `edytor/ai/agent`, and `edytor/react`.
- **Headless chrome + shadcn-svelte registry.** Every menu, toolbar, handle, find bar, and sidebar is a framework-agnostic controller (`createToolbarController`, `createSlashMenuController`, `createBlockHandlesController`, `createBlockMenuController`, `createFindController`, `createCommentsController`, `createTocController`, `createTriggerController`). Use your own UI, or copy the ready-made Notion-style chrome (`edytor-chrome`) or full page starter (`starter`) into your app via `shadcn-svelte`.
- **Dual backend, one API.** Local editing runs on `createLocalBackend` with zero CRDT weight; switching to `<CollaborativeEdytor>` swaps in `createCrdtBackend` (vendored Yjs v14), IndexedDB offline persistence, WebSocket sync, presence awareness, and remote carets without changing a single plugin or command.
- **Cloudflare Durable Object room (`edytor/cloudflare`).** SQLite-backed room with write acknowledgements, socket-bound auth, hibernation, comment & version history endpoints, and automatic document re-seeding.
- **Custom blocks & marks.** Define fast DOM descriptors (`BlockDef`, `MarkDef`, `AtomDef`) in plain TypeScript plugins, or pass Svelte 5 snippets directly to `<Edytor blocks={{ ... }} marks={{ ... }} />`.
- **Import, export & Worker-safe headless API.** `edytor/export` converts documents to and from HTML and Markdown; `edytor/crdt/edytor` and `edytor/migrate` run cleanly in Node and Cloudflare Workers without Svelte or DOM dependencies.

## Install

```bash
pnpm add edytor
```

`svelte@^5` is a peer dependency (`katex` is optional if you bundle KaTeX locally instead of loading it on demand from CDN). Do not install `yjs` separately — Edytor vendors its patched Yjs v14 engine (`edytor/crdt`).

## Quick start

| Component                 | Best for                    | What it ships                                                            |
| ------------------------- | --------------------------- | ------------------------------------------------------------------------ |
| `<Edytor />`              | Local / single-user editing | Lightweight local backend (zero Yjs) + only the plugins you pass         |
| `<CollaborativeEdytor />` | Real-time sync & offline    | Yjs v14 CRDT backend, IndexedDB/WebSocket sync, presence & remote carets |
| `<StarterEditor />`       | Full Notion-style page      | All bundled plugins, `<EdytorChrome />`, cover, icon, title & properties |

### Local editor

```svelte
<script lang="ts">
	import {
		Edytor,
		richTextPlugin,
		codePlugin,
		markdownShortcutsPlugin,
		type Editor,
		type JsonDoc
	} from 'edytor';
	import 'edytor/themes/notion.css';

	const initial: JsonDoc = {
		children: [{ type: 'paragraph', runs: [{ text: 'Hello, World!' }] }]
	};

	const plugins = [richTextPlugin(), codePlugin(), markdownShortcutsPlugin()];
	let editor = $state.raw<Editor | undefined>();
</script>

<div class="edytor-notion">
	<Edytor {initial} {plugins} bind:editor />
</div>
```

### Ready-made Notion-style chrome (`shadcn-svelte` registry)

Copy `<EdytorChrome />` and `edytorPlugins()` directly into your app (Tailwind v4 + `shadcn-svelte init` first; see [ready-made menus](https://edytor.dev/docs/customization/ready-made-menus)):

```sh
npx shadcn-svelte@latest add https://edytor.dev/r/edytor-chrome.json
```

```svelte
<script lang="ts">
	import { Edytor } from 'edytor';
	import { EdytorChrome, edytorPlugins } from '$lib/components/edytor/chrome/index.js';
	import 'edytor/themes/notion.css';

	const plugins = edytorPlugins();
</script>

<div class="edytor-notion">
	<Edytor {plugins}>
		<EdytorChrome />
	</Edytor>
</div>
```

Or install the full batteries-included page starter (`<StarterEditor />`):

```sh
npx shadcn-svelte@latest add https://edytor.dev/r/starter.json
```

```svelte
<script lang="ts">
	import { StarterEditor } from '$lib/components/edytor/starter/index.js';
</script>

<StarterEditor />
```

### Real-time collaboration

Switch to `<CollaborativeEdytor>` connected to a room running [`edytor/cloudflare`](https://edytor.dev/docs/server/quick-start):

```svelte
<script lang="ts">
	import { CollaborativeEdytor, richTextPlugin, markdownShortcutsPlugin } from 'edytor';

	let { documentId, token, userName }: { documentId: string; token: string; userName: string } =
		$props();

	const plugins = [richTextPlugin(), markdownShortcutsPlugin()];
</script>

<CollaborativeEdytor
	url="wss://example.com/rooms"
	room={documentId}
	{token}
	user={{ name: userName, color: '#2563eb' }}
	{plugins}
/>
```

## Migrating from v8

Edytor `9.0.0` ships a Worker-safe, idempotent migration subpath (`edytor/migrate`) for converting v8 JSON documents, live `DocBackend`s, or stored `YDoc`s to v9:

```ts
import { migrateV8Json, needsV8JsonMigration } from 'edytor/migrate';

if (needsV8JsonMigration(storedDoc)) {
	const { doc, report } = migrateV8Json(storedDoc);
	console.log('migrated', report);
}
```

See the full [changelog](https://edytor.dev/docs/reference/migration) and migration guide for every breaking rename and backend migration step (`migrateV8Backend`, `migrateV8Doc`).

## Entry points

| Subpath                    | Purpose                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `edytor`                   | Svelte 5 components (`Edytor`, `CollaborativeEdytor`, `useEdytor`) + core + collab    |
| `edytor/core`              | Framework-agnostic core, commands, view, plugins & headless controllers (0 KB Svelte) |
| `edytor/svelte`            | Svelte 5 components only                                                              |
| `edytor/collab`            | Yjs v14 CRDT backend, WebSocket/IndexedDB sync, presence & remote carets              |
| `edytor/crdt`              | Vendored Yjs v14 engine                                                               |
| `edytor/crdt/edytor`       | Headless CRDT document API (Node & Cloudflare Workers)                                |
| `edytor/migrate`           | Idempotent v8 → v9 JSON, backend, and YDoc migration (Worker-safe)                    |
| `edytor/export`            | HTML & Markdown import/export (0 KB Svelte)                                           |
| `edytor/protocol`          | Wire & coordinator protocol vocabulary                                                |
| `edytor/cloudflare`        | Cloudflare Durable Object room                                                        |
| `edytor/themes/notion.css` | Optional Notion-style document stylesheet                                             |

## Documentation

The [documentation site](https://edytor.dev/docs) is the single source of truth for the API and behavior:

- [Getting started](https://edytor.dev/docs/getting-started): installation, quick start, SvelteKit, entry points, and bundle size
- [Concepts](https://edytor.dev/docs/concepts/document-model): document model, blocks, roles, and properties
- [Editor](https://edytor.dev/docs/editor/edytor-component): `<Edytor>`, commands, selection, history, clipboard, and readonly
- [Plugins](https://edytor.dev/docs/plugins) and [customization](https://edytor.dev/docs/customization/blocks): bundled plugins, writing plugins, custom blocks/marks, and headless chrome
- [Collaboration](https://edytor.dev/docs/collaboration) and [server](https://edytor.dev/docs/server/quick-start): `<CollaborativeEdytor>`, sync, presence, and the Cloudflare Durable Object room
- [Reference](https://edytor.dev/docs/reference/document-api): document API, [migration guide](https://edytor.dev/docs/reference/migration), limitations, and platform support

## Contributing

See `CONTRIBUTING.md` for test lanes and the PR checklist, and `AGENTS.md` + `docs/agents/` for the repository architecture.

```bash
pnpm install
pnpm check && pnpm lint
pnpm exec vitest --run
pnpm test:dom
```
