# WebPulse (`SNH-WD-04`) — Predictive Network-Aware Web Application

> **Conventional web apps react after the link breaks:** `Network becomes slow -> application stalls.`  
> **WebPulse anticipates short-term connectivity degradation (5–15s ahead) and proactively reconfigures all 7 runtime levers *before* the drop occurs.**

---

## 1. Complete `SNH-WD-04` 7-Lever Adaptation Matrix

| Adaptation Lever | Concrete Implementation in WebPulse |
| :--- | :--- |
| **1. Resource loading** | Budgeted speculative prefetching of next-step triage JSON bundles + low-res thumbnails during `DEGRADING_WARNING`, capped at **`250 KB`** with `priority: 'low'` and **`< 1 ms` foreground `AbortController` preemption** (never cannibalizes foreground clicks or downloads `high`/`medium` media). |
| **2. API calls** | Structural payload projection (`full` → `compact` → `delta?sinceVersion=` + `ETag`/`304`), priority-ordered request scheduling, and non-blocking idempotent batch replay. |
| **3. Synchronization frequency** | Explicit graduated cadence across FSM states: **`2s`** (`OPTIMAL`) → **`10s`** (`DEGRADING_WARNING`) → **`paused`** (`CRITICAL_PREEMPT` / `OFFLINE_FIRST`) → **RTT-paced token-bucket batch drain** (`RECONCILING`, `10–25` mutations/batch). |
| **4. Media quality** | Server-generated 4-tier visual assets (`high` ~844 KB PNG → `medium` ~182 KB PNG → `thumbnail` ~27 KB PNG → `text-only` ~376 B JSON metadata, `≥31x` high/thumb ratio) negotiated via `X-WebPulse-Media-Tier` with automatic offline graceful fallback. |
| **5. Data compression** | Native browser **`CompressionStream('gzip')`** on outgoing mutation batches (zero Zstd WASM bloat) + server `gzip` response compression + field-level JSON delta stripping (`>65%` wire savings). |
| **6. Caching** | **Service Worker + Cache Storage** (`webpulse-shell-v1`, `webpulse-prefetch-v1` with 15 MB LRU cap, `webpulse-media-v1`) protecting app shell, routes, and prefetched assets across full browser reloads in `OFFLINE_FIRST` + **IndexedDB** (`incidents_cache`, durable `mutation_wal`, and non-blocking `dead_letter_queue`). |
| **7. Computation location** | Dual-mode triage search, dynamic priority scoring, and analytics aggregation sharing the exact pure TypeScript engine (`packages/shared/src/compute.ts`) between **API Server** (`OPTIMAL` / `DEGRADING_WARNING`) and an off-main-thread **Local Edge Web Worker** (`CRITICAL_PREEMPT` / `OFFLINE_FIRST` / `RECONCILING`, plus `800 ms` timeout failover) with a live **`Compute: Server → Local Edge`** indicator. |

---

## 2. System Architecture & Isolated Port Topology

To prevent browser connection-pool, HTTP/2 socket, and Service Worker scope contamination during side-by-side races, each client tier runs on its **own isolated origin** talking to its **own chunk-level Chaos Proxy pipe**, all synchronized to a single Master Trace Clock:

