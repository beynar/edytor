# Edytor v9.1.1 → v10.0 Execution Ledger

Tracks each phase of [edytor-v9x-to-v10-plan.md](./edytor-v9x-to-v10-plan.md).

| Phase | Target | Branch / PR | Status | npm Version | `minimal` / `all` / `collab` (B) | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **0** | `9.1.1` — P0 table data-loss fixes + deflake `columns-parity` + archive plan + refresh `AGENTS.md` | `fix/v9.1.1-table-dataloss` (PR #55) | `pr_open` | `9.1.1` (ready to merge/tag) | `76,977` / `176,995` / `225,029` | Fixed numeric/mixed `data.columns`, `LAST_CELL + rank` unlabelled cell ordering, v9 `patchTableColumns` width normalization & padding, CRDT no-op undo/redo coalescing parity, promoted cell `slotRank`, in-place column resize handles; all gates exit 0 |
| **0b** | `hosted` Playwright job in `ci.yml` (after `9.1.1` on npm) | — | `pending` | — | — | Must sit after sharded `chromium` job in `ci.yml` |
| **1** | `9.2.0` — `minimal` byte bank (≥ 400 B) + One Document (`json.ts`, `export`, `DocumentRoom`, client roles) + cheap DX | — | `pending` | — | — | Also stop flattening `{id}` columns in `migrate.ts` |
| **2** | `9.3.0` — `all` byte bank (≥ 2.5 KB) + Tables (column IDs, `normalize`, rect selection) + custom block clipboard | — | `pending` | — | — | Hard stop if `all > 174,500 B` after Step 1 |
| **3** | `9.4.0` — Undo spike + `edytor/review` (`suggest.ts` bridge) + live CRDT comments + `applyRoomAccess` | — | `pending` | — | — | Hard stop if undo client-ID spike fails |
| **4** | `9.5.0` — `edytor/ai` (streaming proposals) + `edytor/ai/agent` (Worker-safe CRDT peer) | — | `pending` | — | — | Zero edits under `core/`, `view/`, `commands/` |
| **5** | `9.6.0` — Pure `edytor/ssr` + `EdytorSSR` + `edytor/react` + `@axe-core/playwright` | — | `pending` | — | — | External `mktemp -d` Svelte-free React consumer test |
| **6** | `10.0.0` — Flip defaults to v9, migrate/remove v8 JSON & mark-based suggestions, unify `CommentThread` | — | `pending` | — | — | Keeps wire generation 12 & `edytor/migrate` |
