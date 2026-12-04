# Sub-Plan 1 — Deterministic Chaos Proxy, Adaptive Gateway & SQLite Storage

> **Parent Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md)  
> **Work Packages:** `1A`, `1B`, `1C`, `1D`  
> **Primary Objective:** Deliver the monorepo foundation, SQLite persistence layer, Adaptive API & WebSocket Sync Gateway, and the deterministic chunk-level Multi-Pipe Network Chaos Proxy—all running natively on localhost without database/container overhead.

---

## Work Package 1A — Monorepo Scaffold, Shared Contracts & Localhost Scripts

### Work To Be Done
1. **Initialize workspace layout:**
   - `packages/shared/` — TypeScript types, FSM enums, HTTP header constants, fixed-order ML feature vector schema, conflict/DLQ types, and trace frame definitions.
   - `apps/gateway/` — Adaptive HTTP + WebSocket Gateway & SQLite data layer (Node.js + TypeScript, `fastify` + `@fastify/websocket` + Node 24 built-in `node:sqlite`).
   - `apps/chaos-proxy/` — Deterministic Multi-Pipe Chaos Proxy (Node.js + TypeScript raw `http` / `net` / `ws` proxy with chunk-level stream throttling).
   - `apps/client/` — Field Incident Workspace (Vite + React + TypeScript) buildable/servable under 3 isolated origin ports (`4001`, `4002`, `4003`) via `VITE_CLIENT_TIER` and `VITE_PROXY_URL`.
   - `apps/console/` — Observability & Split-Screen Race Console (`4000`).
   - `ml/` — Python RTX 4050 dataset preparation, model bakeoff, and pure-TS weight exporter.
   - `benchmarks/` — Automated 3-way Chaos Benchmark Suite & report generators.
2. **Freeze cross-component contracts in `packages/shared/`:**
   - Export strict schemas for `Incident`, `IncidentPatch`, `MutationEnvelope`, `BatchSyncResponse`, `TelemetryFeatureVector`, `FsmState`, `TraceScenario`, and `BenchmarkReport`.
3. **Add native root orchestration scripts (`package.json`):**
   - `dev:gateway`, `dev:chaos`, `dev:clients` (launches `4001`, `4002`, `4003` simultaneously), `dev:console`, and `dev:all` (no Docker dependency for development).

### Deliverable & Acceptance Gate
- Single install and TypeScript build (`npm run typecheck`) succeeds cleanly across all workspaces.
- Shared types are importable from `gateway`, `chaos-proxy`, `client`, `console`, and `benchmarks`.

---

## Work Package 1B — SQLite Data Layer & Incident Domain Seed

### Work To Be Done
1. **Replace PostgreSQL/Timescale & Redis with embedded SQLite (Node 24 built-in `node:sqlite`, WAL mode enabled):**
   - Zero external services, zero migration friction, deterministic reset between benchmark runs.
2. **Define tables (`apps/gateway/src/db/schema.sql`):**
   - `incidents`: `id`, `title`, `sector`, `severity`, `status`, `assignee`, `notes`, `latitude`, `longitude`, `media_asset_id`, `version` (monotonic integer), `field_timestamps_json` (per-field LWW timestamps), `updated_at`.
   - `incident_steps`: multi-step triage checklist items linked to `incident_id` (gives concrete "next-step workflow state" for proactive prefetching).
   - `applied_mutations`: `idempotency_key` (PRIMARY KEY), `client_id`, `causal_seq`, `incident_id`, `status` (`applied | conflict | rejected`), `result_json`, `applied_at`.
   - `telemetry_events`: `id`, `run_id`, `client_tier`, `ts_ms`, `fsm_state`, `p_degrade`, `rtt_ms`, `jitter_ms`, `throughput_kbps`, `compute_locus`, `sync_interval_ms`, `wal_depth`, `dlq_depth`, `bytes_tx`, `bytes_rx`.
   - `benchmark_runs`: `run_id`, `scenario`, `started_at`, `completed_at`, `summary_json`.
3. **Generate deterministic domain seed & tiered media assets:**
   - Seed 60–100 realistic Field Incident records across sectors (power grid, telecom tower, water main, bridge inspection) with multi-step triage checklists.
   - Pre-generate 4 static asset tiers per incident image in `apps/gateway/assets/` so media downgrade savings are real and verifiable on the wire:
     - `high` (~800 KB–1.5 MB JPEG/PNG)
     - `medium` (~150–250 KB WebP/JPEG)
     - `thumbnail` (~15–30 KB low-res WebP/JPEG)
     - `text-only` (<500 B JSON metadata + dominant color/caption placeholder)
