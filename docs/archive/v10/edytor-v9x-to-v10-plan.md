# Edytor v9.1.1 → v10.0 — Master Implementation Plan (v2: DX-Hardened & Default SSR)

> Co-designed and adversarially verified with **Claude Opus 5.5**.
> **Phase 0 (`9.1.1`) is merged (`448aa685`) and tagged `v9.1.1`.**
> This updated plan covers **PR 0b** and **Phases 1–6 (`9.2.0` → `10.0.0`)** with all founder DX refinements locked in, including **built-in default SSR** (zero separate `edytor/ssr` subpath or `<EdytorSSR>` component) and a **mandatory adversarial Claude Opus 5.5 review + fix + `GO` loop + performance check after every single phase**.

---

## 0. Locked Founder Decisions & Engineering Invariants

### Locked Product & DX Decisions
1. **SSR by default — NO separate `edytor/ssr` subpath, NO `<EdytorSSR>` component (Phase 5):**
   - `<Edytor>` / `<EdytorView>` / `<CollaborativeEdytor>` (Svelte) and `<Edytor>` / `<EdytorContent>` / `<CollaborativeEdytor>` (React) render **SSR HTML by default** (`ssr?: boolean`, default `true`).
   - Internal Worker-safe helper `src/lib/ssr/tree.ts` (`staticTree`) is guarded in Svelte via `import { BROWSER } from 'esm-env'` so Vite/Rollup **tree-shakes 100% of SSR code out of client bundles (0 B in `minimal`, `all`, `collab`)**.
   - Server renders semantic `<svelte:element>` / `React.createElement` nodes (zero `{@html}`); client hydration cleanly mounts `createRenderer` in the same tick with **0 hydration warnings and 0 CLS**.
2. **React 1-line DX + Hooks (Phase 5):**
   - `edytor/react` exports **both** 1-line components (`<Edytor initial={...} plugins={...} />`, `<CollaborativeEdytor ... />`) **and** composable hooks (`useEdytor`, `useCollaborativeEdytor`, `useEditorState`, `<EdytorContent>`).
   - Re-export/document framework-free core helpers so React users never import the Svelte root `'edytor'`.
