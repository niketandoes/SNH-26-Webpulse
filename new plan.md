Your blueprint is strong on architecture framing, but it currently has **critical gaps across timeline feasibility, browser networking physics, ML validity, and one missing core requirement** that will break your demo if you start coding as-is.

## 1. Timeline vs. Infra Bloat (Highest Risk)

The plan is structured as a 72-hour build starting December 3, yet no application code is scaffolded and the December 6 morning submission leaves roughly 30–36 hours of actual build time. Attempting to wire PostgreSQL/Timescale, Redis, Docker Compose, a custom Chaos Proxy, a 3-model ML bakeoff, an Adaptive Gateway, a dual-client UI, and an Automated Benchmark Runner in that window almost guarantees an unfinished integration.

* **Database & cache overhead:** Running PostgreSQL and Redis adds schema migrations, container networking, and connection-handling bugs without improving the core demonstration. Replace both with SQLite (or in-memory state persisted to JSONL) for telemetry and benchmark runs.
* **Containerization timing:** Do not spend Day 1 debugging `docker-compose.yml`. Build and verify natively on localhost first, then wrap in a clean `docker-compose.yml` during the final 3 hours.



---

## 2. Unmet & Underspecified Problem Statement Requirements

Comparing your architecture against the seven required proactive adaptations in `SNH-WD-04` reveals three direct gaps:

* **Computation location is missing from the actual design:** The problem statement explicitly requires proactively modifying *computation location*, and your thesis mentions offloading computations locally in one sentence—but it disappears completely from the architecture diagram, component breakdown, metrics table, and execution plan. Add a concrete, visible switch inside your Field Incident Workspace (e.g., server-side search, priority scoring, and chart aggregation in `OPTIMAL` shifting to a local **Web Worker** over prefetched data in `CRITICAL_PREEMPT` / `OFFLINE_FIRST`, paired with a live `Compute: Server → Local Edge` indicator).
* **No Service Worker in the architecture:** Your diagram routes everything through an IndexedDB outbox, which only saves outgoing writes. Without a **Service Worker + Cache Storage** layer caching the app shell and prefetched assets, refreshing the page or navigating to a new route during `OFFLINE_FIRST` triggers the browser offline error screen.
* **Synchronization frequency is binary instead of adaptive:** Your FSM jumps from normal polling/WS straight to pausing background sync. Implement explicit frequency scaling across states (e.g., `2s` in `OPTIMAL` → `10s` in `DEGRADING_WARNING` → paused/local-only in `CRITICAL_PREEMPT` → token-bucket batch drain in `RECONCILING`).



---

## 3. Browser & Networking Traps That Will Break in Code

Several design choices conflict with how browsers and TCP actually behave under degraded links:

* **Client-side Zstd compression trap:** Native browser `CompressionStream` supports `gzip` and `deflate`, not `zstd`. Compressing outgoing mutation payloads with `zstd` forces you to ship a heavy WASM compressor to the client. Use native `CompressionStream('gzip')` for outgoing payloads plus **structural payload reduction** (JSON delta patches + dropping non-essential fields), which delivers larger, universally supported savings.
* **Sub-second micro-probes cause self-inflicted congestion:** Firing sub-second active probes over an already degrading link consumes the browser's 6-connection HTTP/1.1 pool (or adds head-of-line queuing on HTTP/2) and worsens the stall you are trying to avoid. Moreover, tiny ping packets measure RTT and jitter, *not* throughput slope. Switch to **passive telemetry first** (`PerformanceResourceTiming` API on real API/media transfers + WebSocket heartbeat skew every 1–2s), and automatically throttle down active probes once in `CRITICAL_PREEMPT`.
* **Speculative prefetching during degradation cannibalizes bandwidth:** Triggering prefetches in `DEGRADING_WARNING` means firing extra downloads right as available bandwidth is collapsing—which can starve the user's *active* request and hurt UX on false positives. Gate prefetching with a strict byte budget (only small JSON next-step state and low-res thumbnails, never high-res media) and attach an `AbortController` that kills in-flight prefetches the instant the user triggers a foreground action or state hits `CRITICAL_PREEMPT`.
* **Split-screen clients on the same origin will sabotage each other:** Running the Naive Baseline App and WebPulse App side by side against the same proxy host and port means both share the browser's per-origin connection pool, TCP socket (under HTTP/2), and Service Worker scope. The Baseline's stalled requests will choke WebPulse. Serve them on **separate origins/ports** (e.g., `localhost:4001` vs. `localhost:4002`) backed by two independent Chaos Proxy pipes synchronized to the same trace clock.
* **`onnxruntime-web` bundle bloat irony:** Loading multi-megabyte ONNX WASM binaries into a bandwidth-conscious web app is an easy target for judges inspecting the DevTools Network tab, and running inference on the main thread causes UI jank. Keep training on your RTX 4050, but export the trained model (e.g., LightGBM trees via JSON/TS walker or a small MLP/1D-CNN weight matrix) into a **<20 KB pure TypeScript forward pass inside a Web Worker**—giving you sub-millisecond inference with virtually zero payload cost.



