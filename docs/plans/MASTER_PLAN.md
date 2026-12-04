# WebPulse (`SNH-WD-04`) — Master Engineering Plan

> **Scope:** Work-driven master blueprint and dependency roadmap for **WebPulse**, a predictive, self-reconfiguring web application that anticipates short-term connectivity degradation (5–15s horizon) and proactively restructures its runtime behavior across all 7 required adaptation levers.  
> **Reference Inputs:** Problem Statement (`SNH-WD-04`), Initial Architecture (`../ARCHITECTURE_AND_PLAN.md`), and Technical Critique (`../../new plan.md`).

---

## 1. System Thesis & Scope Boundary

Conventional web apps are **reactive**: they detect degraded links only after requests stall, TCP retransmissions pile up, or `navigator.onLine` drops to `false`. Even standard **Reactive PWAs** only recover *after* failure—missing the pre-blackout window to prefetch upcoming workflow state or switch compute/sync modes cleanly.

**WebPulse** closes this gap with a closed-loop predictive runtime:
1. **Passive-First Network Telemetry:** Captures real transfer metrics via `PerformanceResourceTiming` plus lightweight WebSocket heartbeat skew (1–2s), throttling down probes during critical degradation to avoid self-inflicted congestion.
2. **Zero-Bloat Edge ML Prediction:** A lightweight model trained offline on an RTX 4050 (validated on held-out real/stochastic wireless traces) and compiled into a **<20 KB pure TypeScript forward pass** inside a dedicated Web Worker—predicting $P(\text{degradation in } [5\text{s}, 15\text{s}])$ with sub-millisecond latency and zero WASM bundle bloat.
3. **Hysteresis Adaptation FSM:** Proactively reconfigures all **7 `SNH-WD-04` adaptation levers** across 5 states (`OPTIMAL` → `DEGRADING_WARNING` → `CRITICAL_PREEMPT` → `OFFLINE_FIRST` → `RECONCILING`).
4. **Honest Physics Boundary:**
   - **Gradual degradation** (rising RTT, jitter spikes, collapsing throughput slope over 6–12s—e.g., entering a tunnel or cell-edge congestion) is **predicted proactively** before connectivity fails.
   - **Abrupt zero-warning blackouts** (instantaneous link severing with zero precursor signal) cannot be predicted causally and are **absorbed via instant offline-first fallback** (Service Worker cache + IndexedDB WAL + Local Web Worker compute).
5. **Isolated 3-Way Proof:** A deterministic, chunk-level **Network Chaos Proxy** drives identical, clock-synchronized degradation traces across three isolated client origins—**Naive Baseline**, **Reactive PWA**, and **WebPulse Predictive**—isolating the exact measurable gain of *prediction* over standard offline caching.

---

## 2. Complete `SNH-WD-04` Requirements Coverage Matrix

Every adaptation lever and expected output from `SNH-WD-04` maps directly to a concrete engineering deliverable:

