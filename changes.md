# WebPulse Change Log

All project changes are recorded below in chronological order with exact timestamps (When), rationale (Why), and affected files (What).

---

## Entry 1: Work-Driven Master Plan and Modular Sub-Plans

- **When:** 2026-12-04 23:24 IST
- **Why:** Replace the time-coupled 72-hour blueprint with a work-driven master plan and five modular sub-plans that resolve every architectural gap in `new plan.md` (SQLite over Postgres/Redis, Computation Location lever, Service Worker caching, adaptive sync scaling, native gzip + JSON deltas, passive-first telemetry, budgeted prefetching with foreground abort, isolated 3-tier origins/ports, `<20 KB` pure TypeScript ML worker, non-circular ML validation, realistic tunnel fade vs. abrupt blackout split, LWW + DLQ conflict handling, and chunk-level token-bucket Chaos Proxy).
- **What Changed:**
  - Created `docs/plans/MASTER_PLAN.md`
  - Created `docs/plans/01_CHAOS_PROXY_AND_BACKEND.md`
  - Created `docs/plans/02_TELEMETRY_AND_ML_PIPELINE.md`
  - Created `docs/plans/03_ADAPTIVE_CLIENT_RUNTIME.md`
  - Created `docs/plans/04_WORKSPACE_UI_AND_THREE_TIER_CLIENTS.md`
  - Created `docs/plans/05_BENCHMARKING_HARDENING_AND_DELIVERY.md`

---

## Entry 2: Work Package 1A - Monorepo Scaffold and Frozen Shared Contracts

- **When:** 2026-12-04 23:59 IST
- **Why:** Establish the TypeScript npm workspaces monorepo, freeze cross-component contracts in `@webpulse/shared` so all downstream tracks (Gateway, Chaos Proxy, ML Pipeline, Adaptive Client Runtime, 3-Tier Workspace UI, and Benchmarks) can build in parallel without contract drift, and adopt confirmed stack choices (Fastify, Node 24 built-in `node:sqlite`, and Tailwind CSS v4) for smooth native Windows localhost execution.
- **What Changed:**
  - Created root workspace config and scripts: `package.json`, `tsconfig.base.json`, and `package-lock.json`
  - Updated `.gitignore` to ignore local SQLite files (`*.sqlite*`), `artifacts/`, and `ml/data/raw/`
  - Created `@webpulse/shared` (`packages/shared/`):
    - `packages/shared/package.json` and `packages/shared/tsconfig.json`
    - `packages/shared/src/constants.ts` (isolated port map, HTTP adaptation headers, FSM/tier/media/projection/sync enums, fixed 11-feature telemetry order, hysteresis defaults)
    - `packages/shared/src/types.ts` (domain, next-step prefetch bundle, WAL/DLQ mutation batch, telemetry, chaos trace, compute query/result, and 3-way benchmark types)
    - `packages/shared/src/compute.ts` (deterministic `runTriageCompute` reference engine shared identically by Server Compute and Local Edge Web Worker)
    - `packages/shared/src/index.ts` and `packages/shared/src/__tests__/shared.test.ts`
  - Scaffolded `@webpulse/gateway` (`apps/gateway/`): Fastify + `@fastify/cors` + `@fastify/websocket` + Node 24 `node:sqlite` health entrypoint
  - Scaffolded `@webpulse/chaos-proxy` (`apps/chaos-proxy/`): control plane stub (`:5000`) referencing isolated pipe ports (`:5001`, `:5002`, `:5003`)
  - Scaffolded `@webpulse/client` (`apps/client/`): Vite + React 19 + TypeScript + Tailwind CSS v4 app parameterized by `VITE_CLIENT_TIER` and `VITE_PROXY_URL`
  - Scaffolded `@webpulse/console` (`apps/console/`): Vite + React 19 + TypeScript + Tailwind CSS v4 observability console scaffold (`:4000`)
  - Scaffolded `@webpulse/benchmarks` (`benchmarks/`): TypeScript benchmark runner stub
  - Scaffolded Python ML workspace (`ml/README.md`, `ml/requirements.txt`, `ml/src/__init__.py`)
  - Updated `docs/plans/01_CHAOS_PROXY_AND_BACKEND.md` to reflect Fastify and Node 24 built-in `node:sqlite` instead of `better-sqlite3`
