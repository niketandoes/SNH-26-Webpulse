# WebPulse (`SNH-WD-04`) — Architecture & 72-Hour Execution Blueprint

> **Status:** Planning & Documentation Phase (no application code scaffolded yet).  
> **Target Track:** SpectoV National Hackathon 2026 — Track 2 (`SNH-WD-04`)

---

## 1. System Thesis

Conventional web applications are **reactive**: they discover network degradation only after TCP retransmissions stall, requests time out, or `navigator.onLine` flips to `false`—by which time the user's workflow is already broken.

**WebPulse** makes the web application **predictive and self-reconfiguring**:
1. A continuous micro-telemetry loop measures short-window RTT, jitter, throughput slope, stall ratio, and WebSocket heartbeat variance.
2. A lightweight ML model (trained and evaluated locally on **RTX 4050**, exported to **ONNX** for fast browser/edge execution) forecasts the probability of connectivity degradation within the next **5–15 seconds**.
3. A **hysteresis finite-state machine** drives proactive adaptation *before* the drop occurs: prefetching critical workflow state/assets, downgrading media fidelity, enabling delta/zstd compression, shifting non-critical mutations into a persistent IndexedDB priority queue, and offloading eligible computations locally.
4. A **deterministic Network Chaos Proxy** replays identical real-world/synthetic degradation traces across both a **Naive Baseline Client** and the **WebPulse Client**, producing reproducible, auditable benchmark metrics.

---

## 2. Decoupled Multi-Component Architecture

```mermaid
flowchart LR
    subgraph Client["1. Browser Runtime (WebPulse & Baseline Clients)"]
        UI["Workspace UI (Field Ops / Media & Forms)"]
        Probe["Telemetry Collector (RTT, Jitter, Slope, Stalls)"]
        Pred["ONNX Edge Predictor (5-15s Horizon)"]
        FSM["Hysteresis Adaptation FSM"]
        PQ["Priority Scheduler & IndexedDB Outbox"]
        UI <--> FSM
        Probe --> Pred --> FSM
        FSM --> PQ
    end

    subgraph Chaos["2. Deterministic Network Chaos Proxy"]
        Trace["Trace Replay Engine (4G -> Congestion -> Blackout)"]
        Shaper["Bandwidth Cap / Latency / Jitter / Drop Injector"]
        Trace --> Shaper
    end

    subgraph Backend["3. Adaptive Backend & Observability Stack"]
        GW["Adaptive API & WS Sync Gateway (Delta / Zstd / Tiered Media)"]
        Ingest["Telemetry Ingestion & Model Eval Service"]
        DB["PostgreSQL / Timescale-style Indexed Store + Redis"]
        Bench["Automated Chaos Benchmark Runner"]
        GW <--> DB
        Ingest --> DB
        Bench --> Trace
        Bench --> DB
    end

    PQ <-->|"HTTP / WS"| Shaper
    Shaper <-->|"Shaped Traffic"| GW
    GW -->|"Telemetry Events"| Ingest
```

### Component Responsibilities

1. **Client Application & Edge Runtime**
   - **Host Workflow:** A realistic interactive web workspace (e.g., *Field Incident & Asset Triage Workspace*) containing high-bandwidth assets (maps/images/docs), real-time status feeds, and multi-step write mutations so network drops actually hurt a normal app.
   - **Telemetry Probe:** Ring buffer sampling micro-probe RTT, jitter ($\Delta \text{RTT}$), effective throughput slope, inflight request age, and WebSocket heartbeat skew at sub-second intervals.
   - **Edge Predictor (ONNX Runtime Web / WASM):** Consumes rolling window features and outputs $P(\text{degradation in } [5\text{s}, 15\text{s}])$ + confidence score.
   - **Hysteresis Adaptation Controller (FSM):** Prevents flapping between states using dual thresholds and cooldown timers:
     - `OPTIMAL` -> full media quality, normal polling/WS, zero speculative prefetch.
     - `DEGRADING_WARNING` ($P \ge \theta_{\text{warn}}$) -> proactive prefetch of next-step workflow bundle/data, compress future payloads, downgrade non-essential media tier.
     - `CRITICAL_PREEMPT` ($P \ge \theta_{\text{crit}}$) -> lock essential state locally, pause low-priority background sync, route mutations to persistent IndexedDB WAL.
     - `OFFLINE_FIRST` -> full local execution + optimistic UI with causal sequence IDs.
     - `RECONCILING` -> gradual token-bucket drain of queued mutations (idempotent batch sync) before returning to `OPTIMAL`.

2. **Deterministic Network Chaos Proxy**
   - Sits transparently in front of the API/WS gateway (or operates per-session header/port) so **Baseline** and **WebPulse** clients experience the *exact same* millisecond-level network fault schedule.
   - Supports scripted scenarios: `Tunnel Blackout (15s)`, `Subway Flapping`, `Congestion Ramp`, `High Packet Loss (15%)`, and `1,000-Event Burst Recovery`.