| `SNH-WD-04` Requirement | Concrete Implementation in WebPulse | Primary Sub-Plan |
| :--- | :--- | :--- |
| **1. Resource loading** | Budgeted speculative prefetch of next-step workflow JSON + low-res thumbnails during `DEGRADING_WARNING`; strict byte cap + `AbortController` immediate preemption on foreground user actions or `CRITICAL_PREEMPT`. | [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **2. API calls** | Request priority scheduler (foreground > critical writes > background), non-critical request queuing, structural payload reduction (field stripping + ETag/version delta patches), and batch replay on recovery. | [Sub-Plan 1](./01_CHAOS_PROXY_AND_BACKEND.md), [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **3. Synchronization frequency** | Explicit graduated frequency scaling across FSM states: `2s` (`OPTIMAL`) → `10s` (`DEGRADING_WARNING`) → `paused / local-only` (`CRITICAL_PREEMPT`, `OFFLINE_FIRST`) → token-bucket batch drain (`RECONCILING`). | [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **4. Media quality** | Server-side multi-tier asset variants (`high` → `medium` → `thumbnail` → `text-only` metadata placeholder) negotiated via `X-WebPulse-Media-Tier` and proactive client tier downgrades. | [Sub-Plan 1](./01_CHAOS_PROXY_AND_BACKEND.md), [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **5. Data compression** | Native browser `CompressionStream('gzip')` for outgoing mutation batches + server `gzip` response compression + structural JSON delta patches and non-essential field stripping (zero WASM overhead). | [Sub-Plan 1](./01_CHAOS_PROXY_AND_BACKEND.md), [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **6. Caching** | **Service Worker + Cache Storage** (app shell, static bundles, route navigation fallback, prefetched assets—eliminating browser offline screens on refresh) + **IndexedDB** (domain read cache + persistent Write-Ahead Log & Dead-Letter Queue). | [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md) |
| **7. Computation location** | Dual-mode execution engine for incident search, priority risk scoring, and analytics chart aggregation: runs on the **API Server** in `OPTIMAL`/`DEGRADING_WARNING` and seamlessly switches to a **Local Edge Web Worker** over cached/prefetched data in `CRITICAL_PREEMPT`/`OFFLINE_FIRST`, with a live `Compute: Server → Local Edge` indicator. | [Sub-Plan 1](./01_CHAOS_PROXY_AND_BACKEND.md), [Sub-Plan 3](./03_ADAPTIVE_CLIENT_RUNTIME.md), [Sub-Plan 4](./04_WORKSPACE_UI_AND_THREE_TIER_CLIENTS.md) |

---

## 3. Architectural Corrections Resolved from Critique

All design flaws identified during architectural review are locked into this plan as hard engineering constraints:

| Previous Gap / Risk | Locked Engineering Decision |
| :--- | :--- |
| PostgreSQL/Timescale + Redis + early Docker overhead | **SQLite** (single embedded file + JSONL trace/benchmark artifacts) locally; develop and verify natively on localhost first, package with `docker-compose.yml` only as a final delivery step. |
| Missing Computation Location lever | Concrete **Server ↔ Local Edge Web Worker** compute switch for search, priority scoring, and aggregation with visible UI badge and latency telemetry. |
| IndexedDB outbox without Service Worker | Full **Service Worker + Cache Storage** layer protecting app shell, routes, and prefetched assets during full offline reload/navigation. |
| Binary sync pause instead of adaptive frequency | Graduated sync cadence: `2s` → `10s` → `paused` → token-bucket drain. |
| Client-side Zstd WASM bloat | Native browser **`CompressionStream('gzip')`** + JSON delta patches + field stripping. |
| Self-inflicted congestion from sub-second active probes | **Passive telemetry first** (`PerformanceResourceTiming` + 1–2s WS heartbeat skew) with automatic probe backoff in `CRITICAL_PREEMPT`. |
| Unbounded prefetching starving foreground traffic | **Byte-budgeted prefetch** (next-step JSON + low-res thumbnails only) with **`AbortController` preemption** on foreground action or `CRITICAL_PREEMPT`. |
| Split-screen clients sharing one origin/TCP pool/SW scope | **Three isolated origins/ports** (`4001`, `4002`, `4003`) routed through **three isolated Chaos Proxy pipes** (`5001`, `5002`, `5003`) locked to one synchronized trace clock. |
| Multi-MB `onnxruntime-web` WASM download | Train LightGBM / compact 1D-CNN on RTX 4050; export weights to a **<20 KB pure TypeScript Web Worker** forward pass. |
| Circular synthetic ML training/evaluation | Train on **real-world open wireless/LTE traces + stochastic Markov/fading channel models**; evaluate on strictly held-out unseen noise/ramp profiles. |
| Instant step-function blackout treated as predictable | Separate **Tunnel Fade (8–12s physical precursor)** from **Abrupt Zero-Warning Blackout (instant offline fallback)** in traces, benchmarks, and docs. |
| Missing Reactive PWA middle benchmark tier | Implement and benchmark all 3 tiers: **Naive Baseline** vs. **Reactive PWA** vs. **WebPulse Predictive**. |
| FIFO outbox halted by `400`/`409` poison pills | Field-level LWW / version checks + **Dead-Letter / Conflict Queue (DLQ)** so rejected mutations never stall draining of subsequent items. |
| `setTimeout` latency faking in Chaos Proxy | **Chunk-level token-bucket stream throttling** (bytes/sec on request & response streams) + jitter + mid-flight `ECONNRESET` socket resets. |

---

## 4. Updated System Architecture & Port Topology

```mermaid
flowchart TB
    subgraph Clients["Isolated Browser Origins (Zero Shared TCP Pool or SW Scope)"]
        C1["Tier 1: Naive Baseline\nhttp://localhost:4001\n(No SW, No ML, Server Compute)"]
        C2["Tier 2: Reactive PWA\nhttp://localhost:4002\n(SW Cache + Retry Outbox, No Prediction)"]
        C3["Tier 3: WebPulse Predictive\nhttp://localhost:4003\n(SW + Passive Probe + <20KB ML Worker\n+ Hysteresis FSM + Local Compute Worker\n+ Budgeted Prefetch + WAL/DLQ)"]
        DASH["Observability & Race Console\nhttp://localhost:4000\n(Split-Screen Host + Live Telemetry + Reports)"]
    end

    subgraph Chaos["Deterministic Network Chaos Proxy (Single Master Trace Clock)"]
        CLK["Master Trace Clock & Scenario Controller\nhttp://localhost:5000 (Control API)"]
        P1["Pipe 1 (:5001)\nToken-Bucket + Jitter + ECONNRESET"]
        P2["Pipe 2 (:5002)\nToken-Bucket + Jitter + ECONNRESET"]
        P3["Pipe 3 (:5003)\nToken-Bucket + Jitter + ECONNRESET"]
        CLK --> P1
        CLK --> P2
        CLK --> P3
    end

    subgraph Backend["Adaptive Backend & Persistence (Localhost Native)"]
        API["Adaptive API & WS Sync Gateway (:6000)\n- Tiered Media (high/med/thumb/text)\n- Delta Patches + Gzip + Field Stripping\n- Server Compute (Search/Score/Aggregate)\n- Idempotent Batch Sync + LWW/409 Conflict"]
        DB["SQLite Database + JSONL Artifacts\n(Incidents, Mutations, Telemetry, Benchmarks)"]
        BENCH["Automated 3-Way Benchmark Runner"]
        API <--> DB
        BENCH --> CLK
        BENCH <--> API
        BENCH --> DB
    end

    C1 <-->|"HTTP / WS"| P1
    C2 <-->|"HTTP / WS"| P2
    C3 <-->|"HTTP / WS"| P3
    P1 <--> API
    P2 <--> API
    P3 <--> API
    DASH <--> CLK
    DASH <--> API
```

### Canonical Port & Origin Map

| Service | Port | Purpose |
| :--- | :---: | :--- |
| Observability & Split-Screen Console | `4000` | Hosts scenario controls, live comparative charts, benchmark reports, and links/iframes to isolated client origins. |
| Tier 1 — Naive Baseline App | `4001` | Standard web app talking to Chaos Pipe `5001`. |
| Tier 2 — Reactive PWA App | `4002` | Standard offline-capable PWA talking to Chaos Pipe `5002`. |
| Tier 3 — WebPulse Predictive App | `4003` | Full predictive self-reconfiguring app talking to Chaos Pipe `5003`. |
| Chaos Proxy Control Plane | `5000` | Starts/stops/resets deterministic traces, broadcasts synchronized clock ticks & ground-truth link profile. |
| Chaos Proxy Data Pipes (1 / 2 / 3) | `5001` / `5002` / `5003` | Identical chunk-level network shapers mapped 1-to-1 to Tier 1 / Tier 2 / Tier 3 clients. |
| Adaptive API & WS Gateway | `6000` | Serves domain APIs, tiered media, gzip/delta sync, server-side compute, telemetry ingest, and benchmark results backed by SQLite. |

---

## 5. Sub-Plan Directory & Ownership Boundaries

The project is decomposed into **five self-contained sub-plans**, organized strictly by functional domain and technical dependency:

| # | Sub-Plan Document | Core Deliverable |
| :---: | :--- | :--- |
| **01** | [01_CHAOS_PROXY_AND_BACKEND.md](./01_CHAOS_PROXY_AND_BACKEND.md) | Monorepo scaffold, shared contracts, SQLite schema, Adaptive API & WS Gateway (tiered media, gzip/delta, server compute, idempotent batch sync + LWW/409), and multi-pipe chunk-level Token-Bucket Chaos Proxy. |
| **02** | [02_TELEMETRY_AND_ML_PIPELINE.md](./02_TELEMETRY_AND_ML_PIPELINE.md) | Non-circular wireless trace dataset, passive-first browser telemetry collector, RTX 4050 model bakeoff (EWMA vs. LightGBM vs. 1D-CNN/MLP), and <20 KB pure TypeScript Web Worker predictor with numeric parity verification. |
| **03** | [03_ADAPTIVE_CLIENT_RUNTIME.md](./03_ADAPTIVE_CLIENT_RUNTIME.md) | Hysteresis FSM, Service Worker + Cache Storage, budgeted prefetcher with `AbortController`, adaptive sync cadence, IndexedDB WAL + Dead-Letter Queue, gzip/delta client transport, and Local Edge Compute Web Worker. |
| **04** | [04_WORKSPACE_UI_AND_THREE_TIER_CLIENTS.md](./04_WORKSPACE_UI_AND_THREE_TIER_CLIENTS.md) | Field Incident & Asset Triage Workspace UI, isolated 3-tier client builds (`4001`/`4002`/`4003`), live adaptation telemetry HUD (`Compute: Server ↔ Local Edge`, sync rate, FSM state, WAL/DLQ inspector), and Observability Console (`4000`). |
| **05** | [05_BENCHMARKING_HARDENING_AND_DELIVERY.md](./05_BENCHMARKING_HARDENING_AND_DELIVERY.md) | Automated 3-way Chaos Benchmark Suite, chaos fault-injection hardening (1,000-mutation burst, poison-pill DLQ, flapping, offline reload), final `docker-compose.yml` packaging, engineering `README.md`, and technical demo script. |

---

## 6. Workstream Dependency Graph (Work-Driven, Zero Time Coupling)

```mermaid
flowchart LR
    WP1A["1A: Repo Scaffold &\nShared Contracts"]
    WP1B["1B: SQLite Schema &\nDomain Seed Data"]
    WP1C["1C: Adaptive API &\nWS Gateway"]
    WP1D["1D: Multi-Pipe Chunk\nChaos Proxy"]

    WP2A["2A: Real + Stochastic\nTrace Datasets"]
    WP2B["2B: Passive Telemetry\nCollector"]
    WP2C["2C: RTX 4050 Model\nTraining & Bakeoff"]
    WP2D["2D: <20KB TS Worker\nPredictor Export"]

    WP3A["3A: Hysteresis FSM"]
    WP3B["3B: Service Worker &\nCache Storage"]
    WP3C["3C: Budgeted Prefetch,\nMedia & Gzip/Delta"]
    WP3D["3D: Adaptive Sync &\nIndexedDB WAL + DLQ"]
    WP3E["3E: Local Edge Compute\nWeb Worker"]

    WP4A["4A: Field Incident\nWorkspace UI"]
    WP4B["4B: 3 Isolated Client\nTiers (4001/4002/4003)"]
    WP4C["4C: Observability &\nSplit-Screen Console"]

    WP5A["5A: Automated 3-Way\nBenchmark Runner"]
    WP5B["5B: Chaos Fault\nHardening Suite"]
    WP5C["5C: Docker & One-Cmd\nPackaging"]
    WP5D["5D: README & Demo\nVerification"]

    WP1A --> WP1B --> WP1C
    WP1A --> WP1D
    WP1A --> WP2B
    WP1A --> WP3A
    WP1A --> WP4A

    WP2A --> WP2C --> WP2D
    WP2B --> WP3A
    WP2D --> WP3A

    WP1C --> WP3C
    WP1C --> WP3D
    WP1C --> WP3E

    WP3A --> WP3B
    WP3A --> WP3C
    WP3A --> WP3D
    WP3A --> WP3E

    WP3B --> WP4B
    WP3C --> WP4B
    WP3D --> WP4B
    WP3E --> WP4B
    WP4A --> WP4B

    WP1D --> WP4C
    WP4B --> WP4C
    WP1D --> WP5A
    WP4B --> WP5A
    WP5A --> WP5B --> WP5C --> WP5D
```

### Parallelizable Tracks
Once **Work Package 1A (Scaffold & Shared Contracts)** is complete, four tracks can proceed independently in parallel without blocking each other:
- **Track I (Backend & Chaos):** `1B → 1C` and `1D`
- **Track II (ML Pipeline):** `2A → 2C → 2D` and `2B`
- **Track III (Client Adaptive Core):** `3A`, `3B`, `3C`, `3D`, `3E` (wired against shared contract mocks until `1C` and `2D` land)
- **Track IV (Workspace UI):** `4A` (built against shared domain types and API client interface)

---

## 7. Capability-Driven Integration Milestones (Definition of Done)

Progress is gated strictly by verifiable system capabilities rather than clock milestones:

| Milestone | Required Work Packages | Exit Gate (Must Pass Before Proceeding) |
| :--- | :--- | :--- |
| **M1 — Foundation & Shaping Verified** | `1A`, `1B`, `1C`, `1D` | Gateway serves tiered media, delta/gzip responses, server compute, and idempotent batch sync over SQLite. Chaos Proxy accurately throttles byte streams across 3 independent ports under one synchronized clock and triggers clean `ECONNRESET` drops. |
| **M2 — Verified Edge Prediction** | `2A`, `2B`, `2C`, `2D` | Trained ML model beats EWMA heuristic on strictly held-out traces (higher F1 & PR-AUC, lower false-alarm rate, measurable warning lead time on gradual fades). Exported `<20 KB` TS Worker matches Python inference outputs (`max_abs_diff < 1e-5`) and executes in `<1 ms`. |
| **M3 — Full 7-Lever Runtime Complete** | `3A`–`3E` | All 7 `SNH-WD-04` levers operate coherently under synthetic telemetry inputs: SW serves app shell offline on refresh; prefetch respects byte budget & aborts on foreground click; sync scales `2s → 10s → paused → drain`; gzip+delta shrinks bytes; compute shifts `Server → Local Edge`; WAL drains past `409` poison pills via DLQ. |
| **M4 — 3-Tier Live Workspace & Console** | `4A`, `4B`, `4C` | All 3 isolated origins (`4001`, `4002`, `4003`) run the identical Field Incident Workspace simultaneously through synchronized Chaos Pipes (`5001`–`5003`) while Console (`4000`) streams real-time RTT, $P(\text{degradation})$, FSM state, compute locus, and bytes saved. |
| **M5 — Audited 3-Way Benchmarks & Hardening** | `5A`, `5B` | Automated benchmark runner produces reproducible SQLite + JSON + Markdown comparison tables across Naive vs. Reactive PWA vs. WebPulse for all 6 scenarios; 1,000-mutation burst, poison-pill `409`, subway flapping, and offline reload stress tests all pass with 0 lost/duplicate mutations. |
| **M6 — Packaged & Submission-Ready** | `5C`, `5D` | Clean native startup AND clean `docker compose up` verified from scratch; `README.md` embeds frozen benchmark tables, model evaluation metrics, architecture diagrams, and honest gradual-vs-abrupt scope notes; demo walkthrough rehearsed end-to-end. |

---

## 8. Shared Cross-Component Contracts (Frozen in WP 1A)

To enable parallel development across sub-plans, these four contracts live in `packages/shared/`:

1. **FSM State Enum:** `OPTIMAL | DEGRADING_WARNING | CRITICAL_PREEMPT | OFFLINE_FIRST | RECONCILING`
2. **Adaptation Headers (HTTP & WS):**
   - `X-WebPulse-Client-Tier`: `naive | reactive | predictive`
   - `X-WebPulse-Media-Tier`: `high | medium | thumbnail | text-only`
   - `X-WebPulse-Projection`: `full | compact | delta`
   - `X-WebPulse-Client-State`: current FSM state (observability only; server remains stateless regarding client FSM)
   - `Content-Encoding`: `gzip` (supported on both request and response)
   - `Idempotency-Key` & `X-Causal-Seq`: per-mutation deduplication and ordering metadata
3. **Telemetry Feature Vector (Fixed Order, Shared by Python Trainer & TS Worker):**
   - Rolling window (`10s` / 10 samples at 1 Hz aggregation): `rtt_ms_last`, `rtt_ms_mean`, `rtt_ms_p95`, `rtt_slope`, `jitter_ms`, `throughput_kbps_last`, `throughput_slope`, `inflight_max_age_ms`, `stall_ratio`, `ws_heartbeat_skew_ms`, `recent_error_rate`
4. **Trace Event Schema (Master Chaos Clock):**
   - Time-indexed frames `{ t_ms, bandwidth_kbps, latency_ms, jitter_ms, drop_rate, reset_probability, label_degrading_soon }` enabling deterministic replay and ground-truth comparison in the Observability Console.
