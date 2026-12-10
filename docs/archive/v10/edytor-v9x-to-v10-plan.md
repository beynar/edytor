# Edytor v9.1.1 → v10.0 — Master Implementation Plan (Opus Round-2 Hardened)

> Co-designed and adversarially verified in two rounds with **Claude Opus 5.5** against HEAD `83c244d3` (`v9.1.0`).
> Covers **Item 1 (One Document)**, **Item 3 (Collaborative Review Layer)**, **Item 4 (Tables)**, **Item 5 (AI-Native CRDT)**, and **Item 6 (DX, Static SSR, React, Accessibility)** — plus an urgent **Phase 0 (`9.1.1`)** fixing two live P0 table data-loss paths and unblocking npm publishing.
> *(Item 2 — nightly mobile/Firefox/WebKit triage — is tracked separately.)*

---

## 0. Hard Invariants, Live P0 & Founder Decisions

### Live P0s Fixed First in Phase 0 (`9.1.1`)
1. **Numeric-width v9 table deletion on re-seed:** v9 column resize writes `data.columns = [120, 200]`. `crdt/tables.ts` `columnIds()` returns `[null, null]` instead of `null` → `listedColumns()` returns `[]` → room hides every cell, row, and table → `cutDocument` (re-seed, on by default past 50% quota), snapshots, version restore, and cross-room move **permanently delete the table**.
   - **Fix:** `columnIds()` returns `null` when `columns` is non-empty with zero string `id` entries.
2. **Unmigrated v8 `{id}` table row/column loss:** On an unmigrated v8 table (`[{id},{id}]`), v9's `addTableRow` / `addTableColumn` writes unlabelled cells (and `[{id},{id},120]`, which still has string ids so the first guard doesn't fire). The room hides unlabelled cells, and a re-seed deletes them.
   - **Fix (moved into Phase 0):** Update `src/lib/crdt/tables.ts` and `src/lib/crdt/text/index/build.ts` so **unlabelled cells always display last (never hidden)**. Without this in Phase 0, Phase 1 (client adopting room table roles) would make newly added rows vanish on the user's own screen.
3. **Publish unblock (`9.1.0` never reached npm):** `publish.yml` run `48626149022` failed on one flaky Chromium test (`columns-parity.spec.ts:196`). Deflake and ship `9.1.1` to npm *before* adding `hosted` to `ci.yml` (since `publish.yml` calls `ci.yml`).

### Decisions for the Founder Before Launching
1. **Ship Phase 0 (`9.1.1`) alone, now?** *(Recommended: Yes — fixes live P0 table data loss and gets `9.1.x` live on npm.)*
2. **AI streaming visibility (revisits Oct v8 note):**
   - **Option A (Recommended):** Phase 4A (`edytor/ai` inline draft) streams privately via decorations/overlay until accepted (required so local-backend undo never erases streamed chunks), while Phase 4B (`edytor/ai/agent` CRDT peer) streams **live for everyone** as CRDT suggestions (`via: 'ai'`).
   - **Option B:** Skip private local draft and require CRDT peer streaming for all AI edits.
3. **Format suggestions in `suggest` mode (revisits Oct v8 note):**
   - **Option A (Recommended):** Propose `format` marks (`Bold`, etc.) via an attribute on the writer's own suggestion record node (generation 12 safe, admitted by `suggestOnly`).
   - **Option B:** Keep refusing `format` in suggest mode (only propose text/block inserts, deletes, splits).
4. **Confirm merged table cells (`colspan`/`rowspan`) stay deferred past `10.0`?** *(Recommended: Yes — flex rows require a full CSS Grid rewrite.)*
5. **Phase 2 fallback:** If the `all` byte bank falls short of 2.5 KB, allow rectangular cell selection as an additive plugin export rather than raising `bundle-budget.json`? *(Recommended: Yes.)*
6. **Phase 6 (`10.0`) local-only suggestions:** When removing mark-based `suggestionsPlugin` in `10.0`, should local-only editors drop suggestions (CRDT-only `edytor/review`), or keep a minimal local-only adapter? *(Needed before Phase 6; does not block Phases 0–5.)*

### Non-Negotiable Engineering Rules (Every Phase)
- **Never raise existing numbers in `bundle-budget.json`** (`minimal: 77,000` [23 B free], `all: 177,000` [44 B free], `collab: 231,000` [6,013 B free]).
  - `minimal` accepts **only** net-zero or net-negative edits (unless preceded by a dedicated `minimal` byte bank).
  - New subpaths (`edytor/review`, `edytor/ai`, `edytor/ai/agent`, `edytor/ssr`, `edytor/react`) add *new* probe rows to `bundle-budget.json` after fixing `scripts/bundle-size.mjs` subpath aliasing (and externalizing `react`/`react-dom` in the React probe).
  - No lazy-loading workarounds; never make an existing feature opt-in.
- **Wire generation 12 & `edytor/migrate` stay unbroken** through `10.0`.
- **Lint & Worker-safety wiring on every new module:**
  - Update `scripts/contexts.mjs` (`pnpm check:deps`), `eslint.config.js` (`WORKER_SAFE` and `HOST_WRITERS`), `scripts/check-worker-bundle.mjs`, `edytor-alias.ts`, `registry/edytor.d.ts`, `package.json`, and `pnpm api:report`.
