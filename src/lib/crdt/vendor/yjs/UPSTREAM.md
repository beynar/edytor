# Vendored Yjs v14 — provenance & patch manifest

This directory vendors the Yjs v14 engine source plus the exact local patches
applied on top — an owned fork (an architecture-v2 decision): YP8 prunes everything
edytor does not run on. Do not edit files under `src/` by hand — apply a
recorded patch and document it here.

## Pinned source

| Field | Value |
| ----- | ----- |
| Upstream repo | `github.com/yjs/yjs` |
| Commit | `96c96e1fcb1ef6ce866d5264b3f97f7f77b11f64` (upstream `main` HEAD at vendor time) |
| Upstream package | `@y/y@14.0.0-rc.26` (latest published release, 2026-09-07) |
| Tarball | `https://github.com/yjs/yjs/archive/96c96e1fcb1ef6ce866d5264b3f97f7f77b11f64.tar.gz` |
| Tarball SHA-256 | `4b5ad4100dcbd211fa33b420c0a992564e84286b654259a67e64c05af08d7b85` |
| License | MIT, © Kevin Jahns — see `LICENSE` |
| Upstream engines | `node >= 22.0.0`, `npm >= 8.0.0` (recorded in edytor `package.json#engines`) |

## Dependency pins (edytor `package.json` / `pnpm-lock.yaml`)

| Package | Pin | Purpose |
| ------- | --- | ------- |
| `lib0-v14` | `npm:lib0@1.0.0-rc.32` | the engine's `lib0` dep (`^1.0.0-rc.29` upstream), **aliased** so the name never meets the `lib0@0.2` line `yjs@13` installs for itself |
| `@y/protocols` | `1.0.6-rc.1` (devDep) | installs the pristine `@y/y@14.0.0-rc.26` (its peer, override-pinned) that `bench/lib/mk-baseline.sh` materializes for the differential lanes; the protocol ports in `src/lib/crdt/protocols/` cite it |
| `yjs` | `13.6.30` (devDep) | the v13 engine, for the legacy-fixture and v13→v14 migration tests only (never shipped) |
| `yjs-14-move` | `npm:yjs@14.0.0-1` (devDep) | the historical move-engine regression test (`src/tests/crdt/historical/issue-694.test.ts`) |

The v13 provider stack (`y-protocols`, `y-websocket`, `y-indexeddb`, `lib0@0.2`)
is no longer a dependency of any kind: `tests/packed-consumer/smoke.js` and
`src/tests/crdt/boundary-attacks/public-boundary.test.ts` refuse it.

## Layout

```text
src/        upstream src/, plus patches YP1 (import specifiers), YP4, YP5, YP7, YP8 (pruning), YP9–YP15, YP16 (no delta layer), YP17 (one update encoding), YP18 (no undo manager), YP19 (only what edytor calls), YP20 (hold records), YP21 (claim items), YP22 (move records), YP23 (a block set's trim), YP24 (a string table per update), YP25 (paired marks written in parts), YP26 (a client table per update), YP27 (the parent kind in the info byte), YP28 (large integers in content values), YP29 (a collected mark or claim keeps its class), YP30 (a transaction's `beforeCommit`), YP31 (a hold inside a nested node holds nothing), YP32 (a delete that proposes), YP33 (one transaction log), YP34 (an update read at an earlier state) and YP35 (compact codec/cursor/struct unification and native runtime primitives)
global.d.ts upstream global.d.ts, plus patches YP1, YP8 and YP19
dts/        generated TypeScript declarations (not upstream source — see below)
LICENSE     upstream MIT license, verbatim
UPSTREAM.md this file
```

Upstream test suite is vendored **outside** `src/lib` at
`vendor-tests/yjs/tests/` so it never ships in `dist`; since YP8 it is pruned to
the kept surface.

## Watching upstream