```mermaid
flowchart TB
    subgraph Clients["Isolated Browser Origins (Zero Shared TCP Pool or SW Scope)"]
        C1["Tier 1: Naive Baseline\nhttp://localhost:4001\n(No SW, No ML, Server Compute)"]
        C2["Tier 2: Reactive PWA\nhttp://localhost:4002\n(SW Cache + Retry Outbox, No Prediction)"]
        C3["Tier 3: WebPulse Predictive\nhttp://localhost:4003\n(SW + Passive Probe + 7.88 KB ML Worker\n+ Hysteresis FSM + 2.22 KB Compute Worker\n+ Budgeted Prefetch + WAL/DLQ)"]
        DASH["Observability & Race Console\nhttp://localhost:4000\n(Split-Screen Host + Live Charts + Reports)"]
    end

    subgraph Chaos["Deterministic Chunk-Level Chaos Proxy (Single Master Trace Clock)"]
        CLK["Master Clock & Control API (:5000)"]
        P1["Pipe 1 (:5001)\nToken-Bucket + Jitter + ECONNRESET"]
        P2["Pipe 2 (:5002)\nToken-Bucket + Jitter + ECONNRESET"]
        P3["Pipe 3 (:5003)\nToken-Bucket + Jitter + ECONNRESET"]
        CLK --> P1
        CLK --> P2
        CLK --> P3
    end

    subgraph Backend["Adaptive Backend (Node 24 + Fastify + Built-in node:sqlite)"]
        API["Adaptive HTTP & WS Sync Gateway (:6000)"]
        DB["Embedded SQLite (WAL) + JSONL Run Artifacts"]
        API <--> DB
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

### Engineering Design Decisions
- **Zero-bloat `<20 KB` Edge ML Worker:** Instead of shipping multi-megabyte `onnxruntime-web` WASM binaries into a bandwidth-conscious web app, the trained model exports to a pure TypeScript Web Worker (**`7.88 KB` uncompressed / `3.89 KB` gzipped** in production Vite build, `< 1 ms` p99 inference, Python-to-TS numeric parity `< 1e-5` across 500 held-out test vectors).
- **Passive-first telemetry:** Prioritizes `PerformanceResourceTiming` and fetch instrumentation plus `~24 B` WebSocket heartbeats (`< 1 KB/min` idle in `OPTIMAL`), automatically throttling to **`0` active probes** during `CRITICAL_PREEMPT` traffic bursts to avoid self-inflicted congestion.
- **Poison-pill-proof WAL + DLQ:** Each batch item executes in an isolated SQLite transaction. Malformed (`400`) or strict version-conflict (`409`) mutations route to `dead_letter_queue` (with **Accept Server State** and **Rebase & Retry** controls) while mutations #4 through #1,000 continue draining cleanly with `0%` loss and `0%` duplicates.
- **Lean storage stack:** Embedded Node 24 built-in `node:sqlite` (WAL mode) + JSONL artifacts—zero external PostgreSQL/Timescale or Redis overhead.

---

## 3. Physics & Scope Honesty: Gradual Fades vs. Abrupt Blackouts

No causal telemetry model can predict an instantaneous zero-warning step drop (`20 Mbps -> 0 kbps` in 1 ms with flat prior RTT/bandwidth). WebPulse explicitly separates these two regimes in datasets, traces, and benchmarks:
1. **Gradual physical degradation** (e.g., `tunnel_fade_15s`, `congestion_ramp`, cell-edge fading with 6–12s rising RTT, jitter spikes, and collapsing throughput): **predicted proactively** by the edge ML model, triggering pre-blackout prefetching, media downgrade, sync throttling, and `Compute: Server → Local Edge` before connectivity fails.
2. **Abrupt zero-warning blackouts** (e.g., `abrupt_blackout_15s`): **absorbed instantly (`< 1 ms` fast path)** by transitioning directly to `OFFLINE_FIRST` on `ECONNRESET` / `ws_closed` / `navigator.onLine === false`, serving cached app shell, local data, Local Edge compute, and durable IndexedDB WAL writes without waiting for the ML window.

---

## 4. Non-Circular ML Evaluation (Held-Out Real 4G/LTE + Stochastic Traces)

Trained on **76 session-isolated traces (`21,441` 1 Hz windows)** combining **40 real-world Ghent University 4G/LTE mobility logs** (`bicycle`, `bus`, `car`, `foot`, `train`, `tram`) with **36 stochastic Rayleigh/Markov fading traces**. Chaos Proxy demo scenarios are strictly excluded from training; thresholds and Platt calibration are fit strictly on `val.csv` (`3,230` rows, 11 sessions) and evaluated once on unseen `test.csv` (`3,579` rows, 12 sessions, zero session leakage asserted):

| Model | Precision | Recall | F1 | PR-AUC | ROC-AUC | False-Alarm Rate | Median Lead Time (s) | Exported TS Size |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Naive EWMA / Static Threshold | 0.1600 | 0.0127 | 0.0236 | 0.2887 | 0.8190 | 0.0064 | 5.0s | 1.20 KB |
| LightGBM (28 trees, depth 4) | 0.5071 | 0.3408 | 0.4076 | 0.4007 | 0.8187 | 0.0317 | 5.0s | 12.60 KB |
| **Compact MLP (24-12-1, 601 params — Winner)** | 0.3521 | 0.4777 | 0.4054 | 0.3583 | **0.8337** | 0.0701 | **6.0s** | **7.88 KB** (`3.89 KB` gzip) |

Full report: [ml/artifacts/model_eval_report.md](./ml/artifacts/model_eval_report.md).

---

## 5. Automated 3-Way Chaos Benchmark Results

Measured across all 6 deterministic scenarios (`npm run benchmark:all`) running **Naive Baseline**, **Reactive PWA**, and **WebPulse Predictive** simultaneously over isolated chunk-level Token-Bucket Chaos Proxy pipes against the live SQLite Gateway:

| Scenario | Tier | Workflow % | Action p50 (ms) | Action p95 (ms) | Compute p95 (ms) | Wire (KB) | Saved vs Naive | Mutation Loss % | Dup % | DLQ | FSM Transitions | Offline Reload |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `tunnel_fade_15s` | Naive Baseline | 74.4% | 23.3 | 315.0 | 315.0 | 7541.5 | 0.0% | 30.8% | 0.0% | 0 | 0 | Fail |
| `tunnel_fade_15s` | Reactive PWA | 84.6% | 23.1 | 270.8 | 270.8 | 7539.3 | 0.0% | 0.0% | 0.0% | 0 | 0 | Pass |
| `tunnel_fade_15s` | **WebPulse Predictive** | **100.0%** | **0.1** | **43.1** | **86.7** | **1038.3** | **86.2%** | **0.0%** | **0.0%** | 0 | 3 | **Pass** |
| `abrupt_blackout_15s` | Naive Baseline | 69.7% | 21.1 | 65.2 | 38.4 | 5861.1 | 0.0% | 36.4% | 0.0% | 0 | 0 | Fail |
| `abrupt_blackout_15s` | Reactive PWA | 81.8% | 21.0 | 65.2 | 38.2 | 5847.4 | 0.2% | 0.0% | 0.0% | 0 | 0 | Pass |
| `abrupt_blackout_15s` | **WebPulse Predictive** | **100.0%** | **0.1** | **38.3** | **38.3** | **986.8** | **83.2%** | **0.0%** | **0.0%** | 0 | 3 | **Pass** |
| `subway_flapping` | Naive Baseline | 97.8% | 23.6 | 731.5 | 753.2 | 10996.1 | 0.0% | 6.7% | 0.0% | 0 | 0 | Fail |
| `subway_flapping` | Reactive PWA | 100.0% | 23.5 | 750.8 | 753.0 | 10977.3 | 0.2% | 0.0% | 0.0% | 0 | 0 | Pass |
| `subway_flapping` | **WebPulse Predictive** | **100.0%** | **0.1** | **0.4** | **52.1** | **1227.5** | **88.8%** | **0.0%** | **0.0%** | 0 | **2** | **Pass** |
| `congestion_ramp` | Naive Baseline | 95.6% | 23.0 | 463.8 | 252.4 | 11008.4 | 0.0% | 0.0% | 0.0% | 0 | 0 | Fail |
| `congestion_ramp` | Reactive PWA | 95.6% | 22.9 | 464.0 | 252.1 | 10976.6 | 0.3% | 0.0% | 0.0% | 0 | 0 | Pass |
| `congestion_ramp` | **WebPulse Predictive** | **100.0%** | **0.1** | **0.2** | **37.2** | **1224.2** | **88.9%** | **0.0%** | **0.0%** | 0 | 2 | **Pass** |
| `high_packet_loss` | Naive Baseline | 90.5% | 22.0 | 200.7 | 201.5 | 9297.9 | 0.0% | 7.1% | 0.0% | 0 | 0 | Fail |
| `high_packet_loss` | Reactive PWA | 92.9% | 21.9 | 199.1 | 200.7 | 9281.2 | 0.2% | 0.0% | 0.0% | 0 | 0 | Pass |
| `high_packet_loss` | **WebPulse Predictive** | **100.0%** | **0.1** | **30.9** | **35.8** | **330.6** | **96.4%** | **0.0%** | **0.0%** | 0 | 2 | **Pass** |
| `burst_recovery_1000` | Naive Baseline | 61.9% | 16.9 | 114.0 | 114.0 | 6668.5 | 0.0% | 85.2% | 0.0% | 0 | 0 | Fail |
| `burst_recovery_1000` | Reactive PWA | 76.2% | 16.2 | 127.0 | 127.0 | 8578.5 | 0.0% | 0.0% | 0.0% | 2 | 0 | Pass |
| `burst_recovery_1000` | **WebPulse Predictive** | **100.0%** | **0.1** | **0.4** | **68.1** | **1902.1** | **71.5%** | **0.0%** | **0.0%** | **2** | 2 | **Pass** |

### 6-Gate Chaos Hardening Verification (`npm run verify:chaos`)
1. **1,000-Mutation Burst + Poison-Pill DLQ + Duplicate Replay:** `998` valid applied, `2` poison pills (`#3 = 409`, `#17 = 400`) isolated in DLQ, `26/26` duplicate replays cleanly ignored (`0%` duplicates, `0%` lost).
2. **Foreground Preemption:** `AbortController` cancels in-flight prefetch in **`0.10 ms`** (`< 10 ms` gate); `250 KB` byte budget enforced.
3. **Service Worker Offline Shell:** 3 isolated cache buckets + `/index.html` navigation fallback verified.
4. **Abrupt Blackout Fast-Path:** `OFFLINE_FIRST` in **`0.12 ms`** + Local Edge Compute in **`0.22 ms`**.
5. **Subway Flapping Anti-Oscillation:** **`1` bounded transition** across 60s oscillation.
6. **Origin & Bundle Hygiene:** `0` WASM/ONNX assets, `predictor.worker` = **`7.88 KB` (`3.89 KB` gzip)**, `9` distinct isolated ports.