4. **Add JSONL export helper:**
   - Stream telemetry and benchmark run outputs to `artifacts/runs/<run_id>.jsonl` for offline auditing and chart reproduction.

### Deliverable & Acceptance Gate
- `npm run db:reset` recreates a clean seeded SQLite file in `<500 ms`.
- All 4 asset tiers exist on disk with verified size ratios (`high > 30x thumbnail`).

---

## Work Package 1C — Adaptive HTTP & WebSocket Sync Gateway (`:6000`)

### Work To Be Done
1. **Tiered Media & Resource Delivery (`GET /api/media/:assetId`):**
   - Reads `X-WebPulse-Media-Tier` (or `?tier=` query param): serves `high`, `medium`, `thumbnail`, or `text-only` with accurate `Content-Type`, `ETag`, `Cache-Control`, and `X-Asset-Bytes` headers.
2. **Adaptive API Projection, Delta Sync & Compression:**
   - Support `Content-Encoding: gzip` on **incoming** `POST`/`PATCH` bodies (decompressing native browser `CompressionStream('gzip')` payloads) AND on **outgoing** responses (`Accept-Encoding: gzip`).
   - `GET /api/incidents`: supports `X-WebPulse-Projection`:
     - `full`: complete incident objects including notes, history, and high-res metadata.
     - `compact`: strips heavy fields (`notes`, `auditLog`, `fullMediaMeta`) for degraded links.
     - `delta` (`?sinceVersion=<v>`): returns only changed incident fields since `sinceVersion` + `ETag` (`304 Not Modified` when unchanged).
   - `GET /api/incidents/:id/next-bundle`: compact, byte-bounded payload containing the incident's next triage step JSON + `thumbnail` reference (explicit target for WebPulse's budgeted prefetcher).
3. **Server-Side Compute Endpoints (Partner to Local Edge Worker in Sub-Plan 3):**
   - `POST /api/compute/triage-analytics`: accepts filter/search query + priority weight parameters, runs deterministic full-text search, incident risk/priority scoring, and sector/severity chart aggregation on the server, returning `{ results, chartBuckets, computeLocus: 'server', computeMs }`.
   - Uses the exact same scoring formula shared in `packages/shared/` so Server Compute and Local Edge Web Worker Compute produce identical outputs.
4. **Idempotent Batch Mutation & Conflict Handling (`POST /api/mutations/batch`):**
   - Accepts an array of `MutationEnvelope` objects (`idempotencyKey`, `clientId`, `causalSeq`, `incidentId`, `baseVersion`, `fieldPatches`, `clientTimestamp`, `conflictMode`).
   - For each mutation in the batch (processed independently—never aborting the whole batch on one bad item):
     - If `idempotencyKey` already exists in `applied_mutations`: return cached `duplicate_ignored` result (0% duplicates).
     - Validate schema: malformed payload returns per-item `400 rejected` (routed to client DLQ without blocking subsequent items).
     - Check version / conflict rule:
       - Default mode (`lww`): field-level Last-Write-Wins comparing `clientTimestamp` vs. per-field `field_timestamps_json`; returns `applied` + merged server record.
       - Strict/optimistic lock mode (`strict` on sensitive fields like `status` transition or forced chaos conflict): if `baseVersion < currentVersion`, returns per-item `409 conflict` with `{ serverState, clientPatch, conflictingFields }` so client moves it to DLQ/Conflict UI while continuing to drain the rest of the queue.
5. **Lightweight WebSocket Sync & Heartbeat Channel (`ws://localhost:6000/ws`):**
   - Responds to client `{ type: 'ping', seq, clientTs }` immediately with `{ type: 'pong', seq, clientTs, serverTs }` (enables passive-first heartbeat skew telemetry without heavy polling).
   - Pushes compact state-change notifications only according to client-requested cadence mode (`realtime | throttled | paused`).
6. **Observability & Telemetry Ingest (`POST /api/telemetry/batch`, `GET /api/telemetry/stream`):**
   - Stores batched client telemetry (written out-of-band or via dedicated console channel so telemetry reporting never interferes with benchmarked data pipes) and exposes SSE/WS live feed for the Observability Console.

### Deliverable & Acceptance Gate
- Unit & integration tests pass for:
  - Gzip request decompression + gzip response compression.
  - `full` vs. `compact` vs. `delta` payload size reduction verified (`>60%` smaller in `delta`/`compact`).
  - Batch containing 10 valid mutations + 1 malformed (`400`) + 1 version conflict (`409`) + 1 duplicate `idempotencyKey` returns exact per-item statuses without halting valid items.
  - Server compute endpoint returns deterministic scores/aggregations matching `packages/shared/` reference implementation.