3. **Adaptive API & Sync Gateway**
   - Supports multi-tier asset delivery (`high` / `medium` / `thumbnail` / `text-only`), differential state sync (ETag/version vector deltas), zstd/gzip adaptive compression negotiation, and idempotent batch mutation replay.

4. **ML Training, Evaluation & Benchmark Service (RTX 4050)**
   - **Dataset & Trace Generator:** Combines realistic synthetic + captured mobile/wireless throughput & RTT traces labeled with future degradation windows ($t + 5\text{s} \dots t + 15\text{s}$).
   - **Model Comparison:** Trains and evaluates a **Naive Threshold/EWMA Heuristic** vs. **LightGBM/XGBoost** vs. **1D-TCN / GRU Sequence Model** on RTX 4050, logging Precision, Recall, F1, PR-AUC, False-Alarm Rate, and Average Warning Lead Time, then exports the winning model to `.onnx`.
   - **Automated Chaos Benchmark Suite:** Runs repeatable scenarios (1,000 concurrent events, malformed/out-of-order recovery packets, sudden blackouts) and writes comparison results to the database for the **Observability Dashboard**.

5. **Observability & Side-by-Side Comparison Console**
   - Live split-screen mode: **Naive Baseline App** vs. **WebPulse App** running concurrently under the same Chaos Proxy trace.
   - Real-time telemetry charts: actual RTT/bandwidth, predicted degradation probability, FSM state transition markers, queue depth, bytes saved, and live p95 latency comparison.

---

## 3. Core Metrics for the Benchmark Suite (Filter 2)

Every claim in the demo and `README.md` will be backed by automated measurements comparing **Baseline (No Prediction)**, **Reactive (Retry + Timeout Cache)**, and **WebPulse (Predictive + Proactive)**:

| Category | Metric | Target Comparison |
| :--- | :--- | :--- |
| **Prediction Quality** | Precision / Recall / F1 (10s horizon) | Trained ONNX model vs. Naive EWMA threshold |
| **Prediction Quality** | False-Positive Rate & Lead Time (s) | Early warning window before throughput collapse |
| **User Experience** | Workflow Completion Rate during 15s blackout | 100% continuity vs. stalled/errored baseline |
| **User Experience** | Action p95 Latency during degradation | Local/prefetched response vs. stalled network wait |
| **Reliability** | Mutation Loss / Duplicate Rate on reconnect | 0% lost & 0% duplicated via idempotent WAL |
| **Efficiency** | Payload Bytes Transferred during congestion | Delta + adaptive compression + media downgrade savings |

---

## 4. 72-Hour Execution Plan (Dec 3 → Dec 6)

### Day 1 — Dec 3 (Today): Architecture, Chaos Proxy & ML Core
- **Afternoon:** Lock repo structure, `docker-compose.yml` skeleton, and database schema (telemetry, sessions, synced mutations, benchmark runs).
- **Evening:** Build the **Deterministic Network Chaos Proxy** (trace player for latency/bandwidth/blackout injection) + **Telemetry Collector**.
- **Night (RTX 4050):** Generate/curate realistic network trace datasets, train & evaluate **EWMA Baseline vs. XGBoost vs. GRU/TCN** for 5–15s degradation prediction, export best model to ONNX, and record offline validation metrics.

### Day 2 — Dec 4: Adaptive Engine, Client Workspace & Hardening
- **Morning:** Implement the **Adaptive API & Sync Gateway** (tiered payloads, delta responses, idempotent batch drain) and **Hysteresis FSM + Priority IndexedDB Outbox**.
- **Afternoon:** Build the **Host Web Workspace** + **Naive Baseline Twin** sharing the same UI/API contract so differences are strictly due to WebPulse's predictive engine.
- **Evening (Chaos & Edge Cases):** Deliberately break the system—inject 1,000 queued mutations, rapid flapping traces, mid-sync disconnects, duplicate replay packets, and malformed payloads; harden recovery and idempotency.

### Day 3 — Dec 5 & Dec 6 Morning: Benchmark Suite, Docs & Pitch
- **Dec 5 Morning/Afternoon:** Build the **Automated Benchmark Runner** + **Live Observability Console** (side-by-side split-screen race + live charts + downloadable JSON/Markdown benchmark report).
- **Dec 5 Evening:** Run full end-to-end containerized verification (`docker compose up`), freeze benchmark outputs, and write an engineering-grade `README.md` (architecture diagram, trade-offs, model evaluation table, one-command setup).
- **Dec 6 Morning:** Record a crisp 3-minute technical walkthrough showing the live split-screen blackout survival, model lead-time telemetry, and automated benchmark results; submit before deadline.
