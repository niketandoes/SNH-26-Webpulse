# Sub-Plan 2 — Passive Telemetry Collector, ML Pipeline & <20 KB Edge Predictor

> **Parent Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md)  
> **Work Packages:** `2A`, `2B`, `2C`, `2D`  
> **Primary Objective:** Build a non-intrusive passive-first browser telemetry collector, train and validate degradation prediction models on non-circular wireless traces using the local RTX 4050, and compile the winning model into a **<20 KB pure TypeScript Web Worker** with zero WASM bundle bloat.

---

## Work Package 2A — Non-Circular Wireless Trace Dataset & Labeling Pipeline

### Work To Be Done
1. **Eliminate circular synthetic validation:**
   - Never train and evaluate on the same deterministic Chaos Proxy scripts.
   - **Data Source 1 — Real-World Open Wireless Traces:** Ingest open mobile/LTE/5G throughput & RTT logs (e.g., Ghent 4G/LTE mobility logs, Lumos5G, or FCC/Belgium mobile traces downloaded and normalized into `ml/data/raw/`).
   - **Data Source 2 — Parameterized Stochastic Fading Channel Generator (Augmentation Only):** Simulate realistic Rayleigh/Markov wireless fading channels with randomized ramp durations (`4s`–`20s`), non-linear decay curves (exponential, log-normal, bursty congestion), randomized jitter noise, and occasional false-alarm transient spikes (short 1–2s RTT blips that recover without degrading) so the model learns to reject noise.
2. **Strict Non-Overlapping Splits:**
   - Split by **distinct trace sessions and unseen noise/fading profiles**: 70% train, 15% validation (threshold & hyperparameter tuning), 15% strictly held-out test set.
   - Keep Chaos Proxy evaluation scenarios (`tunnel_fade_15s`, `congestion_ramp`, `subway_flapping`, `abrupt_blackout_15s`) **completely excluded from training** so live demo performance is genuine out-of-distribution generalization.
3. **Physics-Honest Labeling (`[t + 5s, t + 15s]` Horizon):**
   - At each 1 Hz timestamp $t$, compute the exact 11-feature rolling window vector from the past 10 seconds $[t-9\text{s}, t]$.
   - Define ground-truth degradation event at time $\tau$: `bandwidth_kbps < 250` OR `rtt_ms > 350` OR `drop_rate >= 0.15`.
   - Label $y(t) = 1$ if a degradation event begins or persists within $[t + 5\text{s}, t + 15\text{s}]$ while the link at time $t$ is still above collapse threshold (predictive warning target).
   - Tag every test window with `event_type ∈ { gradual_fade, abrupt_blackout, transient_blip, stable }` so metrics report gradual-fade predictability separately from physically unpredictable zero-warning step blackouts.

### Deliverable & Acceptance Gate
- Reproducible script `ml/scripts/prepare_dataset.py` produces versioned Parquet/CSV splits + dataset summary stats (class balance, trace count, zero session leakage verified by assertion).

---

## Work Package 2B — Passive-First Browser Telemetry Collector

### Work To Be Done
1. **Passive Telemetry First (No Self-Inflicted Congestion):**
   - Subscribe to `PerformanceObserver({ type: 'resource', buffered: true })` to extract real transfer metrics from actual API calls and media fetches:
     - Effective RTT / TTFB (`responseStart - requestStart`)
     - Transfer throughput (`decodedBodySize` or `transferSize / (responseEnd - responseStart)`)
     - Request stall detection (active `AbortController`/fetch tracker measuring `inflight_max_age_ms` and ratio of requests exceeding `2x` rolling baseline RTT).
   - Attach a lightweight **WebSocket heartbeat** (`24-byte` JSON ping/pong every `1.5s` in `OPTIMAL`/`DEGRADING_WARNING`) to measure `rtt_ms_last`, `jitter_ms` ($\Delta \text{RTT}$), and `ws_heartbeat_skew_ms` even when the user is idle (no HTTP requests in flight).
2. **Automatic Probe Throttling Under Stress:**
   - In `OPTIMAL` / `DEGRADING_WARNING`: passive resource timing + `1.5s` WS heartbeat.
   - In `CRITICAL_PREEMPT`: throttle WS heartbeat down to `4s` and stop any optional probe traffic so every byte of remaining capacity serves foreground user work.
   - In `OFFLINE_FIRST`: disable active probes entirely; use exponential-backoff lightweight reachability check (`3s → 6s → 10s`, 1 tiny HEAD request) to detect link recovery and enter `RECONCILING`.
3. **1 Hz Fixed-Order Feature Ring Buffer (`packages/shared/src/telemetry.ts`):**
   - Maintains a 10-second sliding window and emits the exact 11-element `Float32Array` expected by the ML predictor:
     1. `rtt_ms_last`
     2. `rtt_ms_mean`
     3. `rtt_ms_p95`
     4. `rtt_slope` (ordinary least squares slope over window)
     5. `jitter_ms` (mean absolute successive RTT diff)
     6. `throughput_kbps_last`
     7. `throughput_slope` (OLS slope over window)
     8. `inflight_max_age_ms`
     9. `stall_ratio` (stalled/timed-out requests ÷ total recent requests)
     10. `ws_heartbeat_skew_ms`
     11. `recent_error_rate`
   - Includes safe cold-start/missing-value handling (uses neutral baseline defaults during the first 3 seconds before emitting confident predictions).