- **Verification:**
  - `npm install` completed across all workspaces
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`3/3` tests in `packages/shared/src/__tests__/shared.test.ts`)
  - Verified `node:sqlite` (`DatabaseSync`) on Node `v24.21.0`
  - Verified production Vite builds for `@webpulse/client` and `@webpulse/console`

---

## Entry 3: Work Package 1B - SQLite Data Layer, Domain Seed, JSONL Export, and Tiered Media Assets

- **When:** 2026-12-05 00:08 IST
- **Why:** Implement embedded SQLite persistence (WAL mode via Node 24 built-in `node:sqlite`), deterministic 72-incident multi-step triage seed data, JSONL run artifact export, and genuine 4-tier media assets (`high`, `medium`, `thumbnail`, `text-only`) so WP 1C (Adaptive Gateway) and all benchmark scenarios have fast deterministic resets and measurable real-wire media savings without external databases.
- **What Changed:**
  - Created `apps/gateway/src/db/schema.sql` defining WAL-mode SQLite tables and indexes for `incidents`, `incident_steps`, `applied_mutations`, `telemetry_events`, and `benchmark_runs`
  - Created `apps/gateway/src/db/database.ts` (`GatewayDatabase` typed repository wrapper over `node:sqlite` `DatabaseSync` with transaction support and full/compact/delta queries)
  - Created `apps/gateway/src/db/seedData.ts` (deterministic 72-incident / 216-triage-step dataset across 4 field sectors and 12 themed site asset families)
  - Created `apps/gateway/src/assets/generateAssets.ts` (pure-Node PNG + JSON generator producing valid browser-renderable `high` ~844 KB, `medium` ~182 KB, `thumbnail` ~27 KB, and `text-only` ~376 B asset variants on disk)
  - Created `apps/gateway/src/db/jsonl.ts` (JSONL append/read helper writing run logs to `artifacts/runs/<run_id>.jsonl`)
  - Created `apps/gateway/src/db/reset.ts` (`resetGatewayDatabase` helper and CLI entrypoint for `db:reset` and `assets:generate`)
  - Created `apps/gateway/src/__tests__/database.test.ts` (unit tests for schema seeding, delta/compact queries, idempotent mutation records, telemetry batches, benchmark storage, JSONL export, and PNG/JSON asset verification)
  - Added `db:reset` and `assets:generate` scripts to `package.json` and `apps/gateway/package.json`
  - Updated `.gitignore` to exclude generated runtime directories `apps/gateway/data/` and `apps/gateway/assets/`
- **Verification:**
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`7/7` tests across 2 test files)
  - `npm run assets:generate` generated 12 asset families x 4 tiers (min `high/thumbnail` size ratio `31x`, valid PNG headers verified)
  - `npm run db:reset` recreated and seeded `apps/gateway/data/webpulse.sqlite` (72 incidents, 216 steps) in `35.63 ms` (well under `<500 ms` gate)

---

## Entry 4: Work Package 1C - Adaptive HTTP and WebSocket Sync Gateway (:6000)

