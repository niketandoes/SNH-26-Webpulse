# Sub-Plan 3 — Adaptive Client Runtime (FSM, Service Worker, WAL+DLQ & Local Compute)

> **Parent Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md)  
> **Work Packages:** `3A`, `3B`, `3C`, `3D`, `3E`  
> **Primary Objective:** Implement the browser-side predictive control loop that orchestrates all **7 `SNH-WD-04` adaptation levers** cleanly, respects browser/TCP physics, survives full offline page reloads, isolates poison-pill conflicts, and seamlessly offloads computation from Server to Local Edge Web Worker.

---

## Work Package 3A — Hysteresis Adaptation FSM

### Work To Be Done
1. **Define 5-State Policy Matrix (`apps/client/src/runtime/fsm.ts`):**

| State | Media Tier | API Projection & Compression | Sync Cadence | Prefetch Budget | Computation Location | Mutation Routing |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`OPTIMAL`** | `high` | `full` JSON, standard gzip | `2s` WS/poll | Disabled (`0 KB`) | **Server** (`/api/compute/...`) | Direct HTTP (fallback WAL on failure) |
| **`DEGRADING_WARNING`** | `medium` / `thumbnail` | `compact` + `delta` + outgoing `gzip` | `10s` throttled | Active (`≤ 250 KB` cap, JSON + thumbnails only, foreground-preemptible) | **Server** (warm local cache in background) | Priority-scheduled direct HTTP + WAL shadow |
| **`CRITICAL_PREEMPT`** | `thumbnail` / `text-only` | `delta` only + outgoing `gzip` | **Paused** (local-only) | **Aborted immediately** (`AbortController`) | **Local Edge Web Worker** (auto-switched) | Optimistic UI → **IndexedDB WAL** |
| **`OFFLINE_FIRST`** | Cached / `text-only` | Local Cache + IndexedDB only | **Paused** (backoff reachability probe only) | Disabled | **Local Edge Web Worker** | Optimistic UI → **IndexedDB WAL** |
| **`RECONCILING`** | `thumbnail` → `medium` | `delta` + batched `gzip` | **Token-bucket batch drain** (`10–25` mutations/batch) | Disabled until WAL empty | **Local Edge** until drain complete → **Server** | Draining WAL → Server (errors → **DLQ**) |

2. **Anti-Flapping Hysteresis & Dual-Threshold Rules:**
   - **Escalation (Fast):**
     - `OPTIMAL → DEGRADING_WARNING`: $P(\text{degrade}) \ge \theta_{\text{warn}}$ (`0.55`) for `2` consecutive 1 Hz ticks.
     - `DEGRADING_WARNING → CRITICAL_PREEMPT`: $P(\text{degrade}) \ge \theta_{\text{crit}}$ (`0.78`) for `2` consecutive ticks OR active request stall/reset spike.
     - **Zero-Warning Abrupt Blackout Fast-Path:** Any state → `OFFLINE_FIRST` immediately on `navigator.onLine === false`, `2` consecutive `ECONNRESET`/network errors, or WS disconnect + failed quick check (handles abrupt step drops without waiting for ML).
   - **De-escalation (Damped with Cooldown):**
     - `OFFLINE_FIRST → RECONCILING`: Reachability probe succeeds `2` consecutive times with `RTT < 250 ms`.
     - `CRITICAL_PREEMPT → RECONCILING`: $P(\text{degrade}) < \theta_{\text{recover\_crit}}$ (`0.45`) for `≥ 5s` dwell time.
     - `RECONCILING → OPTIMAL`: WAL queue empty AND $P(\text{degrade}) < \theta_{\text{recover\_opt}}$ (`0.30`) for `≥ 6s` dwell time.
     - `DEGRADING_WARNING → OPTIMAL`: $P(\text{degrade}) < \theta_{\text{recover\_opt}}$ (`0.30`) for `≥ 6s` dwell time.
3. **Structured Transition Event Log:**
   - Emit `{ ts, fromState, toState, triggerReason, pDegrade, topDrivers }` for the Observability HUD and Benchmark Runner.

### Deliverable & Acceptance Gate
- Deterministic unit test suite drives the FSM through `tunnel_fade_15s`, `abrupt_blackout_15s`, and `subway_flapping` telemetry streams:
  - Enters `DEGRADING_WARNING` ≥ 5s before blackout on `tunnel_fade_15s`.
  - Enters `OFFLINE_FIRST` within `<1s` on `abrupt_blackout_15s`.
  - Exhibits bounded transitions (zero rapid per-second oscillation) during `subway_flapping`.

---

## Work Package 3B — Service Worker & Cache Storage Layer (Lever 6: Caching)

### Work To Be Done
1. **Dedicated Service Worker (`apps/client/public/sw.js` or Vite-built SW):**
   - Registered **only** on Tier 2 (Reactive PWA, `:4002`) and Tier 3 (WebPulse Predictive, `:4003`), never on Tier 1 (Naive Baseline, `:4001`).
   - Because each tier runs on its own origin port, Service Worker scopes are 100% isolated.