- **Every phase's full gate list:** `pnpm release:check` **plus** `pnpm test:crdt`, `pnpm test:hosted --project=chromium`, and `sh tests/packed-consumer/run.sh` (which `release:check` skips!), plus docs update (`site/content/docs/`, `migration.mdx`, `pnpm api:report`, `pnpm check:docs`, `pnpm check:api`).
- **One `/goal` per phase, one branch & PR per phase, never touch `.claude/`, never merge/tag autonomously.**

---

## Release Dependency Graph

```mermaid
flowchart LR
  P0["Phase 0: 9.1.1<br/>2x P0 table fixes + deflake + AGENTS.md + archive plan"] --> P0b["PR 0b: hosted CI job<br/>(after 9.1.1 is on npm)"]
  P0b --> P1["Phase 1: 9.2<br/>minimal byte bank (400B) + One Document + cheap DX"]
  P1 --> P2["Phase 2: 9.3<br/>all byte bank (2.5KB) + Tables + custom block clipboard"]
  P1 --> P3["Phase 3: 9.4<br/>Spike + Review (suggest.ts bridge, comments, access)"]
  P3 --> P4["Phase 4: 9.5<br/>AI-Native (edytor/ai + edytor/ai/agent CRDT peer)"]
  P2 --> P5["Phase 5: 9.6<br/>Pure edytor/ssr + EdytorSSR + edytor/react + axe"]
  P4 --> P6["Phase 6: 10.0<br/>Flip defaults to v9, migrate/remove v8 JSON & mark-suggest"]
  P5 --> P6
```

---

## Phase 0 — `9.1.1`: Dual P0 Table Data-Loss Fixes, Publish Unblock & Plan Archive

### Deliverables
1. **Fix BOTH P0 table loss paths:**
   - `src/lib/crdt/tables.ts` (`columnIds`): return `null` when `columns` is a non-empty array containing zero string `id` entries.
   - `src/lib/crdt/tables.ts` & `src/lib/crdt/text/index/build.ts`: unlabelled cells in a table that lists `{id}` columns always show **last** (never hidden), so unmigrated v8 tables edited by `9.1` clients never lose newly added rows or columns on re-seed.
2. **Regression tests (written RED first):**
   - Room `toJSON()`, `cutDocument` (re-seed), `restoreDocument` (version restore), and cross-room move preserve:
     - (a) a v9 table with numeric `data.columns` widths (`[120, 200]`),
     - (b) an unmigrated v8 `{id}` table after `addTableRow` / `addTableColumn` (`[{id},{id},120]` + unlabelled cells),
     - (c) v9 code blocks across both `cutDocument` and `restoreDocument`.
3. **Deflake `tests/editor-dom/columns-parity.spec.ts:196`** (reproduce/root-cause the flake that blocked `v9.1.0` `publish.yml`).
4. **Commit this plan + `ledger.md` into `docs/archive/v10/`** and refresh stale v8 directory pointers in `AGENTS.md` (so every subsequent `/goal` reads from the repo itself).
5. **Release bump `9.1.1`** (`package.json`, `AGENTS.md`, `site/scripts/served-versions.txt`, `site/content/docs/reference/migration.mdx` advising Worker hosts to redeploy first).
6. **Follow-up PR 0b (ONLY AFTER `9.1.1` is live on npm):** Add `hosted` job to `.github/workflows/ci.yml` **placed AFTER the sharded `chromium` job** (`ci-gates.test.ts` reads the first `--project=chromium` job as the sharded one!), installing Chromium/Firefox/WebKit (needed for the 3-engine test at `hosted.spec.ts:290`), wired into `passed.needs`, plus update `ci-gates.test.ts` and `CONTRIBUTING.md`.

### Exit Gates (Phase 0)
- `pnpm check && pnpm check:docs && pnpm check:api && pnpm check:deps && pnpm check:registry && pnpm check:size && pnpm lint`
- `pnpm exec vitest --run && pnpm test:oracles && pnpm test:dom && pnpm test:crdt && pnpm test:do && pnpm test:hosted --project=chromium && pnpm build && pnpm check:worker && sh tests/packed-consumer/run.sh`
- `minimal`, `all`, `collab` budgets unchanged.

---

## Phase 1 — `9.2`: "One Document" (Item 1) + Cheap DX (Item 6a)

### Execution Order
1. **Step 0 — `minimal` Byte Bank (MANDATORY FIRST COMMIT: bank ≥ 400 B in `minimal` with zero behavior change):**
   - Required to fund explicit `id`/`aria-labelledby`/`aria-describedby` (+124 B) on `<Edytor>`/`<EdytorView>` and Phase 2's `clipboard.ts` tweak without ever approaching `77,000 B`.
   - **Hard stop:** Must achieve `minimal <= 76,600 B` before adding any feature code.