- **When:** 2026-12-05 00:14 IST
- **Why:** Implement the full Adaptive API and WebSocket Sync Gateway backing WebPulse's media downgrade, structural delta/compact projections, native gzip request/response handling, server-side triage compute (partner to the Local Edge Web Worker), poison-pill-isolated idempotent batch reconciliation (`lww` + `strict 409` + `400` validation), lightweight WS heartbeats/push modes, and out-of-band telemetry/benchmark ingestion.
- **What Changed:**
  - Updated `apps/gateway/src/db/database.ts` with `updateIncident` and `updateIncidentStep` write methods
  - Created `apps/gateway/src/services/mutationProcessor.ts` (`processMutationBatch`) executing each mutation in an isolated SQLite transaction with `idempotencyKey` deduplication (`duplicate_ignored`), schema validation (`400 rejected`), strict optimistic version checks (`409 conflict` with server state snapshot), and field-level Last-Write-Wins merging
  - Created `apps/gateway/src/ws/syncHub.ts` (`SyncHub`) handling `/ws` ping/pong heartbeats, per-client push cadence (`realtime | throttled | paused`), and live telemetry broadcast to `/ws/telemetry` and SSE listeners
  - Created `apps/gateway/src/app.ts` (`buildGatewayApp`) implementing:
    - Incoming `Content-Encoding: gzip` decompression (`preParsing` hook clearing compressed `content-length`) and outgoing `Accept-Encoding: gzip` compression (`onSend` hook)
    - `GET /api/media/:assetId` (4-tier media delivery with `ETag` / `304` and `X-Asset-Bytes`)
    - `GET /api/incidents`, `GET /api/incidents/:id`, and `GET /api/incidents/:id/next-bundle` (`full | compact | delta`, `sinceVersion`, `ETag` / `304`, budgeted prefetch bundle)
    - `POST /api/compute/triage-analytics` (shared deterministic `runTriageCompute` with `computeLocus: 'server'`)
    - `POST /api/mutations/batch` and `PATCH /api/incidents/:id`
    - `POST /api/telemetry/batch`, `GET /api/telemetry/events`, `GET /api/telemetry/stream` (SSE), `GET /ws/telemetry`, `POST /api/benchmarks`, `GET /api/benchmarks`, and `POST /api/admin/reset`
  - Updated `apps/gateway/src/index.ts` to boot `buildGatewayApp` on `127.0.0.1:6000`
  - Created `apps/gateway/src/__tests__/gateway.test.ts` (7 integration tests covering all WP 1C acceptance gates)
- **Verification:**
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`14/14` tests across 3 test files, including gzip round-trip, `>80%` compact+gzip / `>95%` delta payload savings, mixed batch with 10 valid + 1 malformed `400` + 1 conflict `409` + 1 duplicate, server/local compute parity, WS heartbeat/push, telemetry ingest, and admin reset)

---

## Entry 5: Work Package 1D - Deterministic Multi-Pipe Chunk-Level Chaos Proxy (:5000-:5003)

- **When:** 2026-12-05 00:19 IST
- **Why:** Complete Milestone M1 (Foundation and Shaping Verified) by building a genuine chunk-level token-bucket network shaper with three isolated HTTP/WS proxy pipes (`:5001` Naive, `:5002` Reactive, `:5003` Predictive) synchronized to a single Master Trace Clock (`:5000`), reproducing realistic mid-stream bandwidth caps, jitter, and synchronized `ECONNRESET` socket resets without cross-client interference.
- **What Changed:**
  - Created `apps/chaos-proxy/src/prng.ts` (stateless hash-based deterministic PRNG keyed by seed and 250 ms time bucket so all three pipes receive identical stochastic jitter/drop outcomes)
  - Created `apps/chaos-proxy/src/tokenBucket.ts` (`TokenBucketTransform` Node Transform stream performing dynamic chunk-level bytes/sec throttling on both request and response streams plus immediate mid-flight `ECONNRESET` callbacks)
  - Created `apps/chaos-proxy/src/scenarios.ts` defining all 6 canonical 250 ms-indexed scenarios (`tunnel_fade_15s`, `abrupt_blackout_15s`, `subway_flapping`, `congestion_ramp`, `high_packet_loss`, `burst_recovery_1000`), explicitly separating realistic gradual fade (`hasPrecursor: true`) from abrupt zero-warning blackout (`hasPrecursor: false`)
  - Created `apps/chaos-proxy/src/pipeServer.ts` (`ChaosPipeServer`) giving each client tier an isolated `http.Server`, `WebSocketServer`, dedicated `http.Agent`, header-transparent HTTP/WS forwarding, and synchronized `terminateAllInFlight()` blackout socket severing
  - Created `apps/chaos-proxy/src/chaosCluster.ts` (`ChaosCluster`) coordinating the Master Trace Clock, Control Plane API (`GET /health`, `GET /scenarios`, `GET /status`, `POST /run/start`, `POST /run/stop`, `POST /run/reset`, `POST /override`), and live `WS /events` broadcasts
  - Updated `apps/chaos-proxy/src/index.ts` to boot `ChaosCluster` on `:5000`-`:5003`
  - Created `apps/chaos-proxy/src/__tests__/chaosProxy.test.ts` (5 integration tests verifying scenarios, simultaneous 3-pipe `+/-10%` throughput accuracy, `<50 ms` synchronized mid-transfer `ECONNRESET`, cross-pipe isolation, and WebSocket latency/blackout shaping)
