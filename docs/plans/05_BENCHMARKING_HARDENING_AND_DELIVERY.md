# Sub-Plan 5 — 3-Way Automated Benchmark Suite, Chaos Hardening & Delivery

> **Parent Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md)  
> **Work Packages:** `5A`, `5B`, `5C`, `5D`  
> **Primary Objective:** Prove every performance and reliability claim with automated, reproducible **3-way benchmarks (Naive Baseline vs. Reactive PWA vs. WebPulse Predictive)**, harden all failure edge cases, package clean one-command deployment (`docker-compose.yml` after localhost verification), and finalize engineering documentation.

---

## Work Package 5A — Automated 3-Way Chaos Benchmark Suite (`benchmarks/`)

### Work To Be Done
1. **Headless 3-Tier Harness (`benchmarks/run_suite.ts`, Playwright/Chromium):**
   - Resets SQLite database and clears client storage/SW caches before each scenario run.
   - Launches three isolated browser contexts pointing at `http://localhost:4001` (Naive), `http://localhost:4002` (Reactive PWA), and `http://localhost:4003` (WebPulse Predictive).
   - Starts the Chaos Proxy Master Clock (`POST :5000/run/start`) for each scenario and drives the **exact same scripted user workflow** simultaneously via `window.__WEBPULSE_HARNESS__`:
     1. Open workspace and load incident list + site media.
     2. Run interactive search + priority re-scoring + chart aggregation (exercises **Computation Location**).
     3. Advance through multi-step incident triage (`Step 1 → Step 2 → Step 3`) across the fade and blackout window (exercises **Proactive Prefetch + Media Downgrade + Caching**).
     4. Submit field updates and checklist mutations during degradation & blackout (exercises **Gzip/Delta + WAL + Adaptive Sync**).
     5. Reload browser page mid-blackout (exercises **Service Worker App Shell Cache**).
     6. Wait for recovery window and verify final server SQLite state (exercises **Reconciliation, Idempotency & DLQ**).
2. **Metrics Matrix Collected Per Scenario & Per Tier:**

| Metric Category | Exact Measurement | Proves |
| :--- | :--- | :--- |
| **Prediction Quality** | Precision, Recall, F1, PR-AUC, False-Alarm Rate, Median Warning Lead Time (s) *(gradual fade vs. abrupt blackout reported separately)* | ML beats EWMA heuristic without circular validation or physics overclaiming. |
| **Workflow Continuity** | % of scripted workflow steps completed without stall/error during fade & blackout (including mid-blackout page reload) | WebPulse completes 100% including unvisited prefetched next steps where Reactive PWA misses/stalls and Naive breaks. |
| **Action Latency** | p50 & p95 latency (ms) for navigation, triage next-step open, and search/scoring/chart compute | Pre-blackout prefetch + `Compute: Server → Local Edge` keeps p95 `<30 ms` during total blackout. |
| **Reliability & Integrity** | Mutation loss rate (%), duplicate mutation rate (%), DLQ isolation accuracy (%) | 0% lost, 0% duplicated, poison-pill `409`/`400` never blocks valid queue items. |
| **Network Efficiency** | Total wire bytes transferred during degradation (`KB`), media bytes saved (%), gzip+delta compression savings (%), prefetch bytes wasted/aborted | Proves bandwidth conservation without prefetch cannibalization. |
| **Stability** | FSM state transition count during `subway_flapping` | Proves hysteresis prevents oscillation. |

3. **Artifact Persistence & Report Generation:**
   - Save raw run metrics to SQLite (`benchmark_runs`), JSONL (`artifacts/benchmarks/latest.jsonl`), and generate a clean Markdown comparison table (`artifacts/benchmarks/REPORT.md`) ready to embed directly in `README.md`.

### Deliverable & Acceptance Gate
- Single command `npm run benchmark:all` runs all 6 scenarios across all 3 tiers unattended and outputs complete, deterministic JSON + Markdown reports with zero manual intervention.

---

## Work Package 5B — Chaos & Edge-Case Hardening Suite

### Work To Be Done
Deliberately attack the integrated system with automated fault-injection assertions covering every edge case flagged during architecture review:

1. **1,000-Mutation Burst + Poison-Pill DLQ Stress Test (`burst_recovery_1000`):**
   - Queue 1,000 mutations offline while injecting:
     - Mutation #3 with a strict `baseVersion` conflict (`409 Conflict`).
     - Mutation #17 with a malformed payload (`400 Bad Request`).
     - Duplicate replays of mutations #50–#75 (simulating mid-batch `ECONNRESET` retries).
   - **Pass Criteria:** All 998 valid mutations land in SQLite exactly once (0 lost, 0 duplicates); items #3 and #17 land cleanly in client `dead_letter_queue` without halting draining of #4–#1,000; token-bucket batch drain keeps recovery smooth.
2. **Foreground Preemption Test (No Prefetch Cannibalization):**
   - Trigger `DEGRADING_WARNING` so prefetcher starts downloading next-step JSON + thumbnails, then fire a user foreground click `100 ms` later.
   - **Pass Criteria:** Active prefetch requests abort within `<10 ms` via `AbortController`; foreground request experiences zero self-inflicted queueing delay; total prefetch bytes never exceed `250 KB`.