---

## 6. Quick Start & Reproducibility

### Prerequisites
- **Node.js `>= 24.0`** (uses built-in `node:sqlite` and native `CompressionStream`)
- *(Optional for container mode)* Docker & Docker Compose
- *(Optional to re-train ML)* Python `3.11+` (`numpy`, `scikit-learn`, `lightgbm`)

### Option A: Native Localhost Startup (Recommended for Dev & Demos)
```bash
npm install
npm run db:reset
npm run dev:all
```
Open the **Observability & 3-Way Race Console** at **`http://localhost:4000`** (or inspect isolated clients directly at `:4001` Naive, `:4002` Reactive PWA, and `:4003` WebPulse Predictive).

### Option B: One-Command Docker Compose Startup
```bash
docker compose up --build
```
Then open **`http://localhost:4000`**.

### Verification & Reproduction Commands
```bash
npm run typecheck      # Strict TypeScript check across all 6 workspaces
npm test               # 37 unit & live integration tests (including Python-TS parity < 1e-5)
npm run verify:chaos   # 6-gate fault-injection & bundle-hygiene audit
npm run benchmark:all  # Automated 3-way Chaos Benchmark Suite -> SQLite + artifacts/benchmarks/REPORT.md
```

### Re-Running the ML Pipeline (Optional)
```bash
python ml/scripts/prepare_dataset.py   # Fetches 40 real Ghent 4G logs + generates 36 stochastic traces
python ml/train_and_eval.py            # Runs 3-family bakeoff (EWMA vs LightGBM vs Compact MLP)
python ml/scripts/export_ts_model.py   # Exports <20 KB pure TS forward pass + 500 parity vectors
```

See [docs/DEMO_SCRIPT.md](./docs/DEMO_SCRIPT.md) for the 3-minute live technical walkthrough.