- **Verification:**
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`19/19` tests across 4 test files; 512 KB 3-pipe throttle hit `1640 ms` vs `1600 ms` theoretical, synchronized 3-pipe `ECONNRESET` spread `<50 ms`)
  - Milestone M1 (Work Packages `1A`, `1B`, `1C`, `1D`) exit gate verified

---

## Entry 6: Work Packages 2A and 2B - Non-Circular 4G/LTE Dataset Pipeline and Passive Telemetry Collector

- **When:** 2026-12-05 00:41 IST
- **Why:** Complete all non-training work packages of Sub-Plan 2 before pausing ahead of RTX 4050 model training (WP 2C): build a genuine non-circular dataset combining real public Ghent University 4G/LTE mobility logs with stochastic Rayleigh/Markov channel augmentation (strict zero-leakage session splits), and implement the passive-first browser telemetry collector with bit-exact Python-to-TypeScript feature parity.
- **What Changed:**
  - Created `ml/src/features.py` (canonical 11-feature 10-second rolling-window extractor matching `TELEMETRY_FEATURE_NAMES`)
  - Created `ml/src/traces.py` (public Ghent 4G/LTE trace downloader/parser with OS `curl` TLS fallback, M/M/1 queueing latency coupling, stochastic Rayleigh/Markov fading generator with gradual fades, transient false-alarm blips, and abrupt zero-warning blackouts, `[t+5s, t+15s]` horizon labeler, and session-strict stratified train/val/test splitter)
  - Created `ml/scripts/prepare_dataset.py` producing `ml/data/processed/{train,val,test}.csv`, `ml/data/processed/dataset_summary.json`, and 100 real held-out parity windows in `ml/artifacts/feature_parity_vectors.json`
  - Created `packages/shared/src/telemetry.ts` (`computeFeatureVector`, `featureVectorToFloat32Array`, `TelemetryRingBuffer`) and exported it from `packages/shared/src/index.ts`
  - Created `apps/client/src/runtime/telemetryCollector.ts` (`PassiveTelemetryCollector`) prioritizing `PerformanceResourceTiming` and passive fetch tracking, ~24-byte WS heartbeats (`<1 KB/min` idle in `OPTIMAL`), `0` active probes during `CRITICAL_PREEMPT` traffic bursts, hard-loss fast-path detection, and exponential-backoff `HEAD /health` reachability recovery in `OFFLINE_FIRST`
  - Created `packages/shared/src/__tests__/telemetryParity.test.ts` (verifying Python-vs-TypeScript feature parity `< 1e-5` across 100 real held-out windows + cold-start/warmup behavior)
  - Created `apps/client/src/runtime/__tests__/telemetryCollector.test.ts` (verifying `< 1 KB/min` idle probe overhead, `0` probes during `CRITICAL_PREEMPT` bursts, hard-loss detection, and `OFFLINE_FIRST` recovery)
  - Updated `.gitignore` to exclude generated CSV splits (`ml/data/processed/*.csv`)