3. **Mid-Blackout Hard Reload Test (Service Worker Integrity):**
   - Cut Chaos Proxy to `0 kbps` (`OFFLINE_FIRST`), trigger `page.reload()`, navigate between cached routes, and run a local search + priority re-score.
   - **Pass Criteria:** Zero browser offline error screen; app shell loads from `webpulse-shell-v1`; Local Edge Worker serves search/analytics; new mutations persist to IndexedDB WAL.
4. **Abrupt Zero-Warning Blackout Test (`abrupt_blackout_15s`):**
   - Instant drop from 20 Mbps → `0 kbps` with zero precursor signal.
   - **Pass Criteria:** Client does not wait for ML window—fast-path triggers `OFFLINE_FIRST` + `Compute: Local Edge` within `<1s` and preserves all ongoing user edits.
5. **Subway Flapping Anti-Oscillation Test (`subway_flapping`):**
   - Oscillate link health rapidly every 6–8s.
   - **Pass Criteria:** Dwell/cooldown timers hold FSM stable; zero rapid back-and-forth state flapping or redundant prefetch bursts.
6. **Origin & Bundle Hygiene Audit:**
   - Inspect Chrome DevTools Network & Application tabs on `:4003`:
     - Verify zero `onnxruntime-web` or Zstd WASM payloads.
     - Verify predictor worker bundle is `<20 KB`.
     - Verify isolated origins (`4001`, `4002`, `4003`) have independent TCP pipes and SW scopes.

### Deliverable & Acceptance Gate
- All 6 chaos hardening assertions pass cleanly in CI/local verification script (`npm run verify:chaos`).

---

## Work Package 5C — Containerization & One-Command Packaging (Post-Verification)

### Work To Be Done
*Only executed after native localhost verification (`M1`–`M5`) is 100% green so container debugging never blocks core engineering.*

1. **Clean, Lean `docker-compose.yml`:**
   - Services: `gateway` (`:6000`, mounted SQLite volume), `chaos-proxy` (`:5000`–`:5003`), `client-naive` (`:4001`), `client-reactive` (`:4002`), `client-predictive` (`:4003`), and `console` (`:4000`).
   - Zero Postgres/Timescale or Redis containers—fast cold build and low memory footprint.
2. **Environment & Healthcheck Verification:**
   - Add `/health` endpoints to Gateway and Chaos Proxy with Docker `healthcheck` directives so startup ordering is deterministic.
   - Verify clean boot from a fresh build (`docker compose up --build`) and verify both native (`npm run dev:all`) and Dockerized flows work identically.

### Deliverable & Acceptance Gate
- Fresh `docker compose up --build` brings up all services cleanly; Observability Console (`http://localhost:4000`) runs a live 3-way `tunnel_fade_15s` race with zero manual configuration.

---

## Work Package 5D — Engineering `README.md` & Technical Walkthrough Preparation

### Work To Be Done
1. **Author Engineering-Grade `README.md`:**
   - Problem statement (`SNH-WD-04`) and complete **7-Lever Adaptation Table** (explicitly highlighting Computation Location, Service Worker Caching, and Adaptive Sync Frequency).
   - Final Architecture Diagram (Mermaid) showing isolated origins, multi-pipe chunk Chaos Proxy, `<20 KB` ML Worker, Local Edge Compute Worker, and SQLite stack.
   - **Physics & Scope Honesty Section:** Clearly explains why gradual degradation (tunnel fade, cell-edge congestion) is predicted `5–15s` ahead while abrupt zero-warning blackouts are handled by instant offline-first fallback.
   - **Frozen ML Evaluation Table** (from `ml/artifacts/model_eval_report.md`: EWMA vs. LightGBM vs. 1D-CNN/MLP on strictly held-out traces, payload size `<20 KB`, `<1 ms` inference).
   - **Frozen 3-Way Benchmark Results Table** (from `artifacts/benchmarks/REPORT.md`: Naive Baseline vs. Reactive PWA vs. WebPulse Predictive across all scenarios).
   - One-command local startup (`npm run dev:all`), Docker startup (`docker compose up`), and benchmark reproduction (`npm run benchmark:all`).
2. **Structured Technical Walkthrough Script (`docs/DEMO_SCRIPT.md`):**
   - Tight, evidence-first walkthrough sequence:
     1. Show isolated 3-way split-screen in Console (`:4000`) + DevTools confirming `<20 KB` ML worker (no WASM bloat).
     2. Trigger `tunnel_fade_15s`: show $P(\text{degrade})$ rising during fade → proactive prefetch + media downgrade + sync `2s → 10s` → `Compute: Server → Local Edge` switch *before* blackout hits.
     3. During `0 kbps` blackout: advance triage step, run live search/scoring chart, submit edits, and hit browser **Reload**—showing Naive crashed, Reactive PWA stalled on uncached step/server compute, and WebPulse running at `<20 ms`.
     4. Trigger recovery with poison-pill `409` conflict: show WAL draining cleanly past the conflict into DLQ with 0 lost/duplicate mutations.
     5. Close on frozen 3-way automated benchmark report & RTX 4050 model evaluation metrics.

### Deliverable & Acceptance Gate
- `README.md` renders cleanly with verified numbers (zero placeholders or unmeasured claims).
- Full end-to-end walkthrough executes cleanly without glitches against live services.