---

## 4. ML & Benchmarking Flaws Technical Judges Will Catch

* **Circular synthetic validation:** If you train your model on traces generated by your own Chaos Proxy script and evaluate it on the same generator, you will get an inflated ~0.99 F1 that proves nothing beyond memorizing your ramp function. Train on **real-world open mobile/wireless throughput & RTT traces** (or noisy Markov/fading channel models with randomized ramp shapes) and evaluate on strictly held-out traces with unseen noise profiles.
* **The step-function blackout impossibility:** In your `Tunnel Blackout (15s)` scenario, if the Chaos Proxy drops bandwidth from 100% to 0% instantaneously with zero precursor signal, *no causal telemetry model can predict it 5–15 seconds ahead*. Make sure your tunnel scenario models a realistic physical fade (rising RTT, jitter spikes, and throughput decay for 8–12s before total loss), and explicitly state in your README that **gradual degradation is predicted proactively, while abrupt zero-warning blackouts are absorbed by instant offline fallback**.
* **Missing the Reactive PWA middle tier in implementation:** Section 3 promises a 3-way comparison (**Naive Baseline** vs. **Reactive Retry+Cache** vs. **WebPulse Predictive**), while Sections 2 and 4 only build Baseline vs. WebPulse. Without the Reactive tier, judges will ask why a standard PWA with retries isn't enough. Keep the 3-way benchmark so you can prove the exact advantage of prediction: a Reactive client still misses the pre-blackout prefetch window and stalls on the first uncached workflow step, whereas WebPulse prefetches and switches modes *before* the drop.



---

## 5. Offline Reconciliation & Chaos Proxy Edge Cases

* **Idempotency keys do not handle conflicts or poison pills:** Causal sequence IDs and idempotency keys stop duplicate writes on retry, but they do not resolve write-write conflicts if server state changed while offline. Worse, if mutation #3 out of 1,000 fails with a `400`/`409` error during `RECONCILING`, a naive FIFO drain loop will halt mutations #4 through #1,000 forever. Define a concrete conflict rule (e.g., field-level Last-Write-Wins or server-version check) and route rejected mutations to a **dead-letter/conflict list** so the remaining queue finishes draining.
* **Sleep-based proxy delays do not simulate bandwidth caps:** If the Chaos Proxy only wraps requests in `setTimeout`, it fakes latency but never reproduces mid-stream image stalls or throughput collapse. Build the proxy with **chunk-level token-bucket stream throttling** (capping bytes/second on response and request streams) plus configurable latency/jitter and mid-flight socket resets (`ECONNRESET`).



---

## Revised Lean Scope for the Next 36 Hours

| Component | Current Plan | Lean Fix to Ship on Time |
| --- | --- | --- |
| **Storage Stack** | PostgreSQL/Timescale + Redis + Docker Compose | SQLite (or in-memory + JSONL) locally; add Docker at the end |
| **ML Inference Runtime** | `onnxruntime-web` WASM | Train LightGBM / small 1D-CNN on RTX 4050; export weights to a <20 KB Web Worker TS runner |
| **Compression** | Zstd + Delta | Native browser `gzip` (`CompressionStream`) + JSON delta patches + field stripping |
| **Split-Screen Isolation** | Shared app/origin proxy | Two distinct ports (`4001` Baseline, `4002` WebPulse) driven by one synchronized trace clock |
| **Offline & Compute** | IndexedDB outbox only | Service Worker (app shell + asset cache) + IndexedDB WAL (with dead-letter queue) + Web Worker local compute toggle |
| **Benchmark Tiers** | Baseline vs. WebPulse in UI | Automated 3-way suite: Naive vs. Reactive PWA vs. WebPulse Predictive