`.github/workflows/upstream.yml` runs every Monday (and on demand, for a
given version): `scripts/upstream-check.mjs` asks npm for a `@y/y` above
the pin by semver within its major line (14.x, pre-releases included), and
when there is one downloads both tarballs (each checked against the
registry's `dist.integrity`), writes `upstream.diff` (pin → newer, YP1
applied to both) and `fork.diff` (newer → this tree, both carrying YP1) into
the run's artifact, says in the summary whether the installed `lib0-v14`
satisfies the newer engine's `lib0` range (a mismatch is a run warning: a
red check may then be the older lib0, not the fork), then materializes the newer engine as `bench/vendor-baseline/yjs`
so the baseline leg of `src/tests/crdt/hardening/search-marker-format.test.ts`
(identical stores after every operation, each read back from its own
engine's encoding) runs against it. There is no wire interop to check since
YP24: the fork's update encoding is its own. A red run
means the re-sync needs care; the re-sync itself is the manual recipe under
YP8. Locally: `node scripts/upstream-check.mjs`, then that check, then
`bench/lib/mk-baseline.sh` to restore the pinned baseline.

## Local patches

### YP1 — `lib0/` → `lib0-v14/` import specifier rewrite (`src/**`, `global.d.ts`)

Reason: the repo kept `lib0@0.2.117` for the v13 runtime when the engine was
vendored, and the v14 engine needs `lib0@1.0.0-rc.32`; the engine's is the
`lib0-v14` npm alias (the v13 line is now only `yjs@13`'s own, for the
migration tests), so the vendored source references `lib0-v14/*` literally — **no
Vite/bundler alias is involved at runtime or in the packed artifact**.

110 occurrences rewritten (imports and `import('lib0/…')` JSDoc references).
Reproduce:

```sh
# from the pristine upstream tree
find src -name '*.js' -exec sed -i '' 's|lib0/|lib0-v14/|g' {} +
sed -i '' 's|lib0/|lib0-v14/|g' global.d.ts
```

Verify: `grep -rn "lib0/" src global.d.ts | grep -v "lib0-v14/"` — only prose
mentions of "lib0" (comments) remain; every `lib0-v14` occurrence is followed
by `/`.

### YP2 — vendored test specifier rewrite (`vendor-tests/yjs/tests/**`)

Same `lib0/` → `lib0-v14/` rewrite, plus relative `../src/` specifiers
retargeted to the vendored tree, plus the `@y/protocols/sync` import in
`testHelper.js` redirected to a local shim (YP3). Reproduce:

```sh
cd vendor-tests/yjs/tests
find . -name '*.js' -exec sed -i '' \
  -e "s|from 'lib0/|from 'lib0-v14/|g" \
  -e "s|import('lib0/|import('lib0-v14/|g" \
  -e "s|from '\.\./src/|from '../../../src/lib/crdt/vendor/yjs/src/|g" \
  -e "s|import('\.\./src/|import('../../../src/lib/crdt/vendor/yjs/src/|g" \
  -e "s|from '@y/protocols/sync'|from './sync-shim.js'|g" {} +
```

### YP3 — `vendor-tests/yjs/tests/sync-shim.js` (new file, test-only)

Verbatim port of `@y/protocols@1.0.6-rc.1` `src/sync.js` (MIT, Kevin Jahns)
with the engine import retargeted from `@y/y` to the vendored source and
`lib0/*` → `lib0-v14/*`. Required because the published `@y/protocols` would
construct a **second engine copy** from npm `@y/y`, breaking `instanceof`
checks against vendored docs. Test code only — not shipped.

### YP4 — format-aware search-marker checkpoints for `applyDelta` + relative positions (WU9)

Reason: profiling the corrected WU8 baseline showed `YNode#applyDelta` always
starts its `ItemTextListPosition` walk at `_start` — every delta pays
O(items-to-target) — and `createAbsolutePositionFromRelativePosition` /
`createRelativePositionFromTypeIndex` walk the linked list linearly to sum
visible length. On a 60 k-item fragmented doc: distant `retain+insert`
≈ 4.1 ms/op, distant anchor resolve ≈ 0.23 ms/op. Upstream's
`ArraySearchMarker` pool already accelerates *index* lookups
(`typeListGet`, `typeListInsertGenerics`, `findMarker`) but was unusable for
`applyDelta` because the cursor also needs `currentFormats` — which upstream
kept disabled outright (`ContentFormat.integrate` set
`p._searchMarker = null`).

Patch (all in `src/`):

- `ynode.js` — `ArraySearchMarker` gains a `formats` field: a snapshot of a
  cursor's `currentFormats` at the marker's position (left edge of `p`),
  `null` when unknown. Written **only at quiescent points** — the end of
  `applyDelta` (post-op cursor state), after each retain op, and
  `findMarker`'s read walks — never mid-mutation: `formatText`'s in-flight
  `currentFormats` is transient and proved able to capture state invalidated
  later in the same operation.
- `ynode.js` — `updateMarkerFormats(parent, currPos, format)` folds a freshly
  integrated `ContentFormat` into snapshots at-or-right of the insertion
  (called from `insertFormats` / `insertNegatedFormats`). Positions compare
  in *list order*, not index space: markers anchored in the same-index run
  ending at `currPos.left` must not observe it. **Same-key boundary (R1
  repair):** the fold walks right from the insertion and stops at the first
  *live* `ContentFormat` that sets the same key — a snapshot anchored beyond
  that boundary still draws the key from the intervening marker, so folding
  the new one in would corrupt it (pre-repair, a `retain(50)+insert(Z,{b})`
  negation overwrote the snapshot inside a `[100,200)` bold span with `{}`,
  and the next seeded insert dropped bold from the span tail). Markers
  anchored *on* the boundary item are still updated — their snapshot is the
  state at their left edge, which precedes the boundary item's own effect.
  Candidates the walk never reaches (stale record: unlinked/merged anchor or
  an index lying about the true position) get `formats = null` instead of a
  blind update — invalidate, never corrupt.
- `ynode.js` — `applyDelta` seeds `currPos` from the best marker when the
  first op is a *pure* positioning retain (`op0.format == null &&
  op0.attribution == null` — lib0's `_isPlainRetain`), `renderer === null`,
  and the marker carries a snapshot. Eligibility: `m.index <= retain` after
  stepping left over countable/non-deleted items only (bounded, 64 steps —
  crossing a format marker or tombstone rejects the seed), anchor linkage
  verified, and `p` must be the *first* item at its index (upstream's walk
  stops on the first unprocessed item — format markers/deleted items sharing
  the index would seed a different list position). Only the leading retain is
  shortened; formatted retains are never shortened (their prefix applies
  formats).
- `ynode.js` — marker planting at quiescent points via `plantMarker`
  (dedupes same-index records). At the tail (`currPos.right === null`) the
  marker anchors on the last countable/non-deleted item with
  `index -= p.length` — sequential appends otherwise never produce a
  seedable checkpoint since every quiescent point sits at the tail; a
  countable item doesn't change format state so the tail `currentFormats`
  is also its left-edge state.
- `ynode.js` — `findMarker` folds `walkFormats` while walking right from a
  snapshot-carrying marker so returned markers carry a valid snapshot;
  left-walks drop it (state not reconstructable backwards).
- `ynode.js` — `overwriteMarker` and the `updateMarkerChanges` re-anchor
  clear `formats` (position changed → snapshot stale).
- `structs/Item.js` — `Item#delete` clears all snapshots in the parent when
  tombstoning a `ContentFormat` (the only path that changes format state
  without an insert; every cleanup path routes through `Item#delete`).
- `structs/Item.js` — `Item#mergeWith` clears `formats` on re-anchored
  markers (anchor moved left → snapshot stale).
- `structs/Item.js` — `ContentFormat.integrate` no longer nulls
  `p._searchMarker`: the marker *index* stays valid across format
  integrations (format items are non-countable); snapshots are maintained by
  the hooks above. Wholesale clears (`_searchMarker.length = 0`) still cover
  remote integration and undo.
- `utils/RelativePosition.js` — `createRelativePositionFromTypeIndex` and
  `createAbsolutePositionFromRelativePosition` seed/stop-early via
  `findMarker` + marked items (index space only — no formats needed).
  `marker.index` semantics: left edge of `p`, i.e. count of rendered units
  strictly before it.

Invalidation coverage (audit): format-item inserts → `updateMarkerFormats`
(same-key-bounded fold; unreachable anchors → `formats = null`); format-item
tombstones → `Item#delete` hook; re-anchors → `overwriteMarker` /
`updateMarkerChanges`; merges → `Item#mergeWith`; index shifts →
`updateMarkerChanges` (position preserved); remote → `_callObserver` clears;
undo/redo → `UndoManager` clears on `subProps.has(null)`; GC-unlinked anchors
→ linkage check in seed + candidate invalidation in `updateMarkerFormats`;
`Item.split` keeps the original as the left part so anchors stay valid;
renderer paths excluded (`renderer === null` gate — markers record raw
countable space which renderers don't affect).

Correctness oracle: `src/tests/crdt/marker-seed.test.ts` replays identical op
streams with markers enabled vs disabled (`_searchMarker = null` makes every
added path inert = upstream behavior) and requires **byte-identical**
`encodeStateAsUpdate` output plus identical rendered deltas — covering
distant inserts, formatted retains, format-marker inserts, deletes, undo/
redo, remote apply, GC, nested modify ops, merge/split cycles.
`src/tests/crdt/hardening/search-marker-format.test.ts` pins the same-key boundary
rule (the R1 review's YP4 corruption), runs randomized + structured
differential replays (patched vs disabled vs materialized pre-P4 baseline)
with per-op `toDelta` + store-byte equality across insert/delete/format/
undo/remote/GC schedules, and a one-off 18 000-op triple-fixture fuzz ran
clean. Development history: an earlier variant filled snapshots from
`forward()` mid-mutation — a differential test caught a stale `{hl,b}` vs
true `{hl}` state (byte-divergent stores, same render); the quiescent-write
design closes the invariant by construction. The follow-up review then found
the unbounded fold itself (the [100,200) shadowing case above) — fixed by
the boundary rule + conservative invalidation, not by disabling seeding.
`bench/lib/interop.mjs` syncs patched ↔ git-HEAD baseline peers via
`applyUpdate` — all checks pass.

### YP5 — shared item-piece traversal + bounded read-only `RangeCursor` (U3)

Reason: Edytor's formatted range reads and the engine's own `toDelta`
carried **two** physical-sequence interpretations (the Edytor-side reader
folded format markers over `node._start` on its own, plus a private
checkpoint index). U3 consolidates the interpretation into the engine:
`toDelta` and bounded range reads now consume the same item-piece
traversal, and the YP4 format-aware markers double as the read cursor's
checkpoints — the Edytor-side index is deleted.

Patch (all in `src/` unless noted):

- `utils/renderer-helpers.js` — new `readItemPieces(out, renderer, item,
  scratch?)`: the `AttributedContent` pieces one item contributes to a
  *current-state* render — renderer-claimed → `readContent` mode `1`;
  `ContentFormat` → one marker piece; tombstoned → nothing; otherwise the
  item whole. This is the single physical-sequence interpretation both
  consumers share. `scratch` is a caller-owned `AttributedContent` reused
  for the single trivial piece — both consumers drain `out` before the
  next item, so the common live-content path stays allocation-free
  (renderer-claimed items always allocate their own pieces).
- `ynode.js` — `YNode#toDelta`'s current-state walk
  (`itemsToRender === null && !retainInserts`) now iterates
  `readItemPieces` + `processContent` instead of its inlined dispatch —
  op-identical output (the same `useFormats`/`insert`/`deep`-ContentType/
  marker-fold state machine consumes the pieces); change renders and
  `retainInserts` overlays keep their original paths.
- `ynode.js` — `plantSearchMarker(parent, p, index, formats)` exported:
  the read-side counterpart of `plantMarker` — plants a format-aware
  marker at an explicit `{p, left-edge index, formats}` triple without an
  `ItemTextListPosition`, deduping same-index records identically.
- `utils/RangeCursor.js` (new file) — `RangeCursor`: a forward-only,
  read-only cursor over one `YNode` list. `read(i0, i1, stats?)` seeks via
  the `_searchMarker` pool, walks `readItemPieces` per item folding
  `ContentFormat` state exactly like `ItemTextListPosition#forward`
  (tombstoned markers apply nothing), and emits `RangePiece`s — content
  (borrowed), first-element `id`, rendered `index`/`offset`/`len`,
  effective `deleted`, native `attrs` (the
  `createAttributionFromAttributionItems` inputs), and the folded
  `formats` object (shared per fold state — read-only for consumers).
  Semantics preserved: countable vs non-countable, deleted and
  restored/attributed-tombstone content, renderer-aware splitting and
  `contentLength`, UTF-16 string clipping identical to clipping a
  `toDelta` insert op, inline/element content, read-your-writes
  mid-transaction. Two deliberate design points:
  - **Read seed is weaker than the mutation seed (YP4):** a read may resume
    on *any* linked item at-or-left of the target — the forward fold
    reproduces format state — while `applyDelta` still requires the
    *first* item at the index (`a[b]b[b=null]c`: a tail marker anchored on
    `c` seeds reads but is correctly rejected for mutations — pinned by
    test). Both consume the same marker records.
  - **Read-driven planting:** cold walks record sparse markers every
    `READ_PLANT_GAP = 64` items stepped (`renderer === null` only) —
    `findMarker`'s merge-left rule cannot anchor mid-run in
    same-client-contiguous lists, so read workloads keep the pool filled
    themselves. Bounded cost: O(checkpoint-gap + range), never O(text).
  - **Purity:** reads never open a transaction — no updates, no item
    splits, no undo-state changes, no renderer install/mutation. The only
    writes are `_searchMarker` maintenance — the same adaptive cache
    writes upstream's own read-path lookups perform — non-replicated and
    behavior-invisible (byte-identical stores with the pool disabled).
- `index.js` — exports `RangeCursor`.

Correctness oracle: `src/tests/crdt/range-cursor.test.ts` — bounded
output vs the whole-node `toDelta` reference over every range (marks
inherited across boundaries, null clears, surrogate/code-unit clipping,
inline atoms, tombstoned content+markers, attribution via
`AttributionsRenderer` (since YP8: its test port `ContentMapRenderer`), remote `applyUpdate`, undo/redo,
open-transaction reads, forward/backward/repeated cursor reuse), read
purity (no updates/splits/undo/renderer changes; marker perturbation
invisible to mutations), traversal bounds, and the
`a[b]b[b=null]c` read-seed-vs-mutation-seed counterexample.
`src/tests/crdt/runs/range-reads.test.ts` +
`text-model-probes/range-read-hazards.test.ts` cover the Edytor projection: parity vs
the pre-WU8 `toDelta().toJSON()` oracle at every range, marker pinning
(`index` = anchor's left edge, `formats` = fold at that edge), the
marks-alias boundary (corruption is confined to one cursor — marker
snapshots are adopted by private copy), and maintained-view work bounds.

Measured (see `docs/archive/crdt-v14-execution-ledger.md` U3 entry for the full
table): seeded 2k reads of a shared 100k formatted text stay range-sized
(mean 49 items + 32 markers walked per read, down from 62 + 41 with the
WU8 Edytor-side index; warm p50 ≈ 0.012 ms) with the marker pool filling
adaptively; `firstReadMs` carries the one cold walk. Routing `toDelta`'s
current-state items through `readItemPieces` + `processContent` costs a
modest per-item overhead vs the inlined dispatch it replaced (measured
≈ 0-15 %, within run-to-run noise on the 10-sample bench) — the
documented price of sharing the interpretation; the `scratch` reuse keeps
the common path allocation-free.

YP4 measured (`node bench/lib/engine-micro.mjs quick`, 20 000-char fragmented
text = 60 k list items; before = `ENGINE_DIR=../vendor-baseline/yjs`
materialized HEAD copies; post-R1-repair numbers): distant `retain+insert`
1.80 → 0.92 ms/op (~2×), mid 0.99 → 0.50 (~2×), near unchanged (~0.007 ms —
walk already short), scattered distant 1.01 → 0.83 (~1.2×, no regression),
sequential append 1.02 → 1.01 (parity on the format-dense fixture — see
below); `createAbsolutePositionFromRelativePosition` single distant 0.14 →
0.0004 ms/op, `createRelativePositionFromTypeIndex` distant 0.13 → 0.0005
ms/op, ×200-anchor resolve 13.2 → 0.46 ms/op (~29×). The R1 boundary repair
cost nothing measurable — it bounds a walk that only runs when a format
item is integrated locally. On fragmented text WITHOUT format guards
(alternating-client churn, 10 k items) sequential append goes ~1.0 → 0.009
ms/op. On the format-dense fixture sequential positions are format-guarded
— the first-at-index check correctly rejects the seed (upstream's walk
would land on a different item in the same-index run), so that workload
stays ~1.0 ms/op; the win is position-dependent by design, never a
regression.

### YP6 — side-correct current-state attribution rendering (REMOVED by YP8)

> YP8 deleted `src/utils/Renderer.js`, the file this patch lived in; the text
> below is kept as history. The side-correct semantics survive as the
> test-only `ContentMapRenderer` (`src/tests/crdt/harness/content-map-renderer.js`),
> which the renderer-plumbing tests install.

Reason: `AttributionsRenderer` merged insertion and deletion maps before
rendering every item. After undo/redo, a deleted original format marker still
carried its historical insertion attribution even when history replay had
created no deletion attribution. The merged renderer treated that opposite-side
coverage as an anonymous deletion, so the tombstone closed the format-authorship
range opened by its live redo copy. Text and marks round-tripped; native delta
attribution did not.

Patch (`src/utils/Renderer.js`):

- The ordinary current-state projection reads `ContentMap.inserts` for live
  items and `ContentMap.deletes` for tombstones. Opposite-side history alone no
  longer makes an item attributed or visible.
- Explicit `renderedContent` projections retain the upstream merged-map path.
  Restoring content from another point in time can still use attribution from
  the item's opposite current-state side.
- `contentLength` uses deletion-side coverage for current-state tombstones, so
  range traversal and full rendering keep the same index space.

Correctness oracle: `src/tests/crdt/runs/attribution.test.ts` pins marked insert
→ undo → redo and direct format → undo → redo. Both the maintained runs and the
native `toDelta({ renderer })` projection restore the original format actor.
The attribution and range-cursor slices cover ordinary insertion/deletion,
torn delivery, custom projection, remote merge, and cursor parity.

### YP7 — `YNode#insertAtGapEnd(index, content)`: insert at the end of the gap (arch-v2 D11)

Reason: Edytor's stream boundaries (plan `docs/archive/architecture-v2/plan.md` §2.1,
rule R2) must sit after the whole gap at a split point — after every tombstone
and every format item that precedes the next live character — so that an undo
of a text delete (whose copies `redoItem` integrates between the tombstone's
current left neighbour and the tombstone) keeps the restored text in the stream
that displayed it. The public insert cannot place an item there: its walk
(`minimizeFormatChanges`) stops at the first live format item whose value
differs from the requested one, and two concurrent formatters can leave two
same-key items with different values in one gap (the F1 counterexample,
`a5-concurrent-format-min`). The engine is an owned fork (maintainer decision,
plan revision 2); YP7 is a feature of it, charged to the plan's vendor delta.

Patch (`src/ynode.js`, both hunks delimited by `// YP7 begin` / `// YP7 end`):

- `insertAtGapEndHelper(transaction, parent, index, content)` (exported):
  a renderer-free `ItemTextListPosition` walks `index` countable live units
  (splitting a live item mid-way with `getItemCleanStart`), then forwards past
  every deleted item and every `ContentFormat` item (folding live formats), and
  integrates one `Item` with `content` between the cursor's neighbours. No
  format item is inserted, so the content carries exactly the formats in
  effect there. Search markers are shifted with `updateMarkerChanges`, the
  same call `insertContent` makes. `index > length` throws
  `Exceeded content range`, like `formatText`.
- `YNode#insertAtGapEnd(index, content)`: one `transact` around the helper
  with `new ContentAny(content)` (an array of JSON values, one countable unit
  each). Throws on a detached node.
- `dts/ynode.d.ts`: the two declarations added by hand (same shapes the
  generator emits for the JSDoc). Since YP8 the generator runs clean and emits
  them from the JSDoc — nothing in `dts/` is hand-edited any more.

Nothing else changes: YP7 adds a path and touches no existing function.

Correctness oracle: `src/tests/crdt/yp7-gap-end.test.ts`.
- Semantics: the item lands after every tombstone and format item in the gap
  and before the next live content item; the clock advances by exactly one and
  no format item is added; with two live same-key format items of different
  values in the gap (built by a delete concurrent with two formatters) the
  public insert stops inside the gap while YP7 passes both, and the inserted
  unit renders with the fold's formats; mid-item split, index 0, text end, and
  the out-of-range throw; concurrent gap-end inserts converge under three
  client-id assignments.
- Byte-equality differential (the YP4 method): the test materializes the pre-P7
  engine by copying `src/` into `node_modules/.cache/edytor-p7-baseline` with
  every `// YP7 begin … // YP7 end` hunk stripped (and asserts the copy has no
  `insertAtGapEnd`), then replays 40 seeded programs × 120 operations over every
  existing public write path — `insert` with and without formats, `delete`,
  `format`, inline `Node` and JSON inserts, `UndoManager` undo/redo, remote
  `applyUpdate` between two docs, gc on and off — on both engines, and
  requires identical `encodeStateAsUpdate` bytes for both docs and an
  identical `toDelta` after EVERY operation.
- The upstream suite (`pnpm test:crdt`, `vendor-tests/yjs`) passes unchanged.

Vendor delta: +27 xloc in `src/` (census `--vendor`), plus 9 declaration lines
in `dts/`.

### YP8 — prune the fork to the surface edytor runs on (the architecture-v2 pruning step; the fork is owned)

Reason: `crdt/engine.js` hands every `bind*` a 23-symbol engine
object, so consumer bundles already tree-shake the rest — but the shipped
source, its declarations, the `edytor/crdt` namespace and the upstream suite
still carried ≈1,400 execution lines edytor never runs: concrete renderers,
snapshots, update diff/log/obfuscate helpers, delta-position mapping, id-map
algebra and content-id helpers. D1: an owned fork keeps what it uses.

Kept surface (the rule): every declaration reachable from the engine object
in `src/lib/crdt/engine.js` plus `mergeUpdates` (server coordinators compact
with it), the IdMap/ContentMap codec pair (`encodeIdMap`/`decodeIdMap`,
`writeIdMap`, `encodeContentMap`/`writeContentMap` — the inverse of the
`readIdMap`/`decodeContentMap` that read legacy `a/` attribution records) and
`createContentAttribute`. Also kept though unreachable: the duplicate-import
guard in `index.js`, `AbstractContent` (the content interface) and the XML
type-ref ids in `structs/Item.js` (wire format). Every surviving upstream
export stays exported; the renderer INTERFACE stays (`AbstractRenderer`,
`$renderer`, `useRenderer`, `toDelta({renderer})`, `RangeCursor`'s
renderer-aware reads, `renderer-helpers.js`), so YP4, YP5 and YP7 are untouched.

Deleted files: `utils/Renderer.js` (and with it YP6), `utils/Snapshot.js`,
`utils/position-helpers.js`, `utils/delta-helpers.js`, `utils/logging.js`.

Deleted declarations (with their JSDoc):

| File | Declarations |
| ---- | ------------ |
| `utils/EventHandler.js` | `removeAllEventHandlerListeners` |
| `utils/ID.js` | `writeID`, `readID` |
| `utils/RelativePosition.js` | `writeRelativePosition`, `encodeRelativePosition`, `readRelativePosition`, `decodeRelativePosition`, `compareRelativePositions` |
| `utils/StructStore.js` | `integrityCheck` |
| `utils/UndoManager.js` | `undoContentIds` |
| `utils/YEvent.js` | `getPathTo` |
| `utils/encoding.js` | `readUpdate`, `diffUpdate`, `createDocFromUpdate`, `createDocFromUpdateV2`, `cloneDoc` |
| `utils/ids.js` | `gcIdSet`, `_createInsertSliceFromStructs`, `createInsertSetFromStructStore`, `encodeIdSet`, `decodeIdSet`, `mergeIdMaps`, `createIdMapFromIdSet`, `createIdSetFromIdMap`, `diffIdMap`, `intersectMaps`, `filterIdMap`, `$idMap` |
| `utils/meta.js` | `createContentIds`, `createContentIdsFromContentMap`, `createContentIdsFromDoc`, `createContentIdsFromDocDiff`, `excludeContentIds`, `excludeContentMap`, `mergeContentMaps`, `mergeContentIds`, `createContentMapFromContentIds`, `writeContentIds`, `encodeContentIds`, `readContentIds`, `decodeContentIds`, `intersectContentMap`, `intersectContentIds`, `filterContentMap` |
| `utils/transaction-helpers.js` | `nextID`, `tryGc` |
| `utils/updates.js` | `logUpdate`, `logUpdateV2`, `encodeStateVectorFromUpdateV2`, `encodeStateVectorFromUpdate`, `createContentIdsFromUpdateV2`, `createContentIdsFromUpdate`, `createObfuscator`, `obfuscateUpdate`, `obfuscateUpdateV2`, `convertUpdateFormatV1ToV2`, `intersectUpdateWithContentIdsV2`, `intersectUpdateWithContentIds` |
| `ynode.js` | `getNodeChildren`, `$node`, `typeListInsertGenericsAfter`, `lengthExceeded`, `typeListInsertGenerics`, `typeListPushGenerics`, `typeListDelete`, `nodeMapGetSnapshot`, `nodeMapGetAllSnapshot`, `isVisible` |

Hand edits beyond deletion: `YNode#getAttrs()` loses its `snapshot`
argument; `index.js` drops the deleted names and re-exports `AbstractRenderer`
and `$renderer` from `utils/renderer-helpers.js` (they came through
`Renderer.js`); `global.d.ts` drops the `Snapshot` alias; two JSDoc types in
`utils/RelativePosition.js` point at `./renderer-helpers.js`; imports that
became unused are removed. `dts/` is regenerated
(`scripts/regen-crdt-vendor-types.sh`, which now runs tsc clean).

Measured: vendored execution lines (`node scripts/xloc.mjs
src/lib/crdt/vendor --vendor`) 7,152 → 5,761 (−1,391), 33 → 28 files;
`edytor/crdt` exports 161 → 85.

Upstream suite (`vendor-tests/yjs/`) rewritten to the kept surface: tests
whose subject is a deleted subsystem are removed (`snapshot.tests.js`, the
renderer/diff/suggestion tests of `attribution.tests.js`, the delta-position
and gc-id-set tests, obfuscate/intersect/state-vector-from-update, id-map
algebra, `$node`/`$idMap` schemas); tests of kept behaviour stay, with
test-side ports where a helper went (`testHelper.js` compares encoded delete
sets instead of snapshots and wraps `diffUpdateV2` for V1; `updates.tests.js`
ports `createContentIdsFromUpdate`/`encodeStateVectorFromUpdate` over the
kept `decodeUpdate(V2)`; relative positions resolve in memory; the IdMap
diffing tests keep their codec roundtrip). 331 → 222 tests (221 upstream
tests kept, 110 removed, 1 codec roundtrip replacing two).

Correctness oracle:
- `src/tests/crdt/yp8-surface.test.ts` pins `edytor/crdt`'s exports and
  proves closure: rolldown-bundling the engine object + the keep list keeps
  every top-level vendored declaration outside the allowlist above.
- `bench/lib/mk-baseline.sh` now materializes the PRISTINE upstream engine
  (`@y/y@14.0.0-rc.26`, installed as the `@y/protocols` peer, + YP1), and the
  baseline leg of `src/tests/crdt/hardening/search-marker-format.test.ts` (patched vs
  upstream, per-op `toDelta` + byte-identical `encodeStateAsUpdate`) and
  `bench/lib/interop.mjs` pass against it; the YP4/YP7 differentials
  (`search-marker-format`, `marker-seed`, `yp7-gap-end`) stay green.

Re-syncing with upstream: take the new upstream `src/`, apply YP1, re-apply
the YP4/YP5/YP7 hunks (diff this tree against the pinned upstream as in
"Diffing against upstream"), then run `pnpm exec vitest --config
./vitest.crdt.config.ts --run src/tests/crdt/yp8-surface.test.ts` — its
closure failure lists exactly the declarations to delete (update `KEPT` for
deliberate export changes), and regenerate `dts/`.
### YP9 — pending structs record every stacked dependency (`src/utils/encoding.js`)

Reason: `integrateStructs` walks a dependency stack; when the head waits for a
client that is already on the stack it records only the head's missing client
in the pending state vector (`missingSV`). The dependency of the struct at the
bottom of the stack is lost, so the later update that supplies it never
triggers `readUpdateV2`'s retry, and the document holds a pending update it
could integrate — forever, until some unrelated update from the recorded
client arrives. Reproduced on the unmodified `@y/y@14.0.0-rc.26` with four
updates (A1 ← B1 ← A3, A2 independent) delivered as A3, B1, A1, A2; found by
the architecture-v2 phase-2 fuzz (`src/tests/crdt/arch-v2/replica-fuzz.test.ts`, an
observer fed every update in reverse order stayed pending in 74/1,500 seeds).

Patch (all hunks marked `// YP9` or delimited by `// YP9 begin` / `// YP9 end`):
a `stackMissing` array parallel to `stack` records the client each stacked
struct waits for (pushed with the struct, popped with it); `addStackToRestSS`
first records every one of them in `missingSV` at the store's clock. Recording
more clients can only cause more retries, never a wrong integration.

Oracle: `src/tests/crdt/yp9-yp10-engine.test.ts` — the raw program in every
delivery order, the facade program the fuzz found in every order, and the
stripped tree (the YP9 hunks removed) stays pending on A3, B1, A1, A2.

### YP10 — the formatting cleanup after a remote change runs under an untracked origin (`src/utils/Transaction.js`) — REMOVED by YP19 (no cleanup)

Reason: `cleanupYTextAfterTransaction` deletes the format items a remote
change made redundant in a new transaction with the `null` origin — the
untyped-local origin every default `UndoManager` (and edytor's
`document.history`) tracks. Receiving a peer's delete over text this user had
formatted therefore pushed an invisible step onto this user's undo stack, and
the next undo reverted the cleanup instead of the user's last edit
(`docs/editor-delete-contract.md` `conc.undo.actor-local`,
`hist.capture-group`). Reproduced on the unmodified `@y/y@14.0.0-rc.26`.

Patch (hunks marked `// YP10` or delimited by `// YP10 begin` / `// YP10 end`):
the cleanup transaction's origin is a module-private
`Symbol('yjs.formatting-cleanup')`. It stays a local transaction whose update
providers broadcast like any local write (a replica's cleanup is
order-dependent, so peers must receive it to converge); no undo manager
tracks the symbol.

Oracle: `src/tests/crdt/yp9-yp10-engine.test.ts` — after a peer's replace,
partial delete or full delete over A's bold run, A's undo stack is unchanged,
one undo removes A's last edit, and the peers still converge; the stripped
tree (the YP10 hunks removed) puts the cleanup on the stack.

### YP11 — UndoManager `restoreFilter` and `onApply`: the document decides how deleted text comes back (`src/utils/UndoManager.js`, `src/index.js`) — the hooks REMOVED by YP18

Since YP18 the undo manager is edytor's own and calls these rules directly; the fork keeps only the `redoItem` export. The record below is the patch as it stood.

Reason: the engine's undo re-creates deleted content as COPIES and records no
writer for a delete. Two peers that delete the same character concurrently and
each undo therefore brought it back twice (`abbc`), and the first undo brought
it back although the other peer's delete still held it (arch-v2 contract
program `history.concurrent-double-delete`). Edytor fixes this with per-writer
text delete marks (`src/lib/crdt/text/deletes.ts`, execution ledger row
"Text double-delete undo"; since YP20 the engine's hold records, and that
module is gone); the engine needs two hooks for it, and nothing else
changes.

Patch (hunks marked `// YP11` or delimited by `// YP11 begin` / `// YP11 end`):

- `UndoManagerOptions.restoreFilter(item, stackItem) → boolean` (default
  always `true`): asked for every deleted item a popped stack item would
  re-create. A withheld item counts as a change, so the step is consumed
  instead of skipped for the next one (upstream skips a step that changes
  nothing).
- `UndoManagerOptions.onApply(transaction, stackItem)` (default no-op): called
  inside the undo/redo transaction once the stack item is applied; its writes
  are part of the same update and of the step the other stack captures.
- `index.js` exports `redoItem` (the document re-creates text through it, so
  a restoration places its copy exactly as the engine's own undo does).

The document also reads `iterateStructsByIdSet` and `getItemCleanStart`
(already exported) through the engine object. `src/utils/Transaction.js`: the
YP10 block moved above the cleanup's JSDoc so the declaration generator binds
`@param {Transaction}` again (no code change; `dts/` had been left stale).

Oracle: `src/tests/crdt/yp11-undo-hooks.test.ts` — the hook rows run on the
patched tree and on the tree with the YP11 hunks stripped (which ignores the
options: the rows discriminate); a differential replays 40 seeded programs ×
120 operations over the text write paths with undo/redo on both trees with no
options and requires byte-identical `encodeStateAsUpdate` for both peers and
an identical render after every operation. The YP4/YP7 differentials and the
upstream suite pass unchanged.

Vendor delta: +9 xloc in `src/` (census `--vendor`: 5,769 → 5,778).

### YP12 — UndoManager `withdraw`: the document keeps an item an undo would delete (`src/utils/UndoManager.js`) — REMOVED by YP18

Since YP18 the withdraw rule is a step of edytor's own undo manager. The record below is the patch as it stood.

Reason: the engine undoes an insert by deleting the inserted items, and a
deleted type deletes everything inside it. Undoing a block's creation
therefore deleted the block node with the text another writer had typed into
it, before or after the undo (arch-v2 contract `hist.undo.withdraw`,
2026-09-28: an undo removes only the undoer's own contributions). Edytor keeps
the node and writes a per-writer withdraw mark instead
(`src/lib/crdt/placement/model.ts` `withdrawOnUndo`); the document index shows
a withdrawn block while it holds another writer's content.

Patch (hunk delimited by `// YP12 begin` / `// YP12 end`, option lines marked
`// YP12`):

- `UndoManagerOptions.withdraw(item, stackItem, transaction) → boolean`
  (default never): asked for every item a popped stack item would delete,
  before `deleteFilter`. `true` keeps the item — the hook may write in its
  place, inside the transaction, and its writes are part of the step the
  other stack captures — and counts as a change, so a step whose only effect
  was kept is consumed instead of skipped for the next one (like YP11's
  withheld restore).

Oracle: `src/tests/crdt/yp12-undo-withdraw.test.ts` — the hook rows run on the
patched tree and on the tree with the YP12 hunk stripped (which ignores the
option); a differential replays 30 seeded programs × 100 map and nested-text
operations with undo/redo on both trees with no option and requires
byte-identical `encodeStateAsUpdate` for both peers after every operation.

Vendor delta: +6 xloc in `src/`.

### YP13 — paired marks: an end closes only its own start (`src/utils/marks.js`, `src/structs/Item.js`, `src/ynode.js`, `src/utils/transaction-helpers.js`, `src/utils/RangeCursor.js`, `src/utils/Doc.js`)

Reason: upstream formatting writes `{key: value}` where a range starts and
`{key: null}` (or the value it replaced) where it ends, so any end closes
whatever is open: two concurrent overlapping bolds lose bold where one's end
lands inside the other, and a concurrent insert beside a format item lands
before or after it by client id (CRDT study 2026-10, H5, Peritext §2). The
fork adds paired marks (Peritext / Loro anchor pairing), schema generation 5:

- `utils/marks.js` (new): a mark operation is a start `ContentFormat` keyed
  `\u0001` + mark, value `[v, lamport, client, clock, side]`, and an end keyed
  `\u0002` + mark, value `[client, clock, side]` naming its start. A
  position's value of a mark is the value of the open operation with the
  greatest `(lamport, client, clock)` (`MarkState`, immutable so marker
  snapshots can share it); `foldPaired` is the fold.
- `updateCurrentFormats` (both copies) folds paired items through
  `foldPaired`; `RangeCursor#_emitFormats` renders a `MarkState`'s winning
  value; `toDelta` skips paired items (edytor reads marks through
  `RangeCursor`); the formatting cleanups never delete a paired item.
- `Item#integrate`, case 1 of the conflict loop: `sortsBefore(o, this)` —
  items of one origin order left-side mark items, then content and plain
  formats, then right-side mark items, by client id within a class (plain
  items keep upstream's `o.id.client < this.id.client`).
- `Item#gc` keeps a paired mark item's content (its side orders concurrent
  inserts on every replica, collected or not).
- `ContentFormat#integrate` records a paired start's Lamport timestamp in
  `doc._markClock` (new `Doc` field); `YNode#mark(index, length, mark,
  value, startSide, endSide)` writes one operation at `_markClock + 1`;
  `YNode#insertInGap(index, content)` inserts with no format item. Every
  write in a gap takes the gap's last content item as origin and its next
  live content item as right origin, and integrates through the conflict
  loop, so a local write lands where a remote replica integrates it.

Plain formats (every upstream test) are untouched: the class of a plain
item is content's, so the comparator reduces to upstream's.

Oracle: `src/tests/crdt/arch-v2/paired-marks.test.ts` (the Peritext cases on
every swept client-id pair and delivery order; 7 of its 17 rows fail on
the tree without YP13), the upstream suite unchanged.

### YP14 — a value a concurrent write replaced keeps its subtree (`src/utils/transaction-helpers.js`, `src/structs/Item.js`, `src/utils/Doc.js`, `src/index.js`)

Reason: a map key written concurrently by two clients keeps the rightmost
value and deletes the others; deleting a node value deletes its whole
subtree. edytor's block registry is a map of nodes keyed by caller ids, so
two writers creating block `N` at once lost the losing node's text (CRDT
study 2026-10, H13, plan §2.1 "Identity"). The fork lets a document keep
such a node:

- `isKeptReplaced(item)` (new, `utils/transaction-helpers.js`, exported):
  a node value (`ContentType`, `parentSub !== null`) with a newer value to
  its right that was NOT written over it (the right one's origin is not
  this item), when the document asks (`doc.keepReplaced`, else the class
  default `Doc.keepReplaced`; both `null` upstream, so every upstream test
  runs upstream's semantics).
- `Item#delete`: such an item is marked deleted and enters the delete set
  as before, but its content's subtree is not deleted.
- `Item#integrate`: an item whose parent is such a node integrates live
  (upstream deletes an item under a deleted parent), so a write that
  reaches a replica after the race, or a reload that integrates the node
  before its children, keeps the subtree on every replica.
- `tryGcDeleteSet`: such an item is never collected.
- `Doc#keepReplaced` (instance, default `null`) and `static
  Doc.keepReplaced` (default `null`): edytor sets the instance field of each
  of its documents to its registry predicate before the document integrates
  anything (`keepingReplaced` in `crdt/incarnations.ts`: a facade's
  `create`, `createDoc`/`newDoc`, the scratch documents of admission, seeds,
  migration and prefetch); the static stays `null`, so another document of
  the engine keeps upstream's semantics.

A value written over a known one (a sequential overwrite) and a removed
key (`deleteAttr`) delete their subtree as before. `YNode#applyDelta`
still writes nothing to a deleted node, so the kept node's own attrs are
frozen; its children (a text, a list, a map) are ordinary live types.

Oracle: `src/tests/crdt/placement/same-id-concurrent.test.ts` (the losing text shows
on every replica and after a reload; two fuzzes), the upstream suite
unchanged.

### YP15 — no lib0 `logging` nor `environment` in the engine, no development freeze (`src/utils/UndoManager.js`, `src/ynode.js`, `src/utils/Transaction.js`, `src/structs/Item.js`)

Reason: the engine's three messages printed through `lib0/logging` and its
development check read `lib0/environment` (`getVariable('node_env')`),
which brought both modules (their colour, parameter and storage readers)
into every app that ships edytor, for three lines of output and one
boolean, and that boolean's freeze cannot hold edytor's values.

Patch (lines marked `// YP15`): the "Not same Y.Doc" and "Invalid access"
warnings are `console.warn`, the client-id change notice `console.log`
(unstyled). `ContentAny` no longer deep-freezes its values in development
mode (`isDevMode`, the `node_env` variable, and the `lib0/object` import
go): edytor stores `Uint8Array` records (text delete marks, restorations)
there, and `Object.freeze` refuses a typed array with elements, so a
development process (`NODE_ENV=development`) threw on the first text
delete.

Oracle: the upstream suite unchanged; `pnpm test:crdt` (with the freeze
on, every text delete in the unit lane throws `Cannot freeze array buffer
views with elements`).

### YP16 — no delta layer: the writes call the cursor helpers, the reads walk the items (`src/ynode.js`, `src/utils/*`, `src/index.js`)

Reason: every app shipped lib0's `delta` (28 KB minified) and `schema`
(5.4 KB, with `logging` → `dom`) because every engine write went through
`applyDelta(delta.create()…)`, and the `$type` schema tags were set at load.
Edytor never read a delta at run time (one migration read of `node.delta`,
now an item walk). The engine built alone went from 130.9 KB min / 39.2 KB
gzip to 77.2 / 23.6; an app bundle (`scripts/bundle-size.mjs`) from 749.7 to
695.9 KB min (minimal) and from 959.6 to 905.8 (every plugin). Vendored execution lines (`node scripts/xloc.mjs
src/lib/crdt/vendor --vendor`) 5,969 → 5,029, 29 → 27 files. Approved
removal of public raw-engine API (`edytor/crdt`), listed in the site's
migration page.

Patch (the new code is delimited by `// YP16 begin` / `// YP16 end` in
`ynode.js`):

- `YNode#insert`/`delete`/`format`/`setAttr`/`deleteAttr`/`clearAttrs` call
  the helpers `applyDelta` called (`insertContent`, `insertContentHelper`,
  `deleteText`, `ItemTextListPosition#formatText`, `nodeMapSet`,
  `nodeMapDelete`) with the op sequence the builder produced for them: a
  positioning retain (`cursorAt`, which carries YP4's marker seed and the
  plant after the retain), the op, the final plant; an empty insert, a
  `length <= 0` delete or format, and a format with no key are no-ops, as
  the empty deltas were; a deleted node takes no write. Formats are resolved
  the way the builder resolved them (an insert's `null`/`undefined` values
  dropped, `{}` → none; a format's `null` values kept as removals).
- A detached node keeps `_prelim = { runs, attrs }`: the content runs in the
  normal form the pre-integration delta had (adjacent runs of one kind and
  equal formats merged, deletes and formats applied to them) and the attrs in
  first-write order (`null` for a removal, the slot kept), replayed at
  `_integrate` with one cursor, then the attrs — the order `applyDelta`
  applied the composed delta in. A write past a detached node's content
  throws at the write (the composed delta threw when the node integrated).
- Reads: `toArray` (and `toJSON`, `toString`, `map`, `forEach`), `clone`
  and the equality trait read the content as runs (`readRuns`: live items,
  formats folded, a paired mark's winning value under its mark name), not
  through `toDelta`.
- Removed: `toDelta`, `toDeltaDeep`, `applyDelta`, the maintained `delta`
  cache (`_delta`, `clearCache`), `change`, `$delta`, `static from`, the
  `'delta'` event and its upkeep in `cleanupTransactions`, `YEvent#delta`/
  `deltaDeep`/`getDelta`, inserting a delta as content (`YNode.from` in
  `insertContentHelper`), the renderer (`useRenderer`, `_renderer`,
  `AbstractRenderer`, `$renderer`, `utils/renderer-helpers.js`, the renderer
  branches of the cursor, `deleteText`, `RangeCursor` and the relative
  positions — `liveLength` in `transaction-helpers.js` is the one length),
  `createAttributionFromAttributionItems`, the schemas (`$doc` → `isDoc`, a
  prototype tag; `$nodeAny`, `$idSet`, `$idMapAny`, `utils/meta.js` with
  `$contentIds`/`$contentMap` and the content-map codec), the IdMap family of
  `utils/ids.js` (`IdMap`, `AttrRange(s)`, `ContentAttribute`, the codec;
  `lib0/hash/rabin` goes with it), the `ContentMap` typedef,
  `iterateStructsByIdSetWithoutSplits`/`iterateStructsWithoutSplits`, and
  `lib0/logging` (`console.warn`). `RangeCursor` pieces keep their shape
  (`deleted: false`, `attrs: null`). `intersectSets` stays exported.
- `edytor/crdt` exports 89 → 66 names; the engine object loses
  `createIdMap`, `insertIntoIdMap`, `createContentMap`, `decodeContentMap`
  (their only caller, `attribution.legacy()`, is removed) and
  `mergeUpdatesV2` (no caller).

Test side: `src/tests/crdt/harness/delta.js` is the engine's `toDelta`,
`applyDelta`, `YEvent#getDelta`/`delta`/`deltaDeep` and `YNode.from` as they
stood before YP16, renderer-free, over the engine's internal helpers (it
dispatches to a baseline engine's own methods); the vendored upstream suite,
the YP4/YP5/YP7/YP11 differentials, `bench/lib/interop.mjs` and
`bench/lib/engine-micro.mjs` read and write deltas through it. Removed with
their subject: `IdMap.tests.js`, `schema.tests.js`, the RDT/cache tests of
`attribution.tests.js` (`bind`, the `'delta'` channel, the cache and its
fingerprint memos), the renderer rows of `range-cursor`,
`search-marker-anchors` and `stream-boundary-races`, and the `Node.delta`
pins of `runs/delta-contract`.

Oracle: `src/tests/crdt/yp16-writes.test.ts` — 40 seeded programs × 120
operations over every public write (text and array inserts with formats,
deletes, formats with `null`/`{}` updates, attrs, `clearAttrs`,
`push`/`unshift`, writes to detached nodes nested two deep, undo/redo,
writes to a deleted node), gc on and off, byte-identical
`encodeStateAsUpdate` and equal deep content after EVERY operation against
(1) the pristine upstream engine (local writes; the fork's search markers
off, see below) and (2) the fork as it stood before YP16 (`git archive`,
every operation, remote exchange included). Two pre-existing differences
from upstream, unchanged by YP16 and pinned by (2): remote integration, and
the YP4 seeded cursor, which in one seed (an array insert with formats at a
seeded position) places an item differently from upstream's walk (equal
content, different bytes).

### YP17 — one update encoding: upstream's v2, under the unsuffixed names (`src/utils/UpdateEncoder.js`, `src/utils/UpdateDecoder.js`, `src/utils/encoding.js`, `src/utils/updates.js`, `src/utils/Transaction.js`, `src/utils/ids.js`, `src/utils/Doc.js`, `src/index.js`, `global.d.ts`)

Reason: the fork carried two update encodings (v1 and the columnar v2) and
every producer and consumer chose one: the wire sent a SyncStep2 in v2 and
converted it to v1 on receipt, updates in v1, the room and the browser
store kept v1 update rows beside v2 snapshots, tagged by a storage format
in their generation record. The engine already kept its pending structs
and deletes in v2. One encoding is v2: smaller for any state (2,000
blocks: 720,855 → 544,410 bytes, gzip 150,174 → 75,475) and for structural
edits (an Enter 472 → 388), equal for a keystroke (133 / 134). Edytor's
schema generation 6 is the cutover; nothing converts the other encoding.

Patch:

- `UpdateEncoderV1`/`UpdateDecoderV1` and `IdSetEncoderV1`/`IdSetDecoderV1`
  are removed; the v2 classes are renamed `UpdateEncoder`, `UpdateDecoder`,
  `IdSetEncoder`, `IdSetDecoder` (the `…V1 | …V2` JSDoc unions with them).
- `applyUpdate`, `readUpdate`, `encodeStateAsUpdate`, `mergeUpdates`,
  `diffUpdate` and `decodeUpdate` are the v2 functions (`applyUpdateV2`,
  `readUpdateV2`, `encodeStateAsUpdateV2`, `mergeUpdatesV2`, `diffUpdateV2`,
  `decodeUpdateV2` renamed, their encoder/decoder parameters removed);
  `convertUpdateFormat`/`convertUpdateFormatV2ToV1` and the leftover
  obfuscator typedef are removed. `readUpdate` is not exported.
- `encodeStateVector`/`decodeStateVector` write and read the state vector
  with a plain lib0 encoder (byte-identical: a state vector only ever used
  the rest encoder); `readStateVector`, `writeStateVector`,
  `writeDocumentStateVector` and `encodeStateVectorV2` are folded into them.
- The `update` event carries the update in the one encoding; the `updateV2`
  event is removed.
- `edytor/crdt` exports `UpdateEncoder`, `UpdateDecoder` and `diffUpdate`
  in place of the V1/V2 pairs (see `src/tests/crdt/yp8-surface.test.ts`).

Interop: an upstream engine read the fork's bytes with its `…V2`
functions until YP24 (a string table per update) made the encoding the
fork's own; the baseline legs of `search-marker-format.test.ts` and
`yp16-writes.test.ts` now compare the stores each engine reads back from
its own encoding. Vendored execution lines 5,123 →
4,872. Test side: `compatibility.tests.js` (v1 documents of Yjs 13) is
removed; the upstream suite's helpers run every program in the one
encoding (`testHelper.js`, `updates.tests.js`).

### YP18 — no undo manager: the history is edytor's (`src/utils/UndoManager.js` → `src/utils/redo.js`, `src/index.js`, `global.d.ts`)

Reason: two mechanisms layered one undo. The engine's `UndoManager` kept the
stacks, the capture window, the scope and tracked origins, and replayed a
step; edytor's history (`src/lib/crdt/doc/history.ts`) drove it through the
YP11/YP12 hooks and managed its stacks from outside (the step limit and the
release of what a dropped step kept, the purge horizon, the shared own-text
ids, the room's restore and validation histories). Now edytor's
`UndoManager` is the one owner: it captures and replays over the engine's
struct primitives, and the fork keeps only those.

Patch:

- `utils/UndoManager.js` is removed except `redoItem` and `keepItem`, now in
  `utils/redo.js`. `redoItem(transaction, item, redoitems, itemsToDelete,
  deletedByHistory?)` takes a predicate (whether a step of the history
  deletes an id) in place of `ignoreRemoteAttributeChanges` and the undo
  manager. Gone: `UndoManager`, `StackItem`, `popStackItem`, the stack
  events, `deleteFilter`, `captureTransaction` defaults, `addToScope`,
  `ignoreRemoteAttributeChanges`, the YP11/YP12 hooks.
- `index.js` exports `keepItem` and `followRedone` (edytor's history keeps
  deleted items and follows a local copy's chain) and uses `globalThis` for
  its duplicate-import guard (Baseline 2024).
- `global.d.ts` loses `UndoManager` and `StackItem`.

Vendored execution lines 4,872 → 4,630; an app bundle 546.4 → 545.0 KB min
(minimal), 745.4 → 744.0 (every plugin): edytor's manager is 4.3 KB where
the engine's (without `redoItem`) and the hooks' driver were 5.6.

Test side: the tests keep no undo manager of their own. Every undo a test
runs is edytor's (`createUndoManager`, `document.history`, or over a raw
document `src/tests/crdt/harness/history.ts`: the same class with the same
rules, `historyRules`, its scope narrowed to the probed nodes). Removed with
their subject: `yp11-undo-hooks.test.ts`, `yp12-undo-withdraw.test.ts` (the
hooks' rows; the rules are the facade history's `hist.undo.*` rows), the
upstream rows on `ignoreRemoteAttributeChanges`, and later (the review of
PR #29) the test copy of the engine's `UndoManager` as it stood before YP18
(`harness/undo.js`, 528 lines), upstream's `undo-redo.tests.js` (20 rows of
that class) and its `testSubdocsUndo`; the undo/redo steps of the YP16
writes differential (an engine write path no more).

### YP19 — the engine ships what edytor calls: no plain formats, no observers, no subdocuments, no relative-position objects (`src/ynode.js`, `src/structs/Item.js`, `src/utils/Doc.js`, `src/utils/Transaction.js`, `src/utils/transaction-helpers.js`, `src/utils/encoding.js`, `src/utils/ids.js`, `src/utils/StructStore.js`, `src/utils/positions.js` (new), `src/index.js`, `global.d.ts`)

Reason: YP8 pruned the declarations nothing reaches, but a class ships
every method, and the reachable functions still carried paths edytor never
takes. Two ways of doing one thing each: plain format items beside the
paired marks (YP13), type observers and deep events beside the document's
transaction events, `RelativePosition`/`AbsolutePosition` objects and their
JSON form beside edytor's anchors (an item id and a side), a subdocument
lifecycle and load/sync promises beside edytor's document readiness. The
fork keeps one of each. An app bundle: 488.1 → 471.8 KB min (minimal),
703.3 → 687.0 (every plugin); the engine's share 60.7 → 45.2 KB.

Patch:

- **Formats.** The only format items are paired marks (`mark`). Gone: the
  plain-format writes (`YNode#format`, `insert`'s format argument,
  `ItemTextListPosition#formatText`, `insertFormats`,
  `insertNegatedFormats`, `minimizeFormatChanges`, `updateMarkerFormats`,
  `insertContent`/`insertContentHelper`, `equalFormats`), the formatting
  cleanups (`cleanupYTextFormatting`, `cleanupYTextAfterTransaction`,
  `cleanupFormattingGap`, `cleanupContextlessFormattingGap`,
  `Doc#cleanupFormatting`, `Transaction#_needFormattingCleanup`,
  `YNode#_hasFormatting`) and with them YP10. A plain format item a peer
  writes integrates and is inert: no cursor folds it
  (`updateCurrentFormats` folds paired marks only), no read shows it.
- **One sequence write.** `YNode#insert(index, content)` places as
  `insertInGap` does (YP13); the positioning step of a delete is
  `ItemTextListPosition#advance` (walk `length` live units, past the deleted
  items around them). Without marks in the gap both place exactly where the
  old formatted walk did: the YP16 differential (local programs, search
  markers on and off) stays byte-identical to upstream and to the fork
  before YP16.
- **No observers.** `observe`/`observeDeep`/`unobserve*`, `YEvent`,
  `EventHandler.js`, `callTypeObservers`, `_callObserver`,
  `Transaction#changedParentTypes`, the `beforeObserverCalls` and
  `afterTransactionCleanup` events are gone. A commit emits `commit`
  (new), then `afterTransaction`, each listener run even if another throws;
  a remote transaction still clears the search markers of the types it
  changed. edytor's index folds on `commit` when the registry or a node under
  it changed (`changedUnder` in `crdt/structs.ts`, what the deep observer of
  the registry heard); the history captures a transaction by the same test
  over its scope.
- **No subdocuments, no load state.** `ContentDoc`, `createContentDocFromDoc`,
  `Doc#load`/`getSubdocs`/`getSubdocGuids`/`toJSON`, `guid`,
  `collectionid`, `meta`, `autoLoad`, `shouldLoad`, `isLoaded`,
  `isSynced`, `whenLoaded`, `whenSynced`, the `load`/`sync`/`subdocs`
  events, `Transaction#subdocs*`, `beforeState`/`afterState`, `meta`,
  `cleanUps`; `Doc` takes `{ gc, gcFilter }`.
- **Contents.** `ContentJSON`, `ContentEmbed` and `ContentDoc` are gone;
  their refs (2, 5, 9) are refused on decode like GC (0) and Skip (10), so an
  update holding one is malformed.
- **Positions.** `utils/RelativePosition.js` is replaced by
  `utils/positions.js`: `idAtIndex(node, index, assoc)` (the unit a position
  binds, `null` at an end) and `indexOfId(doc, id, assoc)` (`{ type, index }`
  or `null`), the marker-assisted walks unchanged, no redone-chain option.
- **Node.** `YNode` is no `ObservableV2` (nothing listened to a node's
  `destroy`); gone: `parent`, `clone`, `clearAttrs`, `hasAttr`, `getAttrs`,
  `push`, `unshift`, `get`, `slice`, `toArray`, `toJSON`, `toString`, `map`,
  `forEach`, `attrValues`, `attrEntries`, `attrSize`, the equality trait,
  `typeListGet`/`typeListSlice`, `nodeMapGet(All)`/`nodeMapHas`,
  `createMapIterator`, the premature-access warning. `attrKeys` is a
  generator. A detached node's pending content is plain runs (no formats).
- **Ids, store.** `IdSet#forEach`/`covers`/`coveredLength`/`slice`, the
  equality trait, `MaybeIdRange`, `equalIdSets`, `StructStore#get`/
  `getIndex`.
- `readUpdate` runs through `transact(doc, …, origin, false)` (a top-level
  apply is non-local from `beforeTransaction` on; a nested one is forced
  non-local, as before).

Test side: `src/tests/crdt/harness/node-reads.js` installs the renderings and
conveniences the tests read state through (`toJSON`, `toString`, `toArray`,
`get`, `slice`, `getAttrs`, `hasAttr`, the attr iterators, `map`,
`forEach`, `push`, `unshift`, `clone`, `clearAttrs`, `parent`) on the node's
prototype, from `src/tests/setup/engine-reads.ts` in every vitest lane (and
on a stripped copy's node where a differential loads one). The harness's
`applyDelta` writes a formatted op as paired mark operations (an insert takes
exactly its formats, a retain sets the keys it names); the raw adapter marks
with `mark`; the harness's pre-YP18 `UndoManager` derived
`changedParentTypes` from `changed` (the copy is gone, YP18's test side). Removed with their subject: the
upstream tests of observers and events, subdocuments, relative positions,
plain formatting and its cleanup (`y-text`, `y-map`, `y-array`, `doc`,
`delta`, `undo-redo`, `attribution`, `IdSet`, `y-xml`;
`relativePositions.tests.js` whole), `src/tests/crdt/runs/delta-contract.test.ts`
(the deep observer as the index's payload), the YP10 discriminating row, the
`yp16-writes` exchange runs (the removed cleanup split the items a remote
delete set reached) and the `seed-86` crash artifact (its crash site was the
cleanup's delete-set walk). Ported: `v14-smoke` (marks, the `commit` event,
`idAtIndex`/`indexOfId`), the YP7 rows (gaps built with marks), the marker
probes (planting through `findMarker`), `testStructReferences`,
`testKeyEncoding`. Upstream suite: 197 → 126 tests.

### YP20 — hold records: an attributed, reversible delete (`src/structs/Item.js`, `src/structs/AbstractStruct.js`, `src/ynode.js`, `src/utils/encoding.js`, `src/utils/ids.js`, `src/utils/StructStore.js`, `src/utils/Transaction.js`, `src/utils/transaction-helpers.js`, `src/utils/redo.js`)

Reason: the engine's delete is anonymous (a delete set names ids, not who
deleted them) and irreversible (a deleted item is deleted forever; an undo
re-creates COPIES). Edytor's product rules need a per-writer, reversible
text delete — a character two writers deleted shows again only once both
undid, an undo restores the same text in the same order, text another
author added is kept — so edytor carried a layer over the engine
(`crdt/text/deletes.ts`, `crdt/text/delete-index.ts`, 10.3 KB minified in
every app): per-writer delete marks, restoration records, copy lineage
(root, member, leaf), pending restorations, a hold rule for a peer's
concurrent restoration, a leftmost-wins dedup of concurrent copies, a
`gcFilter` keeping every deleted copy's content on every replica (the room
too), and follow-up transactions after remote changes. The fork now has the
delete, and the layer is gone. Design: `docs/archive/engine-delete/design.md`.
Edytor's schema generation 7 is the cutover (no conversion).

Patch (new code delimited by `// YP20 begin` / `// YP20 end`, edits marked `// YP20`):

- **`ContentHold`** (`Item.js`, content ref 11, `readContentHold` in
  `ynode.js`'s `contentRefs`): one unit per held id range
  (`client, clock, len`, written as a left id and a length); `copy`,
  `splice`, `mergeWith` (consecutive records of one writer merge, as a
  typed run does), `write`. Integrating it holds what it names; deleting it
  (an ordinary delete of the record item) releases. Records are immutable:
  the state that decides visibility is the items, the delete set, the
  records and the deleted records, so replicas converge in any order.
- **`Item`**: `holds` (local, never encoded: how many live records name
  the item), `removed` (bit 3, the delete set's fact; `AbstractStruct`
  answers `deleted` for a GC struct or a Skip), and `deleted` = `removed ||
  holds > 0`, so every reader of visibility (cursors, positions, the range
  cursor, lengths, edytor's index) sees a held item as deleted. The paths
  that mean the engine's delete read `removed`: `Item#delete`'s guard (a
  held item is removed too, and logs a give-back: the delete set counts it
  hidden again), `Item#gc`, `Item#split` (the right part copies `holds`),
  `Item#mergeWith` (equal `removed` and `holds`), `Item#integrate`'s
  deleted-parent rule (a held atom's attrs integrate), `ContentType#delete`
  (a held child goes with its node), `createDeleteSetFromStructStore`,
  `readAndApplyDeleteSet`, `tryGcDeleteSet`, `redoItem`'s parent rule.
- **Holding** (`holdRange`): the items present take the hold now, split at
  the range's edges; a range this replica lacks (past its clock, or a Skip)
  waits in `store.pendingHolds` (`client → [clock, len, delta, …]`), applied
  by `readUpdate` once an update of that client integrated
  (`applyPendingHolds`): a record never waits for its items, so a delete of
  text a room lost is stored and acknowledged at once. A GC struct takes
  nothing. An item that starts or stops being held (and is not removed)
  moves its parent's length, drops its search markers, joins
  `transaction.changed` and is logged in `transaction.holds` (since YP33:
  `transaction.log`, kind 1)
  (`client, clock, ±len`, in order: the index's edits).
- **`YNode#delete(index, length, into, fresh)`**: with `into` (the records
  list) the live units are held by one record appended there instead of
  removed, except those `fresh` names (the open undo step's inserts:
  removed, so that step's undo changes nothing); the search markers move as
  for a delete. **`YNode#hold(ids)`**: append a record holding `ids`.

Plain deletes (every upstream test) are untouched: with no record, `holds`
is 0 everywhere and every changed path reduces to upstream's.

Edytor side: a text delete passes the records list (`crdt/text/model.ts`
`deleteRange`); the history's undo deletes the undoer's record, a redo
copies the record (never the text), an undo of typing holds the typed text,
a dropped step removes what this writer's records of it hold
(`hist.delete-marks.release`); the purge removes what a record older than
the horizon holds; the index folds `transaction.holds` (since YP33, the one
`transaction.log`). Removed:
`bindCrdt(Y).doc.keepCopies`, `PurgeReport.records`, the restoration
records root, the engine object's `ContentAny`.

Measured: vendored execution lines 3,392 → 3,548 (+156); edytor's
`text/deletes.ts` + `text/delete-index.ts` (699) removed. App bundle
(`scripts/bundle-size.mjs`): minimal 423.8 → 417.0 KB own (470.6 → 463.7
total, 162.0 → 159.4 KB gzip), every plugin 653.2 → 646.4 (701.8 → 695.0),
`edytor/export` unchanged. `bench:crdt` (one machine, two runs each): a
keystroke, a load and an encode unchanged within noise, a backspace
(`scale`) 0.15 → 0.08 ms at 1k blocks, an undo (`history5000`) 0.72 →
0.42 ms. A room's state after 1,100 text deletes in separate steps over
200 blocks: 94,584 → 88,431 bytes (83,826 once the writer's history
releases them).

Oracle: `src/tests/crdt/yp20-holds.test.ts` (a hold and its release show the
same item; two writers in both orders; overlapping records; a peer's insert
inside a held run; a record whose items arrive later; merged, diffed and
reloaded updates; collection; `fresh`; three seeded differentials of held
deletes, releases and inserts with search markers on and off, byte-identical
after every step), the edytor rows `arch-v2/text-delete-marks.test.ts`,
`delete-records-fold.test.ts`, `history-limit.test.ts` and the native
contract programs (all 12 hold, `split.range-one-undo` included), the random
corpus (every adapter), the upstream suite unchanged (`encoding.tests.js`
pins ref 11).

### YP21 — claim items sort after content and are never collected (`src/utils/marks.js`, `src/structs/Item.js`)

Reason: a merge is a claim, "the display of this block continues with that
block's". Edytor stored it in a `claims` list on the holder's node, so the
claim had no place in the holder's text: a split its writer did not see could
not tell which piece keeps it, and edytor carried a layer that anchored each
claim to the end of its holder's stream as its writer saw it and moved it to
the piece that ends that region after every fold (`crdt/text/index/anchored.ts`
and the claim anchoring in `text/model.ts`, 2.4 KB minified, plus a `claims`
node per block, 13 B stored). A claim is now one countable unit `{ m }` in the
holder's backing text, at the end of the gap at the end of its stream (YP7's
`insertAtGapEnd`), and YATA decides which piece of a concurrent split holds it.
For that to give the serial outcome the engine only needs one sort rule:

- `markClass` (YP13's integration class) answers `3` for a claim item: a
  sequence item (`parentSub === null`) whose content's first value is an
  object with a string `m`. Among the items of one origin, left-side mark
  items, then content (boundaries included), then right-side mark items, then
  claim items. So a boundary a concurrent split writes at the claim's origin
  goes before it (the claim follows the split's last piece), and so does text
  a concurrent writer types there (it stays in the holder, before the claimed
  text); a writer who saw the claim writes before it anyway (its insert's
  right origin is the claim).
- `Item#gc` keeps the content of every item whose class is not `1` (paired
  mark items, YP13, and claim items): the class orders concurrent inserts on
  every replica, collected or not. The check was YP13's paired-mark test; it
  is now `markClass(this) === 1`, the same answer for every format item.
  (YP29: a collected mark or claim keeps only its class.)

Plain items (every upstream test) are untouched: a sequence of strings,
nodes or JSON values without an `m` key, and every map value, read class `1`.

Edytor side: schema generation 8 (no conversion). A merge writes the claim
item (`claimInto`; a streamless block gets its own text first); a block's
claims are its implicit ones (`id.same.concurrent`), then the claim items of
its stream, which the index's rows track as they track boundaries (a claim
item is a row bound that never delimits, so no read shows it); a split writes
the claims that follow its point again at the end of the new block's stream
and deletes their items. Removed: the `claims` node, `MergeClaim.a`/`r`,
`Claim.seqIndex`/`holder`, `TextBlockRec.claimsNode`/`listClaims`,
`readClaims`, the index's anchored part.

Oracle: `src/tests/crdt/text/merge-claim-anchor.test.ts` (48 client-id pairs,
both delivery orders, duplicate delivery, a reload: the serial outcomes),
`src/tests/crdt/yp21-claims.test.ts` (the sort rule against content,
boundaries and marks on every pair of client ids, collection), the index
self-checks (each record's claims equal a fresh scan's), the random corpus,
the upstream suite unchanged.

### YP22 — move records: an attributed, reversible, order-independent move (`src/structs/Item.js`, `src/ynode.js`, `src/utils/marks.js`, `src/utils/Doc.js` (`_clock`), `src/utils/Transaction.js`, `src/utils/StructStore.js`, `src/utils/encoding.js`, `src/index.js`, `global.d.ts`)

Reason: the engine has no move. Edytor placed each block by a map of
placement candidates (`at`: `{p: parent, r: rank}` under an ever-growing
per-writer key) and ordered an array's items by a rank attr per item
(`~id#`, `~id>`), so it carried a dense-key codec (`placement/rank.ts`,
2.7 KB), source ranks, a candidate argmax with a runner-up fallback, a
global cycle pass, and ranks that grew with every insert at one spot (39
characters after 300 Enters) and a 37.7 B `at` node per block. The fork now
has the move, built like YP20's hold record (Kleppmann's list move: a
position is a YATA item, an element its original item), and the layer is
gone. Design: `docs/archive/engine-move/design.md`. Edytor's schema
generation 9 is the cutover (no conversion).

Patch (new code delimited by `// YP22 begin` / `// YP22 end`, edits marked `// YP22`):

- **`ContentMove`** (`Item.js`, content ref 12, `readContentMove` in
  `ynode.js`'s `contentRefs`): one countable unit at its destination
  holding a Lamport `priority`, a `side` (`0` after, `1` before), the
  ordered id ranges (`client, clock, len`) of the units it moves and, for
  the sort of two records at one origin, the chain it stands at (`at`: the
  ids of the units from the root sequence down to the unit it stands at,
  outermost first — for a block, the home slots of its ancestors, then its
  own; `null`: the first unit it names alone) and its `part` there (0–7,
  the writer's order among the records standing at one unit); `copy` keeps
  them all (a redo copies the record, never the units); its one unit's
  value (`getContent`) is the record itself; `write` puts
  priority, whether a chain follows, part and side in one varint
  (`priority · 32 + 16 · anchored + part · 2 + side`), then the chain (its
  length, then its ids), then the ranges as a hold record's (one writer,
  `writeIds`, and one reader, `readIds`, for both). `Item#delete` hands
  the deleted item to its content's `delete`, so a record drops itself
  from its units' movers without keeping its item.
  A record never moves a record (such ids are skipped). Records are
  immutable and deleted at most once: the state that decides a unit's place
  is the items, the records and the deleted records, so replicas converge
  in any order — no cleanup message, no replay (what sank upstream's
  `ContentMove`, PR #357).
- **`Item`**: `movers` (local, never encoded: the live records naming the
  item, kept strongest first by `(priority, client, clock)`), `mover` (the
  first of them), `deleted` =
  `removed || holds > 0 || movers !== null` (hidden at home), `gone` =
  `removed || holds > 0` (shown nowhere: a delete or a hold beats a move,
  Collabs' and Liveblocks' rule, not Loro's resurrection). `Item#delete`
  of a moved item logs it (`tr.moves`) and moves no length; `Item#split`
  copies `movers`; `Item#mergeWith` requires both unmoved; `Item#gc` keeps
  a record's content (its class orders concurrent inserts, as YP21's).
- **Moving** (YP20's walk: `holdRange`/`holdIds`/`holdItem` take the record,
  `null` for a hold): the items a record names take
  it when it integrates, split at the range's edges. A record waits for
  its units and its chain as an item waits for its origin (`getMissing` in
  `encoding.js`: a named id past a client's clock, or one a Skip stands
  for, is the missing dependency — a skip counts in the clock but holds no
  item to sort by), so they are present whenever its place is decided and
  whenever another record at its origin is sorted against it
  (`sourceOrder`), in one update or in many; `applyPending` applies YP20's
  pending holds only. A
  unit that starts or stops being moved (and is not gone) moves
  its home sequence's length and drops its search markers; one whose mover
  changed is logged in `transaction.moves` (since YP33: `transaction.log`,
  kind 2; `client, clock, len`, in
  order), and its home and its new mover's sequences are marked changed.
- **`doc._clock`** (was YP13's `_markClock`): the greatest Lamport
  timestamp of a mark or a move this document integrated; a local mark or
  move takes `_clock + 1`, so a move made after seeing another wins over it
  (Yjs ids are not Lamport timestamps). A move record raises `_clock` only
  when it comes from a peer (`!transaction.local`): a writer's own records
  keep one priority until it sees a peer's, so its gestures — one plan or
  several between syncs — win or lose together against a concurrent peer's
  (between two records of one writer at one priority the later clock wins),
  and two peers splitting one list at once keep each block where one of them
  put it, never half of a head's items with each.
- **`YNode#move(index, ids, side, part, at)`**: one record at live index
  `index` (in the gap there, `insertInGapHelper`).
- **Sort classes** (`marks.js` `markClass`, `sortsBefore`): among the items
  of one origin, a move record sorts after every slot (class `4 + side`:
  a split's pieces first, then the after-records, then the before-records
  — the order every serial run of the gestures gives, DR-crdt-6); two
  records of one class sort by the chains they stand at (`sourceOrder`),
  level by level from the root: two units of one sequence by
  `sequenceOrder` (the walk from each item leftward until one
  meets the other, the distance between them; one item: by clock), a unit
  before the units inside its block (the shorter chain first); chains that
  meet in no sequence (or reach a unit a GC struct replaced) order nothing,
  and the part, then the stronger record decide — so two peers that outdent
  or lift blocks out of one list, or of nested lists, into one gap at once
  keep the list's order there whatever their client ids (CW-01). The
  record names everything its sort reads, so the order needs no document
  hook (the prototype's `_unitOrder` read the chains from the sequences at
  integration time, and a replica that took a record before an ancestor's
  slot, inside one update, compared it by client id); and among block slots (`{ b }` units)
  the split key first (`s`: the id of the boundary item of the split that
  made the block; two such slots sort by their boundaries' order in the
  text, `sequenceOrder`, and before a slot no split made, so two peers'
  splits of one block, with the lines a paste adds at its split, read in
  the text's order whatever each typed meanwhile, `order.split.text`), then
  the origin writer's own slots first (`extendsRun`): the lines one writer
  types after its own line stay together around a peer's line inserted
  there (`order.insert.run`). The two rules read a unit one way (`unitAt`:
  an id's item and clock, `null` for a GC struct) and order two units one
  way (`unitOrder`: by clock in one item, else `sequenceOrder`). Each is a
  total order per origin
  that every replica computes alike — `sourceOrder` because a record
  integrates only once its units and its chain have (above), and a unit's
  place in its sequence never changes.

Plain items (every upstream test) are untouched: with no record, `movers`
is `null` everywhere, `extendsRun` is false for every array or text item,
and every changed path reduces to upstream's.

Edytor side: each data owner keeps one order sequence, its node's list
part (`placement/slots.ts`): a block's children are home slots `{ b }`
there (the root's in the registry root's list part), an array's items slots
`{ p, i }`, and a move one record naming the moved units in order. The
index reads the sequences, keeps an in-memory order key per child
(`placement/keys.ts`), re-places only the blocks whose slot, record or
mover changed (`transaction.moves`, the slots and records a fold touched)
and resolves a cycle locally: a block's candidate places are its live
records, strongest first, then its home slot, and the block whose move is
the oldest edge of a cycle is back where it stood (its next record, else
home; the root's tail only when every place closes a cycle,
`placement/resolve.ts`); writers name each record's chain (the home slots
above the unit it stands at) and anchor and carry where the index shows a
block; the purge drops the old records no block shows at and the slots of
removed blocks.
Removed: `placement/rank.ts`, `placement/source.ts`, the `at` nodes, the
candidate argmax and runner-up, the global resolution pass, the ranks of
data arrays.

Measured: see `docs/archive/engine-move/design.md` ("Prototype: measured").

Oracle: `src/tests/crdt/yp22-moves.test.ts` (two writers move one unit, in
both orders; a group move overlapping a single move; undo, redo and a
fallback; a record whose units arrive later; merged, diffed and reloaded
updates; the sort classes; three seeded differentials with search markers
on and off, byte-identical after every step; three replicas syncing in
random orders), the placement rows (MV01–MV10, the order sweeps,
`display-cycle`, `reachability`, `same-id-concurrent`), the index
self-checks (each placement's parent and each parent's order equal the
rebuild from the sequences), the random corpus (every adapter), the
upstream suite unchanged (`encoding.tests.js` pins ref 12).

### YP23 — an update's block set is trimmed to every known range (`src/utils/BlockSet.js`)

Reason: before an update integrates, `readUpdate` removes from its block set
what the store already has (`BlockSet.exclude`: the state below the client's
clock, minus the store's skips). Upstream read a client's first and last
struct once, before the loop over the known ranges; trimming the first range
splits a struct in place (`findIndexCleanStart`), so for the next range the
bounds were stale and the range was skipped. A struct spanning a skip, known
ids and the end of the state — a GC of a whole removed subtree, after a
dropped message left a gap — integrated whole over the known middle: its
delete-set entry named ids the store never had, and the transaction's
cleanup threw in `tryMerge` (`findIndexSS`: "Unexpected case", or reading
`id` of `undefined`). The corpus's `seed-140` raw repro was this
(`upstream-engine-crash`, tracked since the v14 cutover); the move records
(YP22) made the raw adapter's runs reach it in a dozen more seeds.

Patch (edits marked `// YP23`): `exclude` reads `firstStruct` and
`lastStruct` per range, and a client without structs or ranges is skipped
(`continue`), not the whole exclusion (`return`).

Oracle: `src/tests/crdt/yp23-exclude.test.ts` (a block set holding one GC
over 1..59 trimmed by the known ranges 0..5 and 9..34 keeps a skip per range
and the structs only where the store has nothing; a replica that
integrated around a gap takes the full state of the writer that removed the
subtree without throwing, and ends at its state vector), the random corpus's
raw adapter (seed 140 passes: its pin is gone).

### YP24 — one string table per update (`src/utils/UpdateEncoder.js`, `src/utils/UpdateDecoder.js`, `src/structs/Item.js`, `src/utils/updates.js`, `src/utils/BlockSet.js`)

Reason: the v2 encoding writes every map key, root name and string value
in full, every time. Upstream's `writeKey` has a cache, commented out
(`keyMap.set`) because decoders older than its own read format keys with
`readString`, and map keys and root names do not go through it anyway
(`writeString` in `Item#write`, `readString` in both struct readers). In an
edytor document a block's id (12 characters) was written five times (its
registry key, its `id` attr, its home slot `{ b }`, its record key, the
boundary of the split that made it), and `"blocks"`, `"blockattr"`, `"id"`,
`"type"`, `"paragraph"`, an actor's id, once per block each: about a fifth
of a stored document. Design and measurements:
`docs/archive/storage-diet/design.md`. Edytor's schema generation 10 is the
cutover (no conversion).

Patch (new code delimited by `// YP24 begin` / `// YP24 end`, edits marked `// YP24`):

- **The string table.** `UpdateEncoder#writeKey` keeps its cache: a string
  the update has written is its index. The key column (`keyClockEncoder`)
  is a `UintOptRleEncoder` saying `0` for a new string (the next in the
  string column) and the index plus one for a known one, so a key repeated
  block after block is the same small number each time (gzip finds it; a
  running difference, upstream's `IntDiffOptRle`, did not).
  `UpdateDecoder#readKey` reads it back (an index past the table is
  refused).
- **Keys and root names through it.** `Item#write` writes a map entry's
  key, a root parent's name and a string parent with `writeKey`; both
  struct readers (`updates.js`, `BlockSet.js`) read them with `readKey`.
  Node names and format keys already went through `writeKey`.
- **Content values through it.** `writeAny`/`writeJSON` write lib0's
  `writeAny` layout with every string and object key through the table
  (`writeValue`); `readAny`/`readJSON` read it back (`readValue`). Numbers,
  booleans, `null`, `undefined` and binary keep lib0's codec. Text
  (`ContentString`) stays in the string column, never in the table.
- **The encoding's name.** The update's first varuint, upstream's reserved
  feature flag (`0`), says `1` (`UPDATE_ENCODING`); the decoder refuses an
  update of another encoding before it reads anything (`an update of
  another encoding`): an upstream update, or one of edytor's generations 6
  to 9, is refused, never mis-read.

The tables are built in write order, so an update is still a function of
the store (byte-identical for identical stores, as the fork's differential
rows check), and every path that re-encodes (`mergeUpdates`, `diffUpdate`,
a block set's re-write, the room's stripped frames) writes through the
encoder's own methods.

Plain programs (every upstream test) are untouched in what they store; their
bytes differ from upstream's.

Measured: see `docs/archive/storage-diet/design.md` ("Prototype: measured").

Oracle: the upstream suite (`updates.tests.js` merges, diffs and re-encodes
every program), `src/tests/crdt/yp24-values.test.ts` (every value shape), `src/tests/crdt/yp16-writes.test.ts` and the baseline leg
of `search-marker-format.test.ts` (the stores each engine reads back from
its own encoding, `src/tests/crdt/harness/stored.js`, after every
operation), `generation.test.ts` (an earlier encoding is refused before
decode), `boundary-attacks/envelope.test.ts` (a v13 update inside a v14
frame no longer integrates), the random corpus (every adapter).

### YP25 — a paired mark's value is written in parts (`src/structs/Item.js`, `src/ynode.js`, `src/utils/updates.js`, `src/utils/BlockSet.js`)

Reason: a paired mark (YP13) is a format item whose value is a JSON array —
a start's `[v, l, c, k, side]` (its value, Lamport stamp, operation id and
side), an end's `[c, k, side]` (its start's id) — written through
`writeAny`, so a 53-bit client was a 9-byte float64 in every one, a start's
operation id repeated the item's own id, and an end's repeated its start's,
right before it: 33 bytes an item, 66 a mark. Design and measurements:
`docs/archive/storage-diet/design.md`. Schema generation 10 (YP24's).

Patch (new code delimited by `// YP25 begin` / `// YP25 end`, edits marked `// YP25`):

- `ContentFormat#write` takes the item (`Item#write` passes itself to its
  content's `write`) and writes, after its key, `writeFormatValue`: a flags
  length — bit 0 the side; bit 1, for a start, its operation id is the
  item's own (a redo's copy keeps the original's: then the id follows), for
  an end, its start is the item's client's (the distance back to its clock
  follows), else the start's id; bit 2 a start's value is `true`, bit 3
  `null` — then a start's stamp (a length) and, unless implied, its id and
  value. Any other value (a plain format, YP19's inert one; a value of
  another shape) is flagged `16` and written whole.
- `readContentFormat(decoder, id)` reads it back (`readFormatValue`, given
  the item's id): both struct readers pass `readItemContent` the id they
  create the item with.

The value read back is the array written, so the mark rules (`foldPaired`,
`markClass`) see what they saw. Plain programs keep their stores.

Oracle: `src/tests/crdt/yp25-marks.test.ts` (every shape — own and copied
ids, an end of another writer's start, `true`, `null`, string and object
values, plain formats, values of another shape — read back through
`applyUpdate`, `decodeUpdate`, `mergeUpdates` and `diffUpdate`, the same
store giving the same bytes; a mark's cost), the mark rows (`mark.*`), the
random corpus (every adapter).

### YP26 — one client table per update (`src/utils/UpdateEncoder.js`, `src/utils/UpdateDecoder.js`, `src/utils/ids.js`)

Reason: a client id (53 bits since v14: an 8-byte varint) was written in
full wherever an update names it — each client's struct section, every
origin, right origin and parent id, the delete set — and the client
column's run-length code only helps while consecutive structs name one
client. A document edited over many sessions (each page load is a client)
names another session's text at most of its origins: 10 to 12 % of its
bytes were client ids. Design and measurements:
`docs/archive/storage-diet/design.md`. Schema generation 10 (YP24's).

Patch (new code delimited by `// YP26 begin` / `// YP26 end`, edits marked `// YP26`):

- `UpdateEncoder` keeps a client table: `clientIndex(client)` writes a
  client's index in it, in first-use order, to the client column, and a new
  client's index (the table's size) is followed there by its id, once;
  `writeClient`, `writeLeftID` and `writeRightID` write through it.
- `UpdateDecoder#readClient` (and `readLeftID`, `readRightID`) reads an
  index: the table's size is a new client, whose id follows; one past the
  table is refused (`an unknown client`).
- The delete set's client goes through the same table: `writeIdSet` writes
  it with `writeDsClient`, `readIdSet` and `readAndApplyDeleteSet` read it
  with `readDsClient` (an `IdSetEncoder`/`IdSetDecoder` alone keeps the
  plain varint).

Every path that writes an update writes its clients through these methods
(the struct sections, `writeStructs`, the lazy writer of `mergeUpdates` and
`diffUpdate`, a block set's re-write, the room's stripped frames, the
delete-only updates), in the order a reader reads them, so an update stays
a function of the store. The state vector keeps its own encoding.

Oracle: `src/tests/crdt/yp26-clients.test.ts` (twelve 53-bit sessions
typing, deleting and syncing: their store reads back through `applyUpdate`,
`decodeUpdate`, `mergeUpdates` and `diffUpdate`; two interleaved writers
cost their ids once; an index past the table is refused), the upstream
suite, the random corpus (every adapter).

### YP27 — the parent kind in the info byte (`src/structs/Item.js`, `src/utils/UpdateEncoder.js`, `src/utils/UpdateDecoder.js`, `src/utils/updates.js`, `src/utils/BlockSet.js`, `src/ynode.js`)

Reason: an item written with its parent (no origin, no right origin: a map
entry's first value, a list's first item) said in a column of its own,
`parentInfo` (a run-length code of a flag), whether the parent is a root
(its name follows) or an item (its id follows). In an edytor document the
flag alternates block after block (a registry entry under a root, then its
attrs under the block's node), so the run-length code wrote two bytes a
change: 8 bytes a block. Content refs fit four bits (0 to 12), so the
info byte has room. Schema generation 10 (YP24's).

Patch (edits marked `// YP27`): `Item#write` sets bit 5 (`BIT5`) of the
info byte when the parent it writes is a root's name (or a string parent,
the differential updates' edge case) and masks the content ref with
`BITS4`; both struct readers read the bit instead of the column, and
`readItemContent` masks with `BITS4`. `UpdateEncoder#writeParentInfo`,
`UpdateDecoder#readParentInfo` and the `parentInfo` column are removed.

Oracle: the upstream suite, every engine row reading stores back
(`yp16-writes`, `yp25-marks`, `yp26-clients`), the random corpus (every
adapter).

### YP28 — large integers in content values (`src/utils/UpdateEncoder.js`, `src/utils/UpdateDecoder.js`)

Reason: lib0's `writeAny` writes an integer past 31 bits as a float64 (9
bytes). Edytor's values hold two kinds of them: a block's incarnation nonce
(32 bits, written three times a block: the node's `n`, its record's `i`, the
`n` of the boundary of the split that made it; past 2³¹ half the time) and
a block slot's split key (`s: [client, clock]`, the id of that boundary: a
53-bit client). Schema generation 10 (YP24's).

Patch (edits marked `// YP28`, in YP24's value codec): an integer past 31
bits a varint holds exactly is tag `115` and a varint; a two-element array
of such an integer and a non-negative integer (an item id) is tag `114`,
its first through the client table (YP26) and its second a varint. Both
read back as the same number and the same array, whatever the value means.

Oracle: `src/tests/crdt/yp24-values.test.ts` (every value shape — strings,
nested objects and arrays, integers either side of 31 bits and of the safe
range, floats, booleans, `null`, binary, pairs of every kind — reads back
through `applyUpdate`, `mergeUpdates` and `diffUpdate`; a repeated string
costs one table entry), the random corpus (every adapter).

### YP29 — a collected mark or claim keeps only its class (`src/structs/Item.js`, `src/utils/marks.js`, `src/ynode.js`)

Reason: YP13, YP21 and YP22 keep the content of every collected item whose
sort class (`markClass`) is not content's: the class orders concurrent
inserts at the item's origin on every replica, collected or not. A paired
mark item's or a claim item's class is all a sort reads of it (two marks or
two claims of one class at one origin sort by client id), yet each kept its
key and value. Edytor's purge now deletes the marks of the streams it
empties (`room.purge.what`), and an undone format operation's marks are
collected too. A move record still keeps its content: the sort of two
records at one origin reads their chains. Schema generation 10 (YP24's).

Patch (new code delimited by `// YP29 begin` / `// YP29 end`, edits marked `// YP29`):

- **A collected item's class** (`Item.js`): `ContentDeleted` takes an
  optional `cls` (`0` a left-side mark, `2` a right-side one, `3` a claim)
  for each of its units; with one it is content ref 13
  (`readContentClass` in `ynode.js`'s `contentRefs`, its length and class
  in one length word: `len · 4 + cls`), countable as the claim it was, not
  as a mark; it splits and merges with its class, and integrates deleted as
  any `ContentDeleted`.
- `Item#gc` (an item of a live parent) gives a collected item of class 0 or
  2, or a claim item every unit of which is a claim, a `ContentDeleted` of
  its class; class 1 (content, a block slot's split key) and the move
  records (4, 5) keep what they kept.
- `markClass` reads a collected item's class first.

Every reader of a mark or a claim reads live items only (`forward`,
`findMarker`'s walk, `RangeCursor#_foldItem`, edytor's rows and scans), so
a collected one's content was never read but by the sort.

Oracle: `src/tests/crdt/yp21-claims.test.ts` (a collected claim item keeps
its class, and a replica that receives it integrates it deleted, with its
class), `purge-before-horizon.test.ts` (the marks of a stream the purge
empties go; a live block keeps its own), the upstream suite
(`encoding.tests.js` pins ref 13), the mark rows, the random corpus (every
adapter).

### YP30 — a transaction's `beforeCommit` (`src/utils/Transaction.js`, `src/utils/Doc.js`)

Reason: edytor writes a replica's actor binding (`c/<clientID>`,
`attr.binding.first-write`) with the replica's first write, inside that
write's transaction, so a replica that only reads writes nothing and every
struct a replica writes travels in the update that binds it. No event ran
inside a transaction after its function: `beforeTransaction` comes before
anything is written, `commit` after the transaction closed (a write there is
a transaction of its own, a second update).

Patch (new code delimited by `// YP30 begin` / `// YP30 end`): `transact`,
for the outermost call, emits `beforeCommit` (transaction, doc) after the
function returned or threw, while `doc._transaction` is still set, so a
listener's writes join the transaction (its insert and delete sets, its one
update, the `commit` fold); then the cleanup runs as before, also when a
listener throws. Emitted only when the document has a listener. Not
emitted for a nested call.

Oracle: `src/tests/crdt/attribution/first-write-binding.test.ts` (the first
local edit's one update carries the binding; a remote update writes none),
the upstream suite.

### YP31 — a hold record inside a nested node holds nothing (`src/structs/Item.js`)

Reason: edytor's shared suggestions keep, inside each suggestion's record
node, the id ranges it proposes to delete and the ranges its reviewers
settled: lists of `client, clock, len` ranges that must hide nothing until a
reviewer accepts. YP20's hold record is exactly that codec (one unit per
range, a left id and a length, consecutive records of one writer merging
as typed runs do), but it holds whatever it names wherever it integrates.
The study's prototype added a sibling content type that held nothing
(content ref 14, `ContentPropose`, a `YNode#propose` writer, about 0.3 KB);
the rule here keeps one record type and one reader. Design:
`docs/archive/shared-suggestions/design.md`. Edytor's schema generation 11
is the cutover (no conversion: a generation-10 replica would hold what a
proposal names).

Patch (new code delimited by `// YP31 begin` / `// YP31 end`, edits marked `// YP31`):

- **`holding(item)`**: a hold record holds what it names iff its item is an
  entry of a root's sequence (`item.parent._item === null`: the document's
  records list, `textdel`). `ContentHold#integrate` and `ContentHold#delete`
  hold and release only then; inside a nested node's sequence the record is
  a list of ids: it moves no length, waits in no `pendingHolds`, logs
  nothing in `transaction.holds` (YP33: `transaction.log`), and its delete (an undo, a reviewer's
  withdrawal, its node's delete) releases nothing. `YNode#hold(ids)` on a
  nested node appends one such list entry.

Plain deletes and the root records list (every upstream test, every YP20
row) are untouched: no other code path writes a hold record into a nested
node.

Edytor side: a suggestion's record node (root `suggest`) keeps its writer's
proposed deletions and its reviewers' settled ranges as such entries
(`crdt/doc/suggest.ts`); accepting a deletion writes a real hold record in
the root list.

Oracle: `src/tests/crdt/yp31-id-lists.test.ts` (written, deleted, merged,
split, synced, reloaded, received before the items it names, deleted with
its node: nothing hidden or released; the root list still holds), the YP20
rows and the shared-suggestion rows, the upstream suite unchanged
(`encoding.tests.js` still pins 14 content refs).

### YP32 — a delete that proposes (`src/ynode.js`, `src/structs/Item.js`, `src/index.js`)

Reason: in suggesting mode a text delete writes nothing to the text: the
units that are not the suggestion's author's own pending ones are named by
an id list in the suggestion's record (YP31), and they stay shown. The
plan that deleted them was prepared with them gone, so edytor carried a
layer that re-read each later step's offsets over the units the plan had
proposed, batched the steps around every proposal and mapped the caret
back (`crdt/doc/suggest.ts` `apply`, about 1.4 KB minified). The fork's
delete now proposes, and hides what it proposed until the plan ends: the
plan's later steps read the offsets they were prepared with, and an
insertion at a proposed deletion lands after it (at the end of the gap,
as any insertion lands after deleted items). Design:
`docs/archive/suggestions-in-engine/design.md`.

Patch (new code delimited by `// YP32 begin` / `// YP32 end`, edits marked `// YP32`):

- **`YNode#delete(index, length, into, fresh, propose)`**: with `propose`
  (`{ into, sort }`), each live unit the delete reaches is sorted by
  `sort(client, clock)`: `1` held by the record appended to `into` (the
  author's own pending text, YP20's path), `2` proposed (one id list
  appended to `propose.into`, the suggestion's record, which holds nothing
  there, YP31), `3` stepped over (already proposed). `fresh` units are
  removed as before. Proposed and stepped-over units are hidden
  (`hideIds`: a hold without a record, kept in `transaction.hidden`) until
  `unhide(transaction)`, which edytor calls when the plan is written.
  `deleteText` splits a run where the sort changes.
- **`hideIds`, `unhide`** (`Item.js`, `unhide` exported): YP20's
  `holdIds` with no record, and its release.

Plain deletes (every upstream test, every YP20 row) are untouched: without
`propose` the sort is not read and every changed path reduces to YP20's.

Edytor side: `crdt/text/model.ts` `deleteRange` passes the plan's
`proposing` context; `crdt/doc/suggest.ts` writes a suggesting plan as one
frame, its caret anchored before `unhide` and resolved after.

Oracle: the shared-suggestion rows (`src/tests/crdt/suggest/`, the random
schedules with the index's self-checks on), `suggesting-input.test.tsx`
(typing over a selection, a paste, Backspace and Delete over struck text),
the YP20 rows, the upstream suite unchanged.

### YP33 — one log of what a transaction did to items (`src/utils/Transaction.js`, `src/structs/Item.js`)

Reason: edytor's index folds each transaction into its derived facts (rows,
streams, slots, placements) once at commit and, for read-your-writes, over
the part of an open transaction a read has not folded. The engine logged
the holds (YP20, `transaction.holds`) and the mover changes (YP22,
`transaction.moves`) in order, but the inserts and removals only as id sets,
so the fold reconstructed them: it kept, per open transaction, copies of the
insert and delete sets and diffed them at every read, walked both sets'
structs again for the texts and again for the sequences, and decided by set
membership which edits cancelled within a fold (about 1.6 KB minified in
every app, `makeEditIndex` and `syncPending` in `crdt/text/index/build.ts`).
The engine now logs the edits in the same log as the holds and the moves,
and the fold reads one log from a cursor. In memory only: nothing encoded,
no schema change.

Patch (new code delimited by `// YP33 begin` / `// YP33 end`, edits marked `// YP33`):

- **`transaction.log`** (replaces YP20's `holds` and YP22's `moves`): per
  run of one writer's items `kind, client, clock, len`, in the order the
  transaction did them; an item that continues the last entry (its kind,
  its client, the next clock, its sign) extends it, so a bulk insert or
  delete is a few entries, as the id sets' ranges were. Kind 0, an edit:
  `Item#integrate` logs `+length` before its content integrates (a node's
  children follow it; nothing for an item integrated removed, a
  `ContentDeleted`), `Item#delete` `-length`; kind 1,
  a hold record's change of visibility (YP20's entries, unchanged: a held
  item removed logs its give-back, so an item's kinds 0 and 1 sum to its
  visibility change); kind 2, a mover change (YP22's entries, unchanged).
- **`logItem(tr, kind, item, len, mark)`** (`Item.js`): the one writer (it
  extends a run's entry), which also marks the parent changed (it replaces
  `logHold` and `Item#delete`'s `addChangedTypeToTransaction`; `logMove`
  calls it). `Item#integrate` logs with `mark` false and keeps its own
  mark, after its content, so `transaction.changed` keeps its order.

The insert and delete sets, `transaction.changed` and every upstream path
are untouched: the log is a list the engine appends to and never reads.

Edytor side: the fold keeps one number per open transaction (the length of
its log a read folded and that entry's last length then, so the units the
engine added to it since are folded too), reads each entry's structs once
(`walkRange`, the walk `walkIdSet` now runs per range) and replays the units each item showed
or hid in order, so an edit made and undone within one fold moves the row
by nothing; the sequences read kind 0 as their slots and records written and
removed, kind 2 as their units whose mover changed. Removed: the copied and
diffed id sets, the watermark, the second and third walks, the membership
tests, the incomplete-walk fallback.

Measured (`scripts/bundle-size.mjs`, own minified): minimal 425,374 →
424,034 (−1,340 B; gzip −290), every plugin 675,230 → 673,890 (−1,340),
`edytor/export` unchanged; the engine's share +106 B (one log writer, which
extends a run's entry). A first version logged one entry per item: the
fold walked them one by one where the id sets gave it ranges, and a 5,000
block construction and a 40-block range delete got slower (`bench/scale.js`);
the runs bring both back.

Oracle: `src/tests/crdt/yp33-log.test.ts` (edits, holds and a removed held
item's give-back, a move, a remote update with an item integrated removed),
the YP20, YP22 and YP31 rows reading their entries of the log, the index's
self-checks after every fold (they rebuild from the replicated state and
never read the log), the fold's counters (`foldedStructs`, the scale rows),
the random corpus, the upstream suite unchanged.

### YP34 — an update read at an earlier state (`src/utils/encoding.js`, `src/index.js`)

Reason: a re-seed's rebase (`room.reseed.rebase`, `crdt/reseed.ts`) gets an
offline client's whole old document and must split it into the part the
room held at the cut (the client's base) and the rest (its unsaved edits).
`diffUpdate(update, sv)` gives the rest; nothing gave the base, and edytor
has no access to the lazy struct reader and writer it would need (they are
not exported). The engine now gives the counterpart. Encoding unchanged, no
schema change.

Patch (new code delimited by `// YP34 begin` / `// YP34 end`, edits marked `// YP34`):

- **`clipUpdate(update, sv, ds)`**: the structs of `update` under the state
  vector `sv` (a struct that crosses it is cut there, through the content's
  `offsetEnd`; a skip is written only where a later struct of its client
  follows it), and the deletes of `update` that the id set `ds` also holds
  (`intersectSets`). Exported from `src/index.js`, not from edytor's engine
  object (`crdt/engine.js`): only the room calls it, so apps keep none of it.

Deleted content a document collected cannot come back (a collecting
document writes it as deleted); edytor's text deletes are hold records
(YP20), which keep it.

Measured: vendored execution lines +30; the app bundle unchanged (the
engine object does not hold it).

Oracle: `src/tests/crdt/yp34-clip.test.ts` (an update read at an earlier
state, its later deletes left out; a run cut at the state vector), the
re-seed rows (`src/tests/crdt/reseed/`), the upstream suite unchanged.

### YP35 — Trim unused engine surface and compact core loops

Reason: Remove unused subdoc/GC/snapshot helpers and compact hot loops across
`Doc.js`, `Item.js`, `StructStore.js`, `UpdateEncoder.js`, `UpdateDecoder.js`,
and `ynode.js` with zero feature or performance loss.

### YP36 — Zero-dependency binary codec (`bin.js`) and single-stream `UPDATE_ENCODING = 2`

Reason: Eliminate the `lib0-v14` runtime dependency from the vendored engine
and CRDT protocol layers, and replace the multi-stream `UpdateEncoderV2` /
`UpdateDecoderV2` with a compact single-stream codec (`UPDATE_ENCODING = 2`,
schema v12) using a shared string/client table and zero-dep `utils/bin.js`.

Patch:
- `utils/bin.js` — self-contained binary encoder/decoder, varint/string/any
  codecs, observable, and helper utilities replacing all `lib0-v14/*` imports
  in `src/lib/crdt/vendor/yjs/src/`.
- `utils/UpdateEncoder.js`, `utils/UpdateDecoder.js`, `utils/encoding.js` —
  single-stream `UPDATE_ENCODING = 2` format (`applyUpdate` ~32% faster on
  `bench:scale`, smaller bundle with zero `lib0-v14` bytes).

## Generated declarations (`dts/`)

`svelte-package` copies JS verbatim but emits no `.d.ts` for JS inputs, so
declarations are generated the same way upstream does (`tsc` over the
JSDoc-annotated source):

```sh
scripts/regen-crdt-vendor-types.sh   # tsc -p tsconfig.vendor-dts.json + fixups
```

Emits `dts/**/*.d.ts` mirroring `src/` layout, plus `dts/global.d.ts` with
`import('./src/…')` → `import('./…'` remapped to the emitted tree and a
`/// <reference path="./global.d.ts" />` prepended to `dts/index.d.ts`.
Emitted types reference `lib0-v14/*` — resolved via the real dependency.

Emit runs clean since YP8 (the upstream `TS2589` came from the deleted
`utils/delta-helpers.js`).

## Diffing against upstream

```sh
# fetch pristine source
curl -sL -o /tmp/yjs.tgz \
  https://github.com/yjs/yjs/archive/96c96e1fcb1ef6ce866d5264b3f97f7f77b11f64.tar.gz
shasum -a 256 /tmp/yjs.tgz   # expect 4b5ad410…8d7b85
tar -xzf /tmp/yjs.tgz -C /tmp
UP=/tmp/yjs-96c96e1fcb1ef6ce866d5264b3f97f7f77b11f64

# engine source: normalize YP1 away, then diff — prints exactly the YP4–YP16 hunks
# (the pinned tarball's src/ equals node_modules/@y/y@14.0.0-rc.26/src)
mkdir -p /tmp/yjs-normalized && cp -R src/lib/crdt/vendor/yjs/src /tmp/yjs-normalized/
find /tmp/yjs-normalized -name '*.js' -exec sed -i '' 's|lib0-v14|lib0|g' {} +
diff -r "$UP/src" /tmp/yjs-normalized/src
diff "$UP/global.d.ts" <(sed 's|lib0-v14|lib0|g' src/lib/crdt/vendor/yjs/global.d.ts)
diff "$UP/LICENSE" src/lib/crdt/vendor/yjs/LICENSE

# tests: reverse YP2 specifiers, then diff (prints the YP8 test pruning)
cp -R vendor-tests/yjs/tests /tmp/yjs-tests-normalized
cd /tmp/yjs-tests-normalized && rm -f sync-shim.js && find . -name '*.js' -exec sed -i '' \
  -e "s|from 'lib0-v14/|from 'lib0/|g" -e "s|import('lib0-v14/|import('lib0/|g" \
  -e "s|from '../../../src/lib/crdt/vendor/yjs/src/|from '../src/|g" \
  -e "s|import('../../../src/lib/crdt/vendor/yjs/src/|import('../src/|g" \
  -e "s|from './sync-shim.js'|from '@y/protocols/sync'|g" {} +
diff -r "$UP/tests" /tmp/yjs-tests-normalized
```

## Upstream test record (this tree)

Runner: `vendor-tests/yjs/upstream.test.js` registers every `testXxx(tc)`
export as a vitest test with a real `lib0-v14/testing` `TestCase`.

- `pnpm test:crdt` — **120 pass / 6 skipped / 0 failed** since YP19, unchanged by YP20 (196/6
  since YP16, 216/6 since YP8, 325/6
  before; upstream standard tier; the 6 skips are upstream's own
  `t.skip(!t.production)` extensive-tier gates: 3× y-array, 3× y-map random
  stress tests).
- `pnpm test:crdt:extensive` (`PRODUCTION=1`) — 331 pass before YP8 (~200 s;
  includes the 30 000-op randomized stress test); 222 tests since YP8, 202
  since YP16 (`IdMap.tests.js`, `schema.tests.js` and the RDT tests of
  `attribution.tests.js` went with their subject).
- Reproduce a seed: `YJS_TEST_SEED=<n> pnpm test:crdt`.
- Vitest runs each test once; upstream's `runTests` repeats `testRepeat*`
  cases for `--repetition-time` ms — that repetition loop is not replicated.