2. **Step 1 — Pure JSON Converters & `migrate-json` Split:**
   - `src/lib/crdt/v9/json.ts` *(new, Worker-safe, zero engine import)*: `toRuns`, `toContent`, `toFormShape`, `withoutMarkSuggestions`.
   - `src/lib/crdt/v9/migrate-json.ts` *(new)*: split pure JSON migration out of `migrate.ts` (which currently imports Yjs at module top-level); `migrate.ts` re-exports it.
   - Update `src/lib/crdt/v9/migrate.ts` (`isV8TableColumns`): **stop flattening canonical `{ id, width? }` column objects into bare numbers** so `9.2` tolerates `9.3` tables before `9.3` writes them!
3. **Step 2 — `edytor/export` v9 Compatibility:**
   - `src/lib/export/index.ts`, `src/lib/export/forms.ts`, `src/lib/export/kinds.ts` *(new)*:
     - `toHTML` / `toMarkdown` accept both `JsonDoc` (`runs`) and `JSONDoc` (`content`) transparently without dropping text, headings, code, lists, links, or equations.
     - `fromHTML` / `fromMarkdown` add `{ schema?: 8 | 9 }` (default `8` in 9.x, deprecated; `schema: 9` returns canonical `JsonDoc`).
     - `isView` reads `.atoms` (v9 `Editor` has `.atoms`, not `.inlineBlocks`).
     - `kindsOf(editor)` reads `BlockDef.html/markdown/parse`.
   - *Do NOT merge `commands/html.ts` with `export/`* (`check:deps` forbids session→plugins; `export/` is 52 KB). Share at most a tiny leaf helper in `utils/`.
4. **Step 3 — Room & Client Parity:**
   - `src/lib/cloudflare/DocumentRoom.ts`: add `read({ schema?: 8 | 9 })` and accept v9 `JsonDoc` (`runs`) in `onLoad`/seed.
   - `src/lib/crdt/semantics.ts` & `src/lib/crdt/v9/backend.ts`: adopt room layout & table roles (`runsView.roles(roles)`) and mark edges on the client backend. Update `dual-backend.oracle.test.ts` generators so random docs only produce valid layouts where local and CRDT agree.
5. **Step 4 — Zero-Cost DX & Explicit ARIA Props (Item 6a):**
   - `src/lib/core/types.ts`: additive optional `html`, `markdown`, `parse` hooks on `BlockDef` *(NO unused `validate`!)*.
   - `src/lib/plugins/inputRules.ts` *(new)*: public `inputRulesPlugin(rules)` (undoable, respects code islands).
   - `src/lib/plugins/state.ts` *(new)*: typed `pluginKey<T>(name)`.
   - `src/lib/plugins/announcer.ts` *(new)*: core i18n `announcerPlugin(opts?)` (`aria-live` port).
   - `src/lib/svelte/Edytor.svelte`, `EdytorView.svelte`, `CollaborativeEdytor.svelte`: add **explicit** `id`, `aria-labelledby`, `aria-describedby` props *(NO `{...rest}` spread!)*.
6. **Step 5 — Fix `scripts/bundle-size.mjs` Subpath Aliasing** (prep for new probes in Phases 3–5) + Docs (`site/content/docs/`, `migration.mdx`, `pnpm api:report`).

### Exit Gates (Phase 1)
- `src/tests/v9/one-document.oracle.test.ts`: `one-document-parity` (`toRuns(room.toJSON()) ≡ client.toJSON()`), `reseed-and-restore-preserve`, `export-v9-no-loss`, `dx-input-rules-state-announcer`.
- `minimal <= 77,000 B` (must NOT grow past pre-Step-4 baseline), `all <= 177,000 B`, `collab <= 231,000 B`.
- Full gate chain: `release:check` + `test:crdt` + `test:hosted --project=chromium` + `sh tests/packed-consumer/run.sh`.

---

## Phase 2 — `9.3`: Notion/ProseMirror-Grade Tables (Item 4) + Custom Block Clipboard (Item 6b)

### Execution Order (Strictly Sequential)
1. **Step 1 — `all` Byte Bank (MANDATORY FIRST COMMIT: bank ≥ 2.5 KB in `all` with zero behavior change):**
   - Sources: `src/lib/plugins/table.ts` (8.4 KB), shared resize-layer extraction with `columns.ts` into `plugins/dom.ts`, deduplication in `media.ts`/`richText.ts`/`suggestions.ts`.
   - **Hard stop:** Measure `pnpm check:size`; must achieve `all <= 174,500 B` before writing any feature code.
2. **Step 2 — Deterministic Stable Column IDs (`src/lib/plugins/table.ts`):**
   - Write `table.data.columns = [{ id, width? }]` and `cell.data.column = id`.
   - Legacy numeric-width tables receive deterministic `c1..cn`; padded cells derive deterministic IDs from `(rowId, colId)`.
   - Export `tableColumns(editor, tableId)` and `ensureColumnIds(tx, tableId)`.
3. **Step 3 — Wire `normalizeTableInTx` into `tablePlugin({ normalize?: boolean })` (default `true`):**
   - O(1) row/column check on touched tables in `normalize(tx, touched)` (skips `remote`/`history`/`seed`/`suggestion` by design).
   - **Important concurrency rule (Trap 5):** Because `normalize` skips remote updates, concurrent `addRow` + `addColumn` pads visually at read-time immediately AND repairs structurally on the next local edit (no remote write-amplification loops!).