- **Verification:**
  - `python ml/scripts/prepare_dataset.py` fetched and parsed 40 real Ghent 4G mobility logs + generated 36 stochastic sessions (`21,441` labeled 1 Hz windows across 76 sessions; zero session leakage asserted)
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`24/24` tests across 6 test files, including Python-TS feature parity `< 1e-5` over 100 windows and `< 1 KB/min` passive telemetry overhead)
  - Paused prior to WP 2C (model training) as requested

---

## Entry 7: Work Packages 2C and 2D - 3-Family ML Bakeoff and <20 KB Pure TypeScript Web Worker Predictor

- **When:** 2026-12-05 00:56 IST
- **Why:** Complete Sub-Plan 2 and Milestone M2 (Verified Edge Prediction): train and calibrate three distinct model families (Naive EWMA Heuristic vs. LightGBM vs. Compact MLP) on strictly session-isolated Ghent 4G + stochastic wireless traces, persist auditable held-out evaluation reports, and compile the winning model into a `<20 KB` pure TypeScript Web Worker eliminating `onnxruntime-web` WASM bundle bloat while maintaining `< 1e-5` Python-to-TypeScript numeric parity.
- **What Changed:**
  - Created isolated Python virtual environment `ml/.venv` (gitignored) with `numpy-2.5.5`, `scikit-learn-1.9.1`, and `lightgbm-4.7.0`
  - Created `ml/train_and_eval.py` comparing Naive EWMA / Static Threshold vs. LightGBM (28 trees, depth 4) vs. Compact MLP (24-12-1, 601 params) with Platt calibration and threshold tuning strictly on `val.csv` and single-pass evaluation on held-out `test.csv`
  - Generated auditable ML artifacts:
    - `ml/artifacts/model_eval_report.json` and `ml/artifacts/model_eval_report.md`
    - `ml/artifacts/winning_model.json` (Compact MLP selected on validation PR-AUC `0.5408` / F1 `0.5447`)
    - `ml/artifacts/parity_vectors.json` (500 held-out test vectors with Python reference probabilities)
  - Created `ml/scripts/export_ts_model.py` supporting both LightGBM flat tree walker and Compact MLP typed-array export with hard `< 20 KB` gzipped / `< 40 KB` uncompressed assertions
  - Generated `apps/client/src/workers/predictorModel.generated.ts` (`10.45 KB` uncompressed, `4.66 KB` gzipped, zero WASM/ONNX dependencies, includes live `topDrivers` explainability)
  - Created `apps/client/src/workers/predictor.worker.ts` (dedicated off-main-thread inference Web Worker)
  - Created `apps/client/src/runtime/predictorClient.ts` (`EdgePredictorClient` async main-thread bridge with Node/Vitest synchronous fallback)
  - Created `apps/client/src/workers/__tests__/predictor.test.ts` (verifying `< 20 KB` budget, zero WASM imports, 500-vector Python-TS numeric parity `< 1e-5`, `< 1 ms` p99 latency, and calm vs. fading link discrimination)
- **Verification:**
  - Held-out test metrics (`3,579` rows): Naive EWMA F1 `0.0236` / PR-AUC `0.2887` vs. LightGBM F1 `0.4076` / PR-AUC `0.4007` (FPR `3.17%`, median lead `5.0s`) vs. Compact MLP F1 `0.4054` / ROC-AUC `0.8337` (Recall `47.77%`, median lead `6.0s`, mean lead `7.23s`)
  - Exported TS predictor size: `4.66 KB` gzipped (`10.45 KB` uncompressed)
  - `npm run typecheck` passed across all 6 workspaces
  - `npm test` passed (`27/27` tests across 7 test files; 500-vector parity `< 1e-5`, p99 `< 1 ms`)
  - `npm run build --workspace=@webpulse/client` succeeded cleanly in `535 ms`
  - Milestone M2 (Work Packages `2A`, `2B`, `2C`, `2D`) exit gate verified

---

## Entry 8: Sub-Plan 3 (Work Packages 3A-3E) - Complete 7-Lever Adaptive Client Runtime

