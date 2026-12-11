# Edytor v9.1.1 → v10.0 Execution Ledger

Tracks each phase of [edytor-v9x-to-v10-plan.md](./edytor-v9x-to-v10-plan.md).

| Phase | Target | Branch / PR | Status | npm Version | `minimal` / `all` / `collab` (B) | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **0** | `9.1.1` — P0 table data-loss fixes + deflake `columns-parity` + archive plan + refresh `AGENTS.md` | `fix/v9.1.1-table-dataloss` (PR #55) | `done` | `9.1.1` (`448aa685`) | `76,977` / `176,995` / `225,029` | Merged PR #55 with Opus `GO` + 15/15 CI green; fixed numeric/mixed `data.columns`, `LAST_CELL + rank`, `patchTableColumns`, CRDT empty undo/redo coalescing, promoted `slotRank`, in-place column resize handles |
| **0b** | `hosted` Playwright job in `ci.yml` + `revocation.test.ts` & `version-history.test.ts` clock deflakes | `ci/hosted-job` (PR #56) | `done` | `9.1.1` | `76,977` / `176,995` / `225,029` | Placed after sharded `chromium` job in `ci.yml`; installs chromium/firefox/webkit; uploads `.artifacts/hosted/test-results/` on failure |
| **1** | `9.2.0` — `minimal` byte bank (≥ 400 B) + One Document (`json.ts`, `export`, `DocumentRoom`, client roles) + cheap DX | `feat/v9.2-one-document` (PR #57) | `in_progress` | `9.2.0` | `76,870` / `176,871` / `227,481` | Banked 682 B before ARIA props (`76,295 B`); `one-document.oracle.test.ts` (two-YDoc parity + rich export) + `v92-opus-regressions.test.ts` (13 tests) + `v9-one-document.test.ts` + `v92-dx-plugins.test.ts`; `edytor/export` 0 Yjs modules; `test:hosted` 14/14, `test:dst` 12/12, `packed-consumer` PASS |
| **2** | `9.3.0` — `all` byte bank (≥ 2.5 KB) + Tables (column IDs, `normalize`, rect selection) + custom block clipboard | — | `pending` | — | — | Hard stop if `all > 174,500 B` after Step 1 |
| **3** | `9.4.0` — Undo spike + `edytor/review` (`suggest.ts` bridge) + live CRDT comments + `applyRoomAccess` | — | `pending` | — | — | Hard stop if undo client-ID spike fails |
| **4** | `9.5.0` — `edytor/ai` (streaming proposals) + `edytor/ai/agent` (Worker-safe CRDT peer) | — | `pending` | — | — | Zero edits under `core/`, `view/`, `commands/` |
| **5** | `9.6.0` — Default built-in SSR (`ssr?: boolean = true`, 0 B client) + `edytor/react` + `@axe-core/playwright` | — | `pending` | — | — | External `mktemp -d` Svelte-free React consumer test |
| **6** | `10.0.0` — Flip defaults to v9, migrate/remove v8 JSON & mark-based suggestions, unify `CommentThread` | — | `pending` | — | — | Keeps wire generation 12 & `edytor/migrate` |