4. **Step 4 — Rectangular Multi-Cell Selection (`table.ts` + `commands/clipboard.ts`):**
   - Represented as `{ kind: 'blocks', ids: cellIds }` → zero new selection kind!
   - `Shift+Arrow`, pointer drag, `cellRect(editor)`, `Delete`/`Backspace` (clears cell text, preserves grid), mark formatting across rectangle, rectangular HTML/fragment copy-paste (`commands/clipboard.ts` lets `tblClip.serialize` handle block selections; covered by Phase 1's `minimal` byte bank!).
   - *Fallback:* If `all > 177,000 B`, export rectangular selection as an additive plugin rather than raising `bundle-budget.json`.
5. **Step 5 — Wire `BlockDef.html/parse` into `commands/html.ts`** (custom blocks copy/paste cleanly instead of `<p>`).
6. **Step 6 — Docs & API report** (`site/content/docs/plugins/table.mdx`, `writing-plugins.mdx`, `migration.mdx`, `pnpm api:report`).

### Exit Gates (Phase 2)
- `src/tests/v9/tables-collab.oracle.test.ts`: `table-two-peer-convergence` (concurrent add/delete/move/resize of rows & cols converges with cells under exact headers; ragged remote tables render rectangularly and repair cleanly on next local edit), `table-mixed-version-safety` (9.1 numeric writes never hide text), `table-normalize-idempotent`, `table-rect-copy-paste-roundtrip`.
- Playwright (Chromium, Firefox, WebKit): Shift+Arrow rect, mouse drag rect, copy/paste rect, Delete clears cells, Bold formats rect.
- `minimal <= 77,000 B`, `all <= 177,000 B`, `collab <= 231,000 B`; full gate chain (`release:check` + `test:crdt` + `test:hosted` + `packed-consumer`).

---

## Phase 3 — `9.4`: Full Collaborative Review Layer (Item 3)

### Mandatory Pre-Work: Spike Test (STOP/GO Gate)
Before writing any controller or UI: prove in a real Vitest/DO test that a suggestion written via `src/lib/crdt/doc/suggest.ts` on a v9 `CrdtBackend`:
1. Renders via decorations,
2. **Undoes & redoes under its minted suggestion writer client ID**, AND
3. Is admitted intact by `DocumentRoom` with `access: 'suggest'` (`suggestOnly`).
*(If the spike fails on undo client-ID replay, STOP and report before proceeding.)*

### Deliverables
1. **Framework-free Room Access Helper + `SyncHandle` Extensions (`src/lib/crdt/v9/sync.ts`):**
   - Add `readonly access: Access | null`, `onAccess(fn)`, `watchComments(fn)` to `SyncHandle`.
   - Extract framework-free **`applyRoomAccess(editor, sync, opts?)`** (reused by both `CollaborativeEdytor.svelte` AND Phase 5's React `<CollaborativeEdytor>`!): fail-closed (`'read'` → readonly; `'comment'` → readonly + comments; `'suggest'` → **readonly unless `reviewPlugin` is mounted**; live updates apply without reconnecting).
2. **Review Subpath `edytor/review` (`src/lib/review/{index,bridge}.ts`):**
   - `reviewPlugin({ backend, user, mode? })` + `ReviewController` (`mode`, `changes()`, `accept(ids?)`, `reject(ids?)`, `base()`).
   - Maps the 8 ops to `suggest.ts`: `splice`/`insert`/`remove`/`split` (Enter) → proposed; `format` → proposed via record-node attribute *(if Founder confirms Decision #3 Option A; else refused & announced)*; `merge` → own pending block only, else refused & announced; `move`/`patch`/type → refused & announced via `announcerPlugin`.
3. **Live CRDT Comments (`src/lib/plugins/comments.ts` + `src/lib/collaboration/comments/client.ts`):**
   - `createCommentsController(editor, { client, me, displayName?, access? })` synced live over `SyncHandle.watchComments`.
   - Order: **store thread first, write mark second**; comment-only users pass `anchors` so the room writes the mark.
   - Export protocol's thread type as `ProtocolCommentThread` (unified in `10.0`).
4. **Repo Wiring:** `scripts/contexts.mjs`, `eslint.config.js` (`HOST_WRITERS`), `edytor-alias.ts`, `registry/edytor.d.ts`, `package.json`, new `review` probe in `scripts/bundle-size.mjs` + `bundle-budget.json`, docs + `pnpm api:report`.

### Exit Gates (Phase 3)
- `src/tests/v9/review.oracle.test.ts`: `suggest-accept-all ≡ direct edit`, `suggest-reject-all ≡ original`, `suggest-admitted-by-room`, `pending-never-leaks` (room read/export/history clean), `comments-two-peer-sync`.
- `test:do` (format suggestions + comment-only anchored thread) + `test:hosted` (2 contexts see live thread & suggestion, suggest-access Enter, live access change without reconnect).
- `minimal` and `all` untouched; `collab <= 231,000 B`; full gate chain.

---

## Phase 4 — `9.5`: AI-Native CRDT Editing (Item 5)

> **Hard Constraint:** ZERO edits under `src/lib/core/`, `src/lib/view/`, or `src/lib/commands/`. `minimal` and `all` MUST be byte-identical to Phase 3!

### Deliverables
1. **4A — `edytor/ai` (`src/lib/ai/{index,proposals,diff,ghost}.ts`):**
   - `aiPlugin()` + `createProposals(editor)` (`begin(target)`, `list()`) returning `Proposal` (`status`, `hunks`, `write(mdChunk)`, `writeBlocks`, `end`, `abort`, `accept(hunkId?)`, `reject(hunkId?)`).
   - Proposals live **outside the document** (structural undo isolation; zero peer/history leaks while streaming); incremental Markdown re-parse + diff; renders edits via `Plugin.decorate` and new blocks via read-only overlay editor; `accept()` runs 1 atomic transaction bracketed by `stopCapturing()` and refuses `stale` hunks where anchored text ≠ `expect`.
2. **4B — `edytor/ai/agent` (`src/lib/ai/agent.ts`, Worker & Node safe):**
   - `createAgentPeer({ url, room, token, actor })` → `AgentPeer` (`read`, `find`, `apply(ops, { expect })`, `propose(ops, { label? })` via `suggest.ts` with `via: 'ai'`, `close`) + `agentTools(peer)` (MCP-compatible JSON Schema tool descriptors, 0 SDK deps).
   - Separate CRDT peer (human `Cmd+Z` never reverts agent, presence shows agent, room enforces `suggest` token, handles `4410` re-seed reconnect).
3. **Repo Wiring:** `scripts/contexts.mjs`, `eslint.config.js` (`HOST_WRITERS` for `src/lib/ai/ghost.ts` overlay + `WORKER_SAFE` for `src/lib/ai/agent.ts`), `scripts/check-worker-bundle.mjs` (add `src/lib/ai/agent.ts`), `edytor-alias.ts`, `registry/edytor.d.ts`, `package.json`, new `ai` + `ai-agent` size probes, docs + `pnpm api:report`.

### Exit Gates (Phase 4)
- `src/tests/v9/ai.oracle.test.ts`: `ai-stream-is-invisible`, `ai-chunking-invariance`, `ai-accept-undo-parity`, `ai-stale-never-corrupts`.
- `test:do` (agent with `suggest` token cannot bypass admission) + `test:hosted` (agent rewrites section B live while human types in section A; human caret & `Cmd+Z` intact).
- `check:worker` passes on `src/lib/ai/agent.ts`; `minimal` and `all` byte-identical; full gate chain.

---

## Phase 5 — `9.6`: Pure Static SSR, React Adapter & Accessibility Audit (Item 6c)

### Deliverables
1. **Pure Worker-Safe SSR (`edytor/ssr` → `src/lib/ssr/tree.ts`):**
   - Pure TypeScript (**zero Svelte imports** so Svelte-free React apps can import it!): `staticTree(doc, kinds)` + `treeToHTML(nodes)`.
   - Scoped cleanly to declarative `tag`, `class`, `attrs`, `blockAttrs` from passed-in `kinds` (not imperative `mount` islands or live editor decorators).
   - Add to `WORKER_SAFE` in `eslint.config.js` and `scripts/check-worker-bundle.mjs`.
2. **Svelte SSR Component (`EdytorSSR.svelte`, exported from `edytor/svelte`):**
   - Renders `staticTree(initial)` with `<svelte:element>` (zero `{@html}`, **0 B in `minimal`**), swaps cleanly to `<Edytor>` on client mount with zero hydration warning and zero CLS.
3. **React Adapter (`edytor/react` → `src/lib/react/index.ts`):**
   - Plain TypeScript using `React.createElement` (no JSX compiler step).
   - Uses **relative imports** to `../core-entry.js` and `../collab-entry.js` (NEVER root `.` / `.svelte`, NEVER self-importing `edytor/...`!).
   - Surface: `useEdytor`, `useEditorState` (`useSyncExternalStore`), `<EdytorContent>`, `<CollaborativeEdytor>` (reusing Phase 3's framework-free `applyRoomAccess`), `reactBlock` / `reactMark` (portals via `mount`).
   - Add `react`, `react-dom`, `@types/react`, `@types/react-dom` to `devDependencies`; make `svelte`, `react`, `react-dom` optional peers in `package.json` (**document clearly** in changelog/README that npm stops auto-installing `svelte` when importing the root entry).
4. **Accessibility Audit (`@axe-core/playwright`):**
   - Zero axe violations across editor, headings, lists, tables, columns, Find bar, slash menu, toolbar, and review/comment overlays; verify keyboard-only navigation and `announcerPlugin`.
5. **Repo Wiring:** `scripts/contexts.mjs`, `eslint.config.js` (`HOST_WRITERS`), `edytor-alias.ts`, `registry/edytor.d.ts`, new `ssr` + `react` probes (externalizing `react` & `react-dom`), docs + `pnpm api:report`.

### Exit Gates (Phase 5)
- `src/tests/v9/ssr.oracle.test.ts`: `ssr-parity` (`staticTree` matches `createRenderer` on `tag`/`class`/`attrs`/`blockAttrs` for every declarative bundled kind).
- Playwright: zero hydration warnings, zero CLS on `EdytorSSR` swap, `@axe-core/playwright` 0 violations.
- **Svelte-free React consumer test in `mktemp -d` OUTSIDE `/Users/arnaud/code/edytor`** (so parent `node_modules/svelte` cannot leak!): installs packed `edytor.tgz` + React only, runs `treeToHTML` + React `renderToString` SSR, Vite build, browser mount/type/undo, and `tsc --noEmit`!
- Full gate chain; `minimal`/`all`/`collab` under budget.

---

## Phase 6 — `10.0`: Flip Defaults to v9 & Clean Deprecation Removal

### Deliverables
1. Flip `edytor/export` (`fromHTML`, `fromMarkdown`) and `DocumentRoom.read()` defaults from v8 `JSONDoc` (`content`) to v9 `JsonDoc` (`runs`).
2. Remove deprecated v8 JSON output mode and legacy mark-based `suggestionsPlugin` (update `all` probe, `registry/edytor/chrome`, `registry/edytor/starter`, and add a `migrate.ts` rule converting any stored `suggestionInsert`/`suggestionDelete` marks cleanly so proposed-deleted text never silently turns into normal text!).
3. Unify `ProtocolCommentThread` → `CommentThread`.
4. Keep wire generation 12 and `edytor/migrate` fully operational.

### Exit Gates (Phase 6)
- `pnpm check:api` diff contains **only** the breaking removals listed in `site/content/docs/reference/migration.mdx` (`## 10.0.0`).
- Full gate chain (`release:check` + `test:crdt` + `test:hosted` + `packed-consumer` Svelte & external `mktemp` React) 100% green.

---

## Ready-to-Use `/goal` Prompts (7 Independent Goals, One Per Phase)

> **Why 7 separate `/goal` runs instead of 1 mega-goal:** keeps each goal under the prompt limit, matches the repo's one-PR-per-release rule (`publish.yml` runs on every `v*` tag), enforces explicit STOP/GO checkpoints on the Phase 2 byte bank and Phase 3 undo spike, and ensures every gate's exit code is clearly visible in the transcript.

### Shared Preamble (included in every goal)
- Repo: `/Users/arnaud/code/edytor` · Plan: `docs/archive/v10/edytor-v9x-to-v10-plan.md` + `docs/archive/v10/ledger.md` (committed in Phase 0).
- One branch & one PR for this phase; **NEVER** merge, tag, publish, touch `.claude/`, skip/weaken a test, or raise any existing number in `bundle-budget.json`.
- **Two valid exit states:**
  - **DONE:** PR is open with `CI passed` green, every gate command + exit code printed in transcript, `ledger.md` row updated. Then STOP (founder merges & tags).
  - **BLOCKED:** Same gate failed 3 times, a byte bank or spike missed its target, or a founder decision is required. Print concrete evidence and STOP.

### Goal 0 — Phase 0 (`9.1.1`)
```markdown
/goal Execute Phase 0 (9.1.1) of the Opus-reviewed Edytor v9.1.1→v10 plan: fix BOTH live P0 table data-loss paths (numeric `data.columns` widths AND unlabelled cells in unmigrated v8 `{id}` tables), deflake `columns-parity.spec.ts:196`, archive the plan + `ledger.md` in `docs/archive/v10/`, refresh stale v8 pointers in `AGENTS.md`, bump to `9.1.1`, and open a green PR to `master`.

## Context & Hard Rules
- Repo: `/Users/arnaud/code/edytor`. Start from clean `master` (`83c244d3` or latest `origin/master`), create branch `fix/v9.1.1-table-dataloss`.
- Plan source to copy into `docs/archive/v10/edytor-v9x-to-v10-plan.md`: `/Users/arnaud/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/aa3ae1ca-0cec-46eb-96a6-a93792043172/edytor-v9x-to-v10-plan.md` (read in full first).
- NEVER raise `bundle-budget.json`, NEVER touch `.claude/`, NEVER weaken/skip a test, and DO NOT merge or tag (founder merges & tags `v9.1.1` once PR CI is green; hosted CI job goes in follow-up PR 0b AFTER `9.1.1` is live on npm).

## Tasks (in order, oracle/test-first)
1. Copy the plan to `docs/archive/v10/edytor-v9x-to-v10-plan.md` and create `docs/archive/v10/ledger.md` tracking Phases 0–6. Update stale v8 directory pointers in `AGENTS.md` to live `core/`, `commands/`, `view/`, `plugins/`, `svelte/`, `crdt/v9/`.
2. Write FAILING tests first (confirm RED) covering:
   - A v9 table with numeric `data.columns` (`[120, 200]`) survives room `toJSON()`, `cutDocument` (re-seed), `restoreDocument`, and cross-room move.
   - An unmigrated v8 `{id}` table after v9 `addTableRow` / `addTableColumn` (`[{id},{id},120]` + unlabelled cells) preserves every row and column across room `toJSON()`, `cutDocument`, `restoreDocument`, and cross-room move.
   - v9 code blocks survive `cutDocument` and `restoreDocument`.
3. Implement the minimal fixes:
   - `src/lib/crdt/tables.ts` (`columnIds`): return `null` when `Array.isArray(columns)` is non-empty with zero string `id` entries.
   - `src/lib/crdt/tables.ts` & `src/lib/crdt/text/index/build.ts`: unlabelled cells in a table listing `{id}` columns always show last (never hidden).
4. Reproduce and deflake `tests/editor-dom/columns-parity.spec.ts:196` (verify 10 consecutive runs pass on Chromium).
5. Bump version to `9.1.1` (`package.json`, `AGENTS.md`, `site/scripts/served-versions.txt`, `site/content/docs/reference/migration.mdx` advising Worker hosts to redeploy first).
6. Run ALL gates and print exact exit codes: `pnpm release:check`, `pnpm test:crdt`, `pnpm test:hosted --project=chromium`, `sh tests/packed-consumer/run.sh`.
7. Update `docs/archive/v10/ledger.md` Phase 0 row, push `fix/v9.1.1-table-dataloss`, open PR to `master`, watch until `CI passed` is GREEN, then unwatch and report **DONE** (or **BLOCKED** if any gate fails 3 times).
```

### Goal 0b — Hosted CI Wiring (Run Immediately After `9.1.1` Is Live on npm)
```markdown
/goal Add the `hosted` Playwright job to `.github/workflows/ci.yml` per `docs/archive/v10/edytor-v9x-to-v10-plan.md` Phase 0b: verify `npm view edytor version` is `9.1.1` and `master` is clean, place `hosted` AFTER the sharded `chromium` job (so `ci-gates.test.ts` still finds the sharded job first), install Chromium/Firefox/WebKit (for `hosted.spec.ts:290`), wire into `passed.needs`, update `ci-gates.test.ts` and `CONTRIBUTING.md`, open PR to `master`, wait for `CI passed` green, unwatch, and report DONE (or BLOCKED). Never merge, tag, or touch `.claude/`.
```

### Goal 1 — Phase 1 (`9.2`: One Document + Cheap DX)
```markdown
/goal Execute Phase 1 (9.2) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.1.1`, and `ledger.md` shows Phase 0 + 0b done. Work on branch `feat/v9.2-one-document`: (0) bank >= 400 B in `minimal` first with zero behavior change (STOP/BLOCKED if `minimal > 76,600 B`), (1) create `crdt/v9/json.ts`, split `crdt/v9/migrate-json.ts`, stop flattening `{id}` columns in `migrate.ts`, (2) accept both `runs` and `content` in `edytor/export` + `{ schema: 9 }` + `export/kinds.ts`, (3) add `DocumentRoom.read({ schema: 9 })` + `onLoad` `runs` support + adopt room layout/table roles & mark edges on `createCrdtBackend`, (4) add `BlockDef.html/markdown/parse` types (no `validate`), `inputRulesPlugin`, `pluginKey`, `announcerPlugin`, explicit `id`/`aria-labelledby`/`aria-describedby` props on Svelte components (no `{...rest}`), (5) fix `scripts/bundle-size.mjs` subpath aliasing, add `one-document.oracle.test.ts`, update docs + `pnpm api:report` + `9.2.0` bump, run `release:check` + `test:crdt` + `test:hosted --project=chromium` + `packed-consumer`, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise `bundle-budget.json`, merge, tag, or touch `.claude/`.
```

### Goal 2 — Phase 2 (`9.3`: Tables + Custom Block Clipboard)
```markdown
/goal Execute Phase 2 (9.3) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.2.0`, and `ledger.md` shows Phase 1 done. Work on branch `feat/v9.3-tables`: (1) FIRST bank >= 2.5 KB in `all` with zero behavior change (STOP/BLOCKED if `all > 174,500 B`), (2) implement deterministic stable column IDs (`[{id, width?}]` + `cell.data.column`) + `tableColumns`/`ensureColumnIds`, (3) wire O(1) `normalizeTableInTx` into `tablePlugin.normalize`, (4) implement rectangular multi-cell selection (`{ kind: 'blocks', ids }`, Shift+Arrow, drag, Delete/Bold/copy-paste, `cellRect`), (5) wire `BlockDef.html/parse` in `commands/html.ts`, (6) add `tables-collab.oracle.test.ts` + 3-engine Playwright tests, update docs + `pnpm api:report` + `9.3.0` bump, run `release:check` + `test:crdt` + `test:hosted --project=chromium` + `packed-consumer`, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise `bundle-budget.json`, merge, tag, or touch `.claude/`.
```

### Goal 3 — Phase 3 (`9.4`: Collaborative Review Layer)
```markdown
/goal Execute Phase 3 (9.4) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.3.0`, and `ledger.md` shows Phase 2 done. Work on branch `feat/v9.4-review`: (0) FIRST run the mandatory spike test proving `crdt/doc/suggest.ts` on a v9 `CrdtBackend` renders via decorations, undoes/redoes under its minted writer clientId, and is admitted intact by `DocumentRoom` with `access: 'suggest'` (STOP/BLOCKED with evidence if it fails), (1) extend `SyncHandle` (`access`, `onAccess`, `watchComments`) + framework-free `applyRoomAccess` helper wired into `CollaborativeEdytor.svelte` (fail-closed), (2) create `edytor/review` (`reviewPlugin`, `ReviewController`, `bridge.ts`) + format suggestions on writer record node per founder decision, (3) wire `commentsPlugin`/`createCommentsController` to live `CommentsClient` + `ProtocolCommentThread`, (4) update `contexts.mjs`, `eslint.config.js` (`HOST_WRITERS`), `edytor-alias.ts`, `registry/edytor.d.ts`, `bundle-size.mjs`/`bundle-budget.json` (new `review` probe only), add `review.oracle.test.ts` + `test:do` + `test:hosted`, update docs + `pnpm api:report` + `9.4.0` bump, run all gates, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise existing `bundle-budget.json` numbers, merge, tag, or touch `.claude/`.
```

### Goal 4 — Phase 4 (`9.5`: AI-Native CRDT)
```markdown
/goal Execute Phase 4 (9.5) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.4.0`, and `ledger.md` shows Phase 3 done. Work on branch `feat/v9.5-ai` with ZERO edits under `src/lib/core/`, `src/lib/view/`, or `src/lib/commands/` (`minimal` and `all` must stay byte-identical): (1) build `edytor/ai` (`aiPlugin`, `createProposals`, out-of-doc streaming Markdown diff via decorations + read-only overlay, 1-step atomic `accept()`, stale guard), (2) build Worker-safe `edytor/ai/agent` (`createAgentPeer`, `apply` with `expect`, `propose` via `suggest.ts` `via: 'ai'`, `agentTools` MCP schemas, `4410` re-seed reconnect), (3) update `contexts.mjs`, `eslint.config.js` (`HOST_WRITERS` + `WORKER_SAFE`), `check-worker-bundle.mjs`, `edytor-alias.ts`, `registry/edytor.d.ts`, new `ai`/`ai-agent` probes, add `ai.oracle.test.ts` + `test:do` + `test:hosted`, update docs + `pnpm api:report` + `9.5.0` bump, run all gates, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise existing `bundle-budget.json` numbers, merge, tag, or touch `.claude/`.
```

### Goal 5 — Phase 5 (`9.6`: Static SSR, React Adapter & Accessibility)
```markdown
/goal Execute Phase 5 (9.6) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.5.0`, and `ledger.md` shows Phase 4 done. Work on branch `feat/v9.6-ssr-react-a11y`: (1) build pure Worker-safe `edytor/ssr` (`src/lib/ssr/tree.ts`: `staticTree`, `treeToHTML`, zero Svelte), (2) export `EdytorSSR.svelte` from `edytor/svelte` (using `<svelte:element>`, zero `{@html}`, 0 B in `minimal`), (3) build plain-TS `edytor/react` (`src/lib/react/index.ts` via `React.createElement` + relative imports only: `useEdytor`, `useEditorState`, `EdytorContent`, `CollaborativeEdytor` reusing `applyRoomAccess`, `reactBlock`/`reactMark`), make `svelte`/`react`/`react-dom` optional peers in `package.json`, (4) run `@axe-core/playwright` audit (0 violations), (5) update `contexts.mjs`, `eslint.config.js`, `check-worker-bundle.mjs`, `edytor-alias.ts`, `registry/edytor.d.ts`, new `ssr`/`react` probes (externalizing `react`/`react-dom`), add `ssr.oracle.test.ts` + external `mktemp -d` Svelte-free React packed-consumer test, update docs + `pnpm api:report` + `9.6.0` bump, run all gates, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise existing `bundle-budget.json` numbers, merge, tag, or touch `.claude/`.
```

### Goal 6 — Phase 6 (`10.0`: Clean v9 Defaults & Deprecation Removal)
```markdown
/goal Execute Phase 6 (10.0) of `docs/archive/v10/edytor-v9x-to-v10-plan.md`: verify clean `master`, `npm view edytor version` is `9.6.0`, and `ledger.md` shows Phase 5 done. Work on branch `feat/v10.0-clean-v9`: flip `edytor/export` and `DocumentRoom.read()` defaults to v9 `JsonDoc` (`runs`), remove v8 JSON output mode and mark-based `suggestionsPlugin` (updating `all` probe, `registry/edytor/{chrome,starter}`, and adding a `migrate.ts` rule for stored `suggestionInsert`/`suggestionDelete` marks), unify `ProtocolCommentThread` → `CommentThread`, keep generation 12 and `edytor/migrate` intact, verify `pnpm check:api` diff contains ONLY the documented removals in `migration.mdx` (`## 10.0.0`), run all gates including Svelte + external `mktemp` React packed-consumer tests, update `ledger.md`, open PR, wait for `CI passed` green, unwatch, and report DONE/BLOCKED. Never raise existing `bundle-budget.json` numbers, merge, tag, or touch `.claude/`.
```