- **When:** 2026-12-05 13:56 IST
- **Why:** Complete Milestone M3 (Full 7-Lever Runtime Complete) by building the browser-side predictive control plane covering every `SNH-WD-04` requirement: Hysteresis FSM with anti-flapping dwell timers and abrupt-blackout fast path, Service Worker + Cache Storage protecting offline reloads, byte-budgeted prefetcher with foreground `AbortController` preemption and `priority: 'low'`, native `CompressionStream('gzip')` + structural delta transport, graduated sync frequency (`2s -> 10s -> paused -> token-bucket drain`), IndexedDB WAL + Dead-Letter Queue for poison-pill isolation, and the Server-to-Local-Edge Compute Web Worker switcher.
- **What Changed:**
  - Created `apps/client/src/runtime/fsm.ts` (WP 3A: 5-state `HysteresisAdaptationFsm`, full 7-lever `getPolicyForState` matrix, consecutive escalation ticks, 5s/6s de-escalation dwell timers, and `reportHardConnectivityLoss` fast path)
  - Created `apps/client/public/sw.js` and `apps/client/src/runtime/serviceWorkerBridge.ts` (WP 3B: isolated `webpulse-shell-v1`, `webpulse-prefetch-v1` with 15 MB LRU cap, and `webpulse-media-v1` caches; FSM `postMessage` cache-first switching; registers only on `reactive` and `predictive` tiers)
  - Created `apps/client/src/runtime/transport.ts` and `apps/client/src/runtime/prefetcher.ts` (WP 3C: native `CompressionStream('gzip')` request compression, `computeMinimalFieldDelta`, `ETag`/`304`, `priority: 'low'` background fetches, strict `250 KB` prefetch budget for compact JSON + thumbnails only, and `<5 ms` foreground `AbortController` preemption)
  - Created `apps/client/src/storage/idbStore.ts` and `apps/client/src/runtime/syncEngine.ts` (WP 3D: `IndexedDbClientStore` and `MemoryClientStore` with `incidents_cache`, `mutation_wal`, and `dead_letter_queue`; graduated `2s`/`10s`/paused/token-bucket drain; non-blocking `400`/`409` DLQ isolation plus `discardConflict` and `rebaseAndRetryConflict` actions)
  - Created `apps/client/src/workers/compute.worker.ts` and `apps/client/src/runtime/computeRouter.ts` (WP 3E: off-main-thread Local Edge Compute Web Worker running shared `runTriageCompute` with automatic `CRITICAL_PREEMPT`/`OFFLINE_FIRST` routing and `800 ms` server-timeout failover)
  - Created tests:
    - `apps/client/src/runtime/__tests__/fsm.test.ts` (4 tests)
    - `apps/client/src/runtime/__tests__/prefetchAndTransport.test.ts` (3 tests)
    - `apps/gateway/src/__tests__/clientSyncIntegration.test.ts` (2 live integration tests against the Fastify SQLite Gateway)