2. **Cache Storage Buckets:**
   - `webpulse-shell-v1`: Precaches `index.html`, JS/CSS app bundles, icons, and font assets during `install` so **full page refresh (`F5`) and SPA route transitions work seamlessly during `OFFLINE_FIRST`** without ever showing Chrome's offline dinosaur screen.
   - `webpulse-prefetch-v1`: Stores prefetched next-step JSON bundles and low-res thumbnails with LRU eviction capped at `15 MB`.
   - `webpulse-media-v1`: Caches viewed incident images keyed by `(assetId, tier)` so offline inspection automatically serves the best cached tier available (`high` if previously viewed, else prefetched `thumbnail`, else `text-only` metadata).
3. **Fetch Interception Strategy:**
   - Navigation requests (`mode === 'navigate'`): Network-first with short timeout (`1.5s`) falling back to cached `index.html` (or Cache-first immediately when FSM notifies SW of `CRITICAL_PREEMPT` / `OFFLINE_FIRST` via `postMessage`).
   - Static bundles: Stale-while-revalidate / Cache-first.
   - Prefetched `/api/incidents/:id/next-bundle` and `/api/media/:id`: Serve from cache instantaneously when degraded/offline.

### Deliverable & Acceptance Gate
- Navigating to `/incidents/inc-012` and hitting browser **Reload** while Chaos Proxy is at `0 kbps` (`OFFLINE_FIRST`) renders the full application and cached incident data with zero browser network error page.

---

## Work Package 3C — Budgeted Proactive Prefetcher, Tiered Media & Gzip/Delta Transport (Levers 1, 2, 4, 5)

### Work To Be Done
1. **Budgeted Speculative Prefetcher (`apps/client/src/runtime/prefetcher.ts`) — Lever 1 (Resource Loading):**
   - Triggers *only* on entry into `DEGRADING_WARNING` (never in `OPTIMAL`, and immediately aborted in `CRITICAL_PREEMPT`).
   - Predicts the user's likely next 3–5 workflow actions (current incident's next triage steps + top adjacent high-severity incidents in the active filter view + compact full-dataset index required by Local Compute Worker).
   - **Strict Byte Budget:** Hard cap of **`250 KB`** per degradation episode—fetches only compact JSON (`/next-bundle`, `/api/incidents?projection=compact`) and `thumbnail` images (`~20 KB`), **never** `high` or `medium` media.
   - **Foreground Preemption (`AbortController`):** Maintains a shared `prefetchAbortController`. The instant the user triggers *any* foreground action (click, form submit, navigation) OR FSM enters `CRITICAL_PREEMPT`, `prefetchAbortController.abort()` immediately cancels all in-flight prefetches so zero bandwidth is stolen from active user requests.
2. **Tiered Media Controller — Lever 4 (Media Quality):**
   - React media component (`<AdaptiveMedia assetId={...} />`) reads active FSM state and cached availability:
     - `OPTIMAL`: requests `X-WebPulse-Media-Tier: high`.
     - `DEGRADING_WARNING`: requests `medium` (or `thumbnail` if `throughput_kbps < 500`).
     - `CRITICAL_PREEMPT` / `OFFLINE_FIRST`: serves highest already-cached tier from SW Cache Storage, or renders instant `text-only` structured metadata card (zero broken image icons).
3. **Native Gzip + Structural Delta Payload Transport — Levers 2 & 5 (API Calls & Data Compression):**
   - Uses native browser `CompressionStream('gzip')` (zero Zstd WASM bloat!) when sending `POST /api/mutations/batch` or large `PATCH` payloads in `DEGRADING_WARNING` / `RECONCILING`, attaching `Content-Encoding: gzip`.
   - Applies **structural payload reduction**:
     - Outgoing: computes minimal JSON field-level delta patches (`{ status: 'resolved', notes: '...' }`) rather than resending whole incident documents.
     - Incoming: sends `X-WebPulse-Projection: compact` or `delta` (`?sinceVersion=<v>`) + `If-None-Match: <ETag>`.
   - Tracks exact `rawBytes` vs. `wireBytes` to report genuine compression + delta savings in the HUD and benchmarks.

### Deliverable & Acceptance Gate
- Prefetch preemption test confirms triggering a foreground click cancels in-flight prefetch requests within `<5 ms` via `AbortController`.
- Payload wire-size test confirms `CompressionStream('gzip')` + JSON delta patches reduce transfer bytes by `>65%` compared to Naive full-JSON transfers.

---

## Work Package 3D — Adaptive Sync Scheduler & IndexedDB WAL + Dead-Letter Queue (Levers 2, 3, 6)