3. **AI streaming & single-step attachment (Phase 4):**
   - Option A: `edytor/ai` streams privately via decorations/overlay until `accept()`, while `edytor/ai/agent` streams **live for everyone** as a separate CRDT peer (`via: 'ai'`).
   - Single-step DX: `createProposals(editor)` auto-attaches its runtime decorator/overlay (using 9.1.0's runtime decorator registry) — zero risk of forgetting a second `aiPlugin()` registration.
4. **Format suggestions & smooth Review migration (Phase 3):**
   - Option A: propose `format` marks via an attribute on the writer's own suggestion record node (wire generation 12 safe, admitted by `suggestOnly`).
   - Mark legacy `suggestionsPlugin` `@deprecated` immediately in `9.4`, wire `<EdytorChrome>` / `SuggestionBar` to accept `ReviewController` right in `9.4`, and emit a clear `console.warn` in dev if a room grants `access: 'suggest'` without `reviewPlugin` mounted.
5. **Accessibility enabled out of the box (Phase 1):**
   - Include `announcerPlugin()` by default in `StarterEditor` / `starterPlugins` (0 B in `minimal`); keep `announcerPlugin(opts)` exported for custom locales/labels.
6. **Rectangular cell selection native in `tablePlugin()` (Phase 2):**
   - Fund it via the mandatory `all` byte bank (`>= 2.5 KB`, `all <= 174,500 B`) so users never need a separate `tableRectSelectionPlugin()`. (Only fall back to an additive export if physically impossible to stay under `177,000 B`.)
   - Merged cells (`colspan`/`rowspan`) stay deferred past `10.0`.
7. **Clear v8→v9 JSON types & Phase 6 cleanup:**
   - Mark `JSONDoc` / `JSONBlock` `@deprecated` in JSDoc in `9.2` pointing to `JsonDoc` / `BlockSpec`; `toHTML` / `toMarkdown` accept v9 `JsonDoc` seamlessly with zero options in `9.2`.
   - In Phase 6 (`10.0.0`), drop legacy mark-based `suggestionsPlugin` (CRDT-only `edytor/review`) and add a `migrate.ts` rule converting stored `suggestionInsert`/`suggestionDelete` marks cleanly so proposed-deleted text never becomes normal text.

### Non-Negotiable Engineering Rules (Every Phase)
- **NEVER raise existing numbers in `bundle-budget.json`** (`minimal: 77,000`, `all: 177,000`, `collab: 231,000`). New subpaths (`review`, `ai`, `ai-agent`, `react`) add *new* probe rows after fixing `scripts/bundle-size.mjs` subpath aliasing in Phase 1 (externalizing `react`/`react-dom` in the `react` probe).
- **Wire generation 12 & `edytor/migrate`** stay unbroken through `10.0`.
- **Every new module/subpath** wires `scripts/contexts.mjs`, `eslint.config.js` (`WORKER_SAFE` / `HOST_WRITERS`), `scripts/check-worker-bundle.mjs`, `edytor-alias.ts`, `registry/edytor.d.ts`, `package.json`, `site/content/docs/`, `migration.mdx`, and `pnpm api:report`.
- **Mandatory per-phase verification & review loop:**
  1. Oracle/test-first (RED → GREEN).
  2. Full local gate chain: `pnpm release:check` + `pnpm test:crdt` + `pnpm test:hosted --project=chromium` + `sh tests/packed-consumer/run.sh` (+ external `mktemp -d` Svelte-free React consumer test and `@axe-core/playwright` from Phase 5 onward).
  3. Performance regression check: `pnpm bench:crdt` (confirm no regression, then restore `bench/results/latest.json` and remove generated JSON).
  4. PR open → `CI passed` GREEN → **adversarial Claude Opus 5.5 review (`delegate_task`, read-only)** → fix any P0/P1 (and cheap P2s) test-first → push → `CI passed` GREEN → **new targeted Opus re-check** until explicit **`GO`** (max 3 rounds, else STOP/BLOCKED).
  5. Merge PR (`method: "merge"`) → update `master` → annotated tag `v<version>` → push tag → verify `Publish` workflow succeeds on npm before starting the next phase.
- **NEVER touch `.claude/`**, **NEVER skip/weaken tests**, **NEVER push directly to `master`**.

---

## Release Dependency Graph

```mermaid
flowchart LR
  P0["Phase 0: 9.1.1 (DONE)<br/>P0 table fixes + deflake + undo coalescing"] --> P0b["PR 0b: hosted CI job<br/>+ revocation.test.ts clock fix"]
  P0b --> P1["Phase 1: 9.2.0<br/>minimal bank (400B) + One Document + DX/ARIA"]
  P1 --> P2["Phase 2: 9.3.0<br/>all bank (2.5KB) + Collab Tables + Custom Clipboard"]
  P2 --> P3["Phase 3: 9.4.0<br/>Spike + Review (suggest.ts bridge, comments, access)"]
  P3 --> P4["Phase 4: 9.5.0<br/>AI-Native (auto-attaching edytor/ai + edytor/ai/agent)"]
  P4 --> P5["Phase 5: 9.6.0<br/>Default Built-in SSR (0 B client) + edytor/react + axe"]
  P5 --> P6["Phase 6: 10.0.0<br/>Flip defaults to v9, migrate/remove v8 JSON & mark-suggest"]
```

---

## Phase 0 (`9.1.1`) — COMPLETED (`448aa685`, PR #55)
- Fixed numeric & mixed `data.columns`, `LAST_CELL + rank` unlabelled cell ordering, `patchTableColumns` width normalization & padding, promoted cell `slotRank`, CRDT empty-stack undo/redo coalescing parity, and `columns-parity.spec.ts:196` in-place resize handles.

---

## PR 0b — Hosted CI Wiring & `revocation.test.ts` Clock Deflake
1. Update `docs/archive/v10/edytor-v9x-to-v10-plan.md` with this v2 plan.
2. Add `hosted` job to `.github/workflows/ci.yml` **placed AFTER sharded `chromium`** (so `ci-gates.test.ts` still finds the sharded job first), installing Chromium/Firefox/WebKit (needed for `hosted.spec.ts:290`), wired into `passed.needs`, plus update `ci-gates.test.ts` and `CONTRIBUTING.md`.
3. Fix the midnight-UTC wall-clock flake in `tests/do/revocation.test.ts:227` (saw `expected 1796947200000 to be 1796947233500` on `v9.1.1` tag run `48677363627`).
4. Update `ledger.md`, run gates + Opus review → `GO` → merge PR 0b.

---

## Phase 1 (`9.2.0`) — "One Document" + Cheap DX & ARIA
1. **Step 0 — `minimal` Byte Bank (HARD STOP: `minimal <= 76,600 B`, ≥ 400 B banked, zero behavior change).**
2. **Step 1 — Pure JSON Converters & `migrate-json` Split:**
   - `src/lib/crdt/v9/json.ts` (Worker-safe, zero engine import): `toRuns`, `toContent`, `toFormShape`, `withoutMarkSuggestions`.
   - `src/lib/crdt/v9/migrate-json.ts`: pure JSON migration split out of `migrate.ts` (re-exported by `migrate.ts`).
   - Stop flattening canonical `{ id, width? }` column objects into bare numbers in `migrate.ts` (`isV8TableColumns`).
   - Mark v8 `JSONDoc` / `JSONBlock` `@deprecated` in JSDoc pointing to `JsonDoc` / `BlockSpec`.
3. **Step 2 — `edytor/export` v9 Compatibility:**
   - `toHTML` / `toMarkdown` accept both v9 `JsonDoc` (`runs`) and v8 `JSONDoc` (`content`) transparently with zero options.
   - `fromHTML` / `fromMarkdown` add `{ schema?: 8 | 9 }` (default `8` in 9.x; `schema: 9` returns canonical `JsonDoc`).
   - `isView` reads `.atoms`; `kindsOf(editor)` reads `BlockDef.html/markdown/parse` (`src/lib/export/kinds.ts`).
4. **Step 3 — Room & Client Parity:**
   - `DocumentRoom.ts`: add `read({ schema?: 8 | 9 })` and accept v9 `JsonDoc` (`runs`) in `onLoad`/seed.
   - `semantics.ts` & `crdt/v9/backend.ts`: adopt room layout/table roles (`runsView.roles(roles)`) and mark edges on the client backend.
5. **Step 4 — Zero-Cost DX & Explicit ARIA Props:**
   - Additive optional `html`, `markdown`, `parse` hooks on `BlockDef` (no unused `validate`).
   - `src/lib/plugins/inputRules.ts` (`inputRulesPlugin`), `src/lib/plugins/state.ts` (`pluginKey<T>`), `src/lib/plugins/announcer.ts` (`announcerPlugin`, mounted by default in `StarterEditor`/`starterPlugins`).
   - Explicit `id`, `aria-labelledby`, `aria-describedby` props on `Edytor.svelte`, `EdytorView.svelte`, `CollaborativeEdytor.svelte` (NO `{...rest}`).
6. **Step 5 — Fix `scripts/bundle-size.mjs` Subpath Aliasing** + `one-document.oracle.test.ts` + docs + `pnpm api:report` + `9.2.0` bump.

---

## Phase 2 (`9.3.0`) — Notion/ProseMirror-Grade Tables + Custom Block Clipboard
1. **Step 1 — `all` Byte Bank (HARD STOP: `all <= 174,500 B`, ≥ 2.5 KB banked, zero behavior change).**
2. **Step 2 — Deterministic Stable Column IDs (`src/lib/plugins/table.ts`):** write `table.data.columns = [{ id, width? }]` and `cell.data.column = id`, deterministic `c1..cn` adoption for numeric-width tables, deterministic padded cell IDs from `(rowId, colId)`, export `tableColumns` and `ensureColumnIds`.
3. **Step 3 — Wire O(1) `normalizeTableInTx` into `tablePlugin({ normalize?: boolean })`** (default `true`; skips `remote`/`history`/`seed`/`suggestion`, pads visually at read-time immediately and repairs structurally on next local edit).
4. **Step 4 — Native Rectangular Multi-Cell Selection inside `tablePlugin()`:** `{ kind: 'blocks', ids: cellIds }`, `Shift+Arrow`, pointer drag, `cellRect(editor)`, `Delete`/`Backspace` clears cell text preserving grid, mark formatting across rectangle, rectangular HTML/fragment copy-paste (`commands/clipboard.ts`).
5. **Step 5 — Wire `BlockDef.html/parse` into `commands/html.ts`** (custom blocks copy/paste cleanly).
6. **Step 6 — `tables-collab.oracle.test.ts` + 3-engine Playwright tests** + docs + `pnpm api:report` + `9.3.0` bump.

---

## Phase 3 (`9.4.0`) — Full Collaborative Review Layer
0. **Mandatory Pre-Work Spike (STOP/GO Gate):** prove in Vitest/DO that a suggestion written via `crdt/doc/suggest.ts` on a v9 `CrdtBackend` renders via decorations, undoes/redoes under its minted writer clientId, and is admitted intact by `DocumentRoom` with `access: 'suggest'`. If it fails, STOP/BLOCKED.
1. **Framework-Free Room Access + `SyncHandle` (`src/lib/crdt/v9/sync.ts`):** `access`, `onAccess`, `watchComments`, and `applyRoomAccess(editor, sync, opts?)` (fail-closed + clear dev `console.warn` when `access === 'suggest'` without `reviewPlugin`).
2. **`edytor/review` (`src/lib/review/{index,bridge}.ts`):** `reviewPlugin({ backend, user, mode? })`, `ReviewController`, format suggestions on writer record node, wire `<EdytorChrome>` / `SuggestionBar` to accept `ReviewController` right in `9.4`, mark legacy `suggestionsPlugin` `@deprecated`.
3. **Live CRDT Comments (`src/lib/plugins/comments.ts`):** `createCommentsController(editor, { client, me, displayName?, access? })` synced live over `SyncHandle.watchComments` (store thread first, write mark second; comment-only passes `anchors`), export `ProtocolCommentThread`.
4. **Wiring, Tests & Release:** `contexts.mjs`, `eslint.config.js`, `edytor-alias.ts`, `registry/edytor.d.ts`, new `review` size probe, `review.oracle.test.ts` + `test:do` + `test:hosted` + docs + `pnpm api:report` + `9.4.0` bump.

---

## Phase 4 (`9.5.0`) — AI-Native CRDT Editing
> **Hard Constraint:** ZERO edits under `src/lib/core/`, `src/lib/view/`, or `src/lib/commands/`. `minimal` and `all` MUST be byte-identical to Phase 3!

1. **4A — `edytor/ai` (`src/lib/ai/{index,proposals,diff,ghost}.ts`):** `createProposals(editor)` **auto-attaches** its runtime decorator & read-only overlay (no separate plugin registration to forget; also export `aiPlugin()` if needed for declarative plugin arrays); out-of-doc streaming Markdown diff, 1-step atomic `accept()` bracketed by `stopCapturing()`, `stale` anchor guard.
2. **4B — `edytor/ai/agent` (`src/lib/ai/agent.ts`, Worker & Node safe):** `createAgentPeer({ url, room, token, actor })`, `apply(ops, { expect })`, `propose(ops, { label? })` via `suggest.ts` (`via: 'ai'`), `agentTools(peer)` MCP JSON Schema descriptors (0 SDK deps), `4410` re-seed reconnect.
3. **Wiring, Tests & Release:** `contexts.mjs`, `eslint.config.js` (`HOST_WRITERS` + `WORKER_SAFE`), `check-worker-bundle.mjs`, `edytor-alias.ts`, `registry/edytor.d.ts`, new `ai` + `ai-agent` probes, `ai.oracle.test.ts` + `test:do` + `test:hosted` + docs + `pnpm api:report` + `9.5.0` bump.

---

## Phase 5 (`9.6.0`) — Default Built-in SSR, React Adapter & Accessibility Audit
1. **Internal Worker-Safe SSR Tree (`src/lib/ssr/tree.ts`):** `staticTree(doc, kinds)` (declarative `tag`, `class`, `attrs`, `blockAttrs`), Worker-safe (`eslint.config.js` `WORKER_SAFE`, `check-worker-bundle.mjs`). NO separate `edytor/ssr` subpath and NO `<EdytorSSR>` component.
2. **Default Built-in Svelte SSR:** wire `ssr?: boolean` (default `true`) directly into `<Edytor>`, `<EdytorView>`, and `<CollaborativeEdytor>` using `BROWSER` from `esm-env` + `<svelte:element>` (zero `{@html}`, **0 B in client `minimal`/`all`/`collab`**, zero hydration warnings, zero CLS).
3. **Idiomatic React Adapter (`edytor/react` → `src/lib/react/index.ts`):**
   - Plain TypeScript using `React.createElement` + relative imports only (`../core-entry.js`, `../collab-entry.js`, `../ssr/tree.js` — NEVER root `.` / `.svelte` or self-imports).
   - 1-line components **`<Edytor initial={...} plugins={...} ssr={true} />`** and **`<CollaborativeEdytor ... ssr={true} />`** (reusing `applyRoomAccess`), **plus** hooks **`useEdytor`**, **`useCollaborativeEdytor`**, **`useEditorState`**, **`<EdytorContent>`**, and **`reactBlock` / `reactMark`**.
   - Add `react`, `react-dom`, `@types/react`, `@types/react-dom` to `devDependencies`; make `svelte`/`react`/`react-dom` optional peers in `package.json` (documented clearly).
4. **Accessibility Audit (`@axe-core/playwright`):** 0 axe violations across editor, tables, columns, Find, slash menu, toolbar, and review/comment overlays.
5. **Wiring, Tests & Release:** `contexts.mjs`, `eslint.config.js`, `edytor-alias.ts`, `registry/edytor.d.ts`, new `react` probe (externalizing `react`/`react-dom`), `ssr.oracle.test.ts`, SvelteKit SSR hydration test, **external `mktemp -d` Svelte-free React SSR+hydration consumer test** (outside `/Users/arnaud/code/edytor`), docs + `pnpm api:report` + `9.6.0` bump.

---

## Phase 6 (`10.0.0`) — Clean v9 Defaults & Deprecation Removal
1. Flip `edytor/export` (`fromHTML`, `fromMarkdown`) and `DocumentRoom.read()` defaults to v9 `JsonDoc` (`runs`).
2. Remove deprecated v8 JSON output mode and mark-based `suggestionsPlugin` (update `all` probe, `registry/edytor/{chrome,starter}`, add `migrate.ts` rule converting stored `suggestionInsert`/`suggestionDelete` marks cleanly).
3. Unify `ProtocolCommentThread` → `CommentThread`.
4. Keep wire generation 12 and `edytor/migrate` intact.
5. Verify `pnpm check:api` diff contains ONLY removals documented in `migration.mdx` (`## 10.0.0`); run full matrix (incl. Svelte + external `mktemp -d` React consumers); `10.0.0` bump.