- **Verification:**
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`36/36` tests across 10 test files):
    - Real `<20 KB` ML model + FSM predicts `tunnel_fade_15s` `>= 5s` before blackout; abrupt blackout switches in `<1s`; 60s `subway_flapping` stays bounded (`<= 4` transitions)
    - Foreground preemption cancels in-flight prefetch in `<5 ms`; `CompressionStream('gzip')` + delta patches cut wire bytes `>65%`
    - 1,000 offline mutations drained in `482 ms` via gzip batches (998 applied, #3 `409` and #17 `400` isolated in DLQ, rebase/discard and duplicate `duplicate_ignored` verified)
    - Server vs. Local Edge Compute verified bit-identical with `<20 ms` local execution and timeout failover
  - `npm run build --workspace=@webpulse/client` succeeded cleanly in `764 ms`
  - Milestone M3 (Work Packages `3A`-`3E`) exit gate verified

---

## Entry 9: Sub-Plan 4 (Work Packages 4A-4C) - Field Incident Workspace UI, 3-Tier Runtime Orchestrator, and Observability Race Console

- **When:** 2026-12-05 14:42 IST
- **Why:** Complete Milestone M4 (3-Tier Live Workspace and Console) by wiring the Sub-Plan 2 and 3 runtime modules into a unified tier-aware orchestrator (`naive`, `reactive`, `predictive`), building the interactive Field Incident and Asset Triage Workspace UI with live 7-lever adaptation telemetry HUD and conflict inspector, and creating the Observability and Split-Screen Race Console (`:4000`) hosting isolated client origins (`:4001`, `:4002`, `:4003`) with synchronized real-time charts and benchmark export.
- **What Changed:**
  - Updated `apps/client/src/runtime/syncEngine.ts` (added `alwaysFullProjection` option for `naive` tier and `queueOnly` option for offline burst injection)
  - Updated `apps/client/src/runtime/transport.ts` (added `fetchIncidentDetail` foreground fetch helper)
  - Updated `apps/client/src/runtime/telemetryCollector.ts` (added `rescheduleOfflineProbe` helper to support two-probe `OFFLINE_FIRST -> RECONCILING` recovery)
  - Created `apps/client/src/runtime/webpulseRuntime.ts` and `apps/client/src/runtime/runtimeEnv.ts` (`WebPulseRuntime` orchestrating telemetry, `<20 KB` predictor, Hysteresis FSM, budgeted prefetch, graduated sync, WAL+DLQ, compute router, Service Worker, out-of-band telemetry reporting, `postMessage` console hooks, and `window.__WEBPULSE_HARNESS__`)
  - Created `apps/client/src/state/RuntimeContext.tsx` (`RuntimeProvider`, `useRuntime`, `useSnapshot` backed by `useSyncExternalStore`)
  - Created Field Incident Workspace UI components in `apps/client/src/components/`:
    - `Hud.tsx` (tier badge, FSM state pill, `P(degrade 5-15s)` meter + top drivers, `Compute: Server / Local Edge` badge, sync cadence, media tier, gzip+delta savings, prefetch budget, SW status, WAL/DLQ/lost counter)
    - `AdaptiveMedia.tsx` (tiered site media viewer with graceful `text-only` fallback)
    - `IncidentList.tsx` (priority-ranked queue)
    - `IncidentDetail.tsx` (site media, multi-step triage checklist, field editor with strict `409` lock toggle)
    - `AnalyticsPanel.tsx` (debounced search, sector/severity filters, priority weight sliders, live bar charts, Server vs. Local Edge badge)
    - `DlqDialog.tsx` (native modal `<dialog>` with `showModal()`, `closedby="any"` + fallback, Accept Server State & Rebase and Retry controls)
  - Updated `apps/client/src/App.tsx` and `apps/client/src/index.css` (native modal `<dialog>` scroll containment CSS)
  - Created Observability and Race Console (`apps/console/src/`):
    - `useLiveData.ts` (live Chaos Control `:5000/events` WS, Gateway `:6000/ws/telemetry` WS, and iframe `postMessage` status hooks)
    - `LineChart.tsx` (lightweight SVG charts with log-scale bandwidth, threshold lines, and FSM transition markers)
    - `BenchmarkViewer.tsx` (SQLite benchmark run table with JSON and Markdown downloads)
    - `App.tsx` (scenario selector, synchronized 2-way/3-way split-screen iframes across `:4001`/`:4002`/`:4003`, 1,000-mutation burst injector, ground-truth vs. prediction charts with live warning lead time, and 3-tier comparison cards)
  - Created `apps/gateway/src/__tests__/threeTierRuntime.test.ts` (live 3-tier integration test against real SQLite Gateway and multi-pipe ChaosCluster)
- **Verification:**
  - `npm run typecheck` passed across all 6 TypeScript workspaces
  - `npm test` passed (`37/37` tests across 11 test files, verifying Naive fails/loses edits on blackout, Reactive queues writes but fails server-only compute and uncached steps, and WebPulse Predictive sustains `Compute: Local Edge` `<50 ms`, local open, and 0 lost mutations)
  - `npm run build --workspace=@webpulse/client` succeeded (`predictor.worker` `8.07 kB`, `compute.worker` `2.22 kB`, zero WASM)
  - `npm run build --workspace=@webpulse/console` succeeded cleanly (`558 ms`)
  - Milestone M4 (Work Packages `4A`-`4C`) exit gate verified

---

## Entry 10: Sub-Plan 5 (Work Packages 5A-5D) - 3-Way Chaos Benchmarks, 6-Gate Hardening, Docker Packaging, and Final Documentation

- **When:** 2026-12-05 14:49 IST
- **Why:** Complete Milestones M5 and M6 (all remaining project work packages): prove every claim with an automated 3-way Chaos Benchmark Suite across all 6 scenarios (Naive Baseline vs. Reactive PWA vs. WebPulse Predictive), automate all 6 fault-injection and bundle-hygiene hardening gates, provide clean one-command Docker Compose packaging without Postgres/Redis bloat, and deliver an engineering-grade `README.md` and 3-minute live walkthrough script backed exclusively by frozen measured outputs.
- **What Changed:**
  - Created `benchmarks/src/runSuite.ts` and updated `benchmarks/src/index.ts` (WP 5A: automated 3-way runner executing all 6 scenarios over real SQLite Gateway and multi-pipe ChaosCluster, persisting runs into SQLite `benchmark_runs` and writing `artifacts/benchmarks/latest.json`, `latest.jsonl`, and `REPORT.md`)
  - Created `benchmarks/src/verifyChaos.ts` (WP 5B: 6-gate hardening audit verifying 1,000-mutation burst + 409/400 poison-pill DLQ + 26/26 duplicate replay idempotency, `<10 ms` foreground prefetch preemption, Service Worker offline reload cache buckets, `<1s` abrupt blackout fast-path + Local Edge compute, 60s subway flapping anti-oscillation, and zero-WASM `<20 KB` predictor worker bundle hygiene)
  - Added `benchmark:all` and `verify:chaos` scripts to `package.json` and `benchmarks/package.json`
  - Updated `apps/gateway/src/index.ts`, `apps/chaos-proxy/src/pipeServer.ts`, and `apps/chaos-proxy/src/chaosCluster.ts` to support `HOST` and `GATEWAY_HOST` environment variables for container networking while preserving `127.0.0.1` localhost defaults
  - Created `.dockerignore`, multi-stage `Dockerfile` (`node:24-alpine` with built-in `node:sqlite`), and `docker-compose.yml` (WP 5C: `gateway`, `chaos-proxy`, isolated `client-naive` `:4001`, `client-reactive` `:4002`, `client-predictive` `:4003`, and `console` `:4000` with `/health` healthchecks)
  - Created `README.md` and `docs/DEMO_SCRIPT.md` (WP 5D: complete 7-lever table, architecture diagram, honest gradual-fade vs. abrupt-blackout scope note, frozen ML bakeoff table, frozen 3-way benchmark results table, 6-gate hardening summary, startup/reproduction commands, and 3-minute live walkthrough script)
- **Verification:**
  - `docker compose config -q` passed cleanly
  - `npm run typecheck` passed across all 6 workspaces
  - `npm test` passed (`37/37` tests across 11 test files)
  - `npm run verify:chaos` passed (`6/6` hardening gates: 998 applied + 2 DLQ + 26/26 duplicates ignored, `0.15 ms` abort preemption, `0.29 ms` abrupt offline switch, `1` bounded flapping transition, `0` WASM/ONNX assets, `predictor.worker` = `7.88 KB` / `3.89 KB` gzip)
  - `npm run benchmark:all` completed all 6 scenarios (`WebPulse = 100.0%` workflow continuity across all 6 scenarios, `71.5%`-`96.4%` wire savings vs. Naive, `0.0%` mutation loss, `0.0%` duplicates, `2` poison pills cleanly isolated in DLQ during `burst_recovery_1000`)
  - Milestones M5 and M6 exit gates verified