### Deliverable & Acceptance Gate
- Unit tests verify feature calculations (especially OLS slopes, p95, and missing-data fallbacks) match the Python feature extractor (`ml/src/features.py`) within `1e-5`.
- Telemetry collector generates `<1 KB/min` overhead during idle `OPTIMAL` and `0` active probes during `CRITICAL_PREEMPT` traffic bursts.

---

## Work Package 2C — RTX 4050 Model Training, Evaluation & Bakeoff

### Work To Be Done
1. **Train and compare three distinct model families (`ml/train_and_eval.py`):**
   - **Baseline 0 — Naive EWMA / Static Threshold Heuristic:** Predicts degradation when EWMA RTT or throughput crosses a static threshold (proves why ML is needed over simple rules).
   - **Candidate 1 — LightGBM Gradient Boosted Trees:** Small, depth-constrained ensemble (e.g., `25–40` trees, `max_depth=4`, `num_leaves=12`) optimized for tabular rolling features + calibrated probabilities (Platt/isotonic scaling).
   - **Candidate 2 — Compact 1D-CNN / MLP (PyTorch on RTX 4050 CUDA):** Lightweight sequence/MLP model trained on the raw 10-step telemetry window (`10 × 6` channels → compact Conv1D + Dense head, `<4,000` parameters) with focal/weighted BCE loss for class imbalance.
2. **Comprehensive Offline Evaluation Suite (Held-Out Test Set):**
   - Log and compare across all 3 models:
     - **Precision, Recall, F1, PR-AUC, ROC-AUC** (overall and on `gradual_fade` subset)
     - **False-Alarm Rate (FPR)** on `stable` + `transient_blip` windows (critical so WebPulse doesn't needlessly downgrade media or waste prefetch budget)
     - **Average & Median Warning Lead Time (seconds)** before degradation threshold is breached
     - **Exported Browser Payload Size (KB)** and **Inference Latency (ms)**
   - Explicitly report `abrupt_blackout` recall (~0% pre-drop, confirming no data leakage!) alongside instant fallback latency.
3. **Select Winner & Persist Evaluation Artifacts:**
   - Write full comparison table to `ml/artifacts/model_eval_report.json` and `ml/artifacts/model_eval_report.md` (directly consumed by `README.md` and Observability Console).

### Deliverable & Acceptance Gate
- Winning ML model outperforms EWMA baseline on held-out test F1, PR-AUC, and False-Alarm Rate, achieving reliable warning lead time (`≥ 5s` median) on gradual fades.
- Zero data leakage check passes (abrupt zero-warning step drops do not show artificial pre-drop prediction).

---

## Work Package 2D — <20 KB Pure TypeScript Web Worker Predictor Export

### Work To Be Done
1. **Export Winning Model Without `onnxruntime-web` WASM:**
   - **If LightGBM wins:** `ml/scripts/export_ts_model.py` serializes trees into a compact typed JSON/TS array + a ~60-line pure TypeScript tree-walker + sigmoid/calibration function (`apps/client/src/workers/predictorModel.generated.ts`).
   - **If Compact 1D-CNN / MLP wins:** `ml/scripts/export_ts_model.py` exports quantized/Float32 weight arrays + a ~80-line pure TypeScript forward pass (`conv1d` / `matmul` + `ReLU` + `sigmoid`) with feature scaler mean/std constants.
   - **Hard Size Budget:** Generated model + runner module must be **<20 KB gzipped** (and `<40 KB` uncompressed)—verifiable in Chrome DevTools Network tab.
2. **Dedicated Predictor Web Worker (`apps/client/src/workers/predictor.worker.ts`):**
   - Runs entirely off the main UI thread.
   - Accepts 1 Hz `TelemetryFeatureVector` messages and returns `{ pDegrade, confidence, topDrivers, inferenceMs }`.
   - `topDrivers` surfaces the top 2–3 contributing signals (e.g., `rtt_slope ↑`, `throughput_slope ↓`, `ws_jitter ↑`) for explainability in the Observability HUD.
3. **Cross-Language Numeric Parity Test:**
   - Export 500 held-out test vectors + Python reference probabilities to `ml/artifacts/parity_vectors.json`.
   - Run a Vitest/Node test executing the generated TypeScript forward pass against all 500 vectors and assert `max(|p_ts - p_py|) < 1e-5`.

### Deliverable & Acceptance Gate
- `predictorModel.generated.ts` bundle size is verified `<20 KB` (zero external ML runtime dependencies).
- Python-vs-TypeScript parity test passes across all 500 vectors with `max_abs_diff < 1e-5`.
- P99 inference time inside the Web Worker is `<1 ms`.