### Work To Be Done
1. **Graduated Adaptive Synchronization Scheduler — Lever 3 (Synchronization Frequency):**
   - Replaces binary on/off polling with explicit, observable cadence states:
     - `OPTIMAL`: `2,000 ms` active delta sync + realtime WS push.
     - `DEGRADING_WARNING`: `10,000 ms` compact delta sync + throttled WS push.
     - `CRITICAL_PREEMPT` & `OFFLINE_FIRST`: background sync **paused** (local IndexedDB reads/writes only).
     - `RECONCILING`: **token-bucket batch drain** (`10`–`25` WAL mutations per batch, pacing batch rate based on live RTT so recovery doesn't re-congest the link).
   - Exposes current `syncIntervalMs` and `syncMode` live to the UI HUD.
2. **Persistent IndexedDB Write-Ahead Log (WAL) + Read Store (`apps/client/src/storage/idb.ts`):**
   - Object stores:
     - `incidents_cache`: local mirror of incidents + triage steps supporting optimistic UI updates.
     - `mutation_wal`: durable ordered queue keyed by monotonic `causalSeq`, storing `{ idempotencyKey, clientId, causalSeq, incidentId, baseVersion, fieldPatches, clientTimestamp, conflictMode, priority, attempts, status }`.
     - `dead_letter_queue` (`dlq`): stores rejected (`400`) or conflicted (`409`) mutations alongside server state snapshot and error reason.
3. **Poison-Pill-Proof Reconciliation & Conflict Resolution Engine:**
   - During `RECONCILING`, reads batches from `mutation_wal` in priority-then-causal order and sends gzip-compressed batches to `POST /api/mutations/batch`.
   - Processes each item's response independently:
     - `applied` or `duplicate_ignored`: delete from `mutation_wal`, update `incidents_cache` with canonical server version.
     - `400 rejected` (malformed/validation failure) or `409 conflict` (strict version mismatch): **move immediately to `dead_letter_queue`**, notify UI conflict badge, and **continue draining all remaining mutations** without stalling the queue.
     - Network error / `5xx` / `ECONNRESET`: keep in `mutation_wal`, increment `attempts`, pause drain and re-enter backoff/offline state (safe because every mutation has a stable `idempotencyKey`).
   - Provide user actions in the DLQ inspector: **"Accept Server State" (discard)** or **"Rebase & Retry"** (re-enqueues mutation with updated `baseVersion` and fresh `idempotencyKey`).

### Deliverable & Acceptance Gate
- Injecting 1,000 queued mutations with a forced `409 conflict` at item #3 and a malformed `400` at item #17 drains all 998 valid mutations to the server cleanly while routing exactly items #3 and #17 to `dead_letter_queue` (0 lost, 0 duplicated, 0 queue stalls).

---

## Work Package 3E — Computation Location Switcher (Lever 7: Computation Location)

### Work To Be Done
1. **Shared Deterministic Compute Logic (`packages/shared/src/compute.ts`):**
   - Implement three real, user-facing Field Incident Workspace computations using pure TypeScript functions shared identically between the API Gateway and the Browser Web Worker:
     1. **Multi-facet Incident Search & Filtering** (keyword, sector, severity, status, geographic proximity sort).
     2. **Dynamic Triage Priority Scoring** (weighted composite score combining severity, SLA age, impacted population, and uncompleted checklist steps).
     3. **Live Triage Analytics Aggregation** (buckets by sector, severity histogram, SLA risk distribution, and average resolution readiness for dashboard charts).
2. **Local Edge Compute Web Worker (`apps/client/src/workers/compute.worker.ts`):**
   - Holds the locally cached/prefetched incident dataset in worker memory (refreshed from IndexedDB `incidents_cache` on updates).
   - Executes search, priority scoring, and analytics aggregation off the main thread in `<10 ms` even with zero network connectivity.
3. **Adaptive Compute Router (`apps/client/src/runtime/computeRouter.ts`):**
   - In `OPTIMAL` and `DEGRADING_WARNING`: dispatches compute queries to `POST /api/compute/triage-analytics` (`computeLocus = 'server'`), with automatic failover to the Local Edge Worker if the server call exceeds `800 ms` or fails.
   - In `CRITICAL_PREEMPT`, `OFFLINE_FIRST`, and `RECONCILING`: proactively routes **100% of compute queries directly to the Local Edge Web Worker** (`computeLocus = 'local-edge'`) with zero network wait.
   - Emits `{ computeLocus: 'server' | 'local-edge', executionMs, datasetCount, switchedReason }` to drive the visible **`Compute: Server → Local Edge`** indicator in the UI HUD and benchmark metrics.

### Deliverable & Acceptance Gate
- Parity test confirms Server Compute and Local Edge Web Worker Compute return identical sorted incident IDs, priority scores, and chart buckets for the same dataset snapshot.
- Under `tunnel_fade_15s` and `congestion_ramp`, WebPulse automatically transitions `Compute: Server → Local Edge` before the blackout, keeping search/filter/chart p95 latency `<20 ms` while Naive Baseline stalls waiting on the server.
