# WebPulse (`SNH-WD-04`) — 3-Minute Technical Walkthrough Script

## Pre-Demo Checklist
1. Start the full stack locally (`npm run db:reset && npm run dev:all`) or via Docker (`docker compose up --build`).
2. Open **`http://localhost:4000`** (Observability & Split-Screen Race Console) in Chrome.
3. Confirm both header status pills are green: **`Chaos :5000`** and **`Gateway :6000`**, and all 3 isolated iframes (`:4001` Naive, `:4002` Reactive PWA, `:4003` WebPulse Predictive) show 72 loaded incidents.

---

## Beat 1 (0:00 – 0:35) — Architecture Isolation & Zero-Bloat Edge ML Proof
- Point to the 3 isolated iframe origins (`localhost:4001 -> pipe :5001`, `localhost:4002 -> pipe :5002`, `localhost:4003 -> pipe :5003`) sharing one Master Trace Clock (`:5000`) so Naive stalls can never pollute WebPulse's TCP pool or Service Worker scope.
- Briefly flash Chrome DevTools **Network** tab on `:4003`: highlight **`predictor.worker`** (`7.88 KB` / `3.89 KB` gzip) and **`compute.worker`** (`2.22 KB`) — **zero `onnxruntime-web` WASM or Zstd WASM bloat**.

## Beat 2 (0:35 – 1:25) — Live `tunnel_fade_15s` Proactive Prediction & 7-Lever Adaptation
- Select **`Tunnel Fade (10s precursor + 15s blackout)`** and click **`Start synchronized race`**.
- Watch the live **Network ground truth vs. prediction** charts:
  - As RTT rises and throughput decays during seconds `10–20s`, **`P(degrade 5–15s)`** crosses `warn (0.30)` and `crit (0.60)` **before link loss**, lighting up top drivers (`RTT slope up`, `Throughput slope down`).
  - Point out all 7 levers activating live in WebPulse's HUD (`:4003`):
    1. **Prefetch** fills within its `250 KB` budget (compact JSON + thumbnails only) and aborts immediately on foreground clicks.
    2. **Sync** scales `2s -> 10s -> Paused`.
    3. **Media** downgrades `high -> medium -> thumbnail -> text-only`.
    4. **Gzip + Delta** compression climbs (`86.2%` wire savings vs. Naive).
    5. **Compute** automatically flips **`Compute: Server -> Local Edge`** (`< 1 ms` local execution) before the blackout hits.

## Beat 3 (1:25 – 2:05) — Surviving Total `0 kbps` Blackout + Hard Page Reload
- While the trace is inside the **`0 kbps` tunnel blackout**:
  - In **WebPulse (`:4003`)**: type in Search / drag priority sliders (instant `Local Edge` chart recompute), open an incident, advance a triage step, and submit a field note (queued durably in IndexedDB WAL).
  - Open `http://localhost:4003` in a tab and press **Reload (`Ctrl+R`)** mid-blackout: the **Service Worker (`webpulse-shell-v1`)** serves the full app cleanly with zero Chrome offline dinosaur screen, whereas Naive (`:4001`) crashes and Reactive PWA (`:4002`) stalls on server-only compute and uncached workflow steps.

## Beat 4 (2:05 – 2:35) — 1,000-Mutation Burst + Poison-Pill `409`/`400` DLQ Isolation
- Click **`Inject 1,000 mutations + poison pills`** during degradation/blackout, then let the link recover into **`RECONCILING`**.
- Show WebPulse draining `998` valid mutations cleanly via gzip-compressed token-bucket batches while isolating `#3 (HTTP 409 conflict)` and `#17 (HTTP 400 malformed)` into the **Outbox / Conflicts (`DLQ 2`)** native `<dialog>` inspector—zero queue stalls, zero lost mutations, zero duplicates. Click **Rebase and retry** on the `409` item to resolve it cleanly.

## Beat 5 (2:35 – 3:00) — Frozen 3-Way Benchmarks & Honest Physics Boundary
- Scroll to the **Benchmark Reports** panel (populated in SQLite by `npm run benchmark:all`) and call out the headline numbers:
  - **100% workflow continuity** across all 6 scenarios (vs. `61.9%–97.8%` Naive and `76.2%–100%` Reactive PWA).
  - **`71.5%–96.4%` wire byte reduction** vs. Naive.
  - Honest scope distinction: gradual physical fades are predicted `5–15s` ahead (trained on **40 real Ghent 4G/LTE logs + 36 stochastic traces**, `0.8337` ROC-AUC, `6.0s` median lead time), while zero-warning abrupt step blackouts are absorbed instantly (`0.12 ms`) by offline-first fallback.