---

## Work Package 1D — Deterministic Multi-Pipe Network Chaos Proxy (`:5000`–`:5003`)

### Work To Be Done
1. **Master Trace Clock & Control API (`:5000`):**
   - `GET /scenarios` — lists built-in deterministic traces.
   - `POST /run/start` — resets clock to `t = 0`, loads scenario, and starts broadcasting active link profile frames (every `250 ms`) simultaneously to Pipes `5001`, `5002`, and `5003`.
   - `POST /run/stop` / `POST /run/reset` — returns all pipes to `OPTIMAL` passthrough.
   - `GET /status` & `ws://localhost:5000/events` — streams current `t_ms`, active scenario, ground-truth link profile (`bandwidth_kbps`, `latency_ms`, `jitter_ms`, `drop_rate`), and per-pipe byte/connection counters to the Console (`4000`).
2. **Three Isolated Data Pipes (`:5001` → Naive, `:5002` → Reactive, `:5003` → WebPulse):**
   - Each pipe is an independent HTTP + WebSocket reverse proxy forwarding to Gateway (`:6000`), ensuring **zero shared TCP pools, zero shared queues, and zero cross-client interference**.
   - Every pipe enforces the *exact same* trace parameters at every millisecond `t_ms` (seeded PRNG per `t_ms` bucket so stochastic drops/jitter are identical across all three pipes).
3. **Real Chunk-Level Token-Bucket Stream Throttling (No `setTimeout` Faking):**
   - Implement a `TokenBucketTransform` Node.js `Transform` stream applied to **both** upstream request streams and downstream response streams (as well as WebSocket frames):
     - Refills tokens at `bandwidth_kbps * 1024 / 8` bytes/sec in fine slices (`20–50 ms` ticks).
     - Slices large buffers into small chunks (e.g., `1–4 KB`) so mid-stream image downloads genuinely stall when bandwidth drops mid-transfer.
   - **Latency + Jitter Injection:** Applies deterministic base latency + bounded seeded jitter before header/frame flush.
   - **Mid-Flight Socket Resets (`ECONNRESET`) & Drops:** When `bandwidth_kbps === 0` or seeded `reset_probability` triggers, forcefully `socket.destroy()` mid-stream to reproduce real TCP resets and incomplete bodies.
   - **CORS & Header Transparency:** Preserves all `X-WebPulse-*`, `Content-Encoding`, `ETag`, and `Idempotency-Key` headers cleanly for each client's origin (`4001`, `4002`, `4003`).
4. **Canonical Deterministic Trace Scenarios (`apps/chaos-proxy/scenarios/`):**
   - `tunnel_fade_15s`: 10s optimal (20 Mbps, 20 ms RTT) → **10s realistic physical fade** (rising RTT 20→450 ms, jitter spikes, bandwidth collapsing 20 Mbps → 120 kbps) → **15s total blackout** (0 kbps, socket resets) → 15s ramp recovery. *(Tests proactive prediction + pre-blackout prefetch.)*
   - `abrupt_blackout_15s`: 15s optimal → **instant step-drop to 0 kbps** for 15s (zero precursor) → recovery. *(Explicitly tests instant offline fallback & honest physics boundary.)*
   - `subway_flapping`: Repeated 6–10s oscillations between good 4G and severe degradation (80 kbps, 600 ms RTT, 15% reset) to stress-test Hysteresis FSM anti-flapping.
   - `congestion_ramp`: Gradual 30s bandwidth collapse (15 Mbps → 64 kbps) + sustained 350 ms RTT + 120 ms jitter. *(Tests media downgrade, gzip+delta, sync scaling, and local compute switch.)*
   - `high_packet_loss`: Sustained 15% mid-flight resets + elevated jitter on 500 kbps link. *(Tests idempotent retries & WAL durability.)*
   - `burst_recovery_1000`: Extended offline window while client queues 1,000 mutations (including injected poison-pill `409`/`400`), followed by constrained 400 kbps recovery window. *(Tests token-bucket WAL drain + DLQ isolation.)*

### Deliverable & Acceptance Gate
- Automated proxy verification script downloads a 1 MB asset through Pipes `5001`, `5002`, and `5003` simultaneously under `congestion_ramp` and `tunnel_fade_15s`:
  - Measured throughput matches target `bandwidth_kbps` within `±10%`.
  - Mid-transfer `tunnel_fade_15s` blackout terminates in-flight sockets with `ECONNRESET` across all 3 pipes within `<50 ms` of the same clock tick.
  - Pipes do not block or starve each other when one client floods requests.
