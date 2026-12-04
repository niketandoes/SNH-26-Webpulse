# Sub-Plan 4 — Field Incident Workspace UI & Isolated 3-Tier Clients

> **Parent Plan:** [MASTER_PLAN.md](./MASTER_PLAN.md)  
> **Work Packages:** `4A`, `4B`, `4C`  
> **Primary Objective:** Build a realistic, bandwidth- and mutation-sensitive **Field Incident & Asset Triage Workspace**, serve it as **three isolated origin builds** (Naive Baseline, Reactive PWA, WebPulse Predictive) sharing the exact same UI/API contract, and provide a live **Observability & Split-Screen Race Console**.

---

## Work Package 4A — Shared Field Incident & Asset Triage Workspace (`apps/client`)

### Work To Be Done
1. **Why this host workflow:** Network degradation must visibly and measurably hurt a conventional app. The workspace combines heavy media, live status sync, interactive analytics/search compute, and multi-step write mutations:
   - **Incident Queue & Triage Board:** Live-synced list of field incidents with severity badges, SLA countdowns, and sector filters.
   - **Interactive Search, Priority Scoring & Analytics Panel (Lever 7 showcase):** Search bar, priority weight sliders (severity weight vs. SLA urgency vs. asset criticality), and live severity/sector aggregation charts—powered by the Compute Router (`Server` vs. `Local Edge Web Worker`).
   - **Incident Detail & Site Media Viewer (Levers 1 & 4 showcase):** Displays high-resolution site inspection photos/maps (`<AdaptiveMedia />`) alongside a multi-step inspection checklist (`Step 1: Safety Check → Step 2: Damage Assessment → Step 3: Dispatch & Sign-off`) where "Next Step" is the concrete target of proactive prefetching.
   - **Multi-Step Mutation & Triage Editor (Levers 2, 5, 6 showcase):** Allows updating status, assignee, severity, notes, and checklist items—including an optional "Strict Version Lock" toggle to demonstrate `409` conflict routing to the Dead-Letter Queue (DLQ).
2. **Embedded Runtime Adaptation HUD (Compact Top Status Bar inside the Workspace):**
   - Clearly displays live runtime state without cluttering the workspace:
     - **Client Tier Badge:** `Naive Baseline (:4001)` | `Reactive PWA (:4002)` | `WebPulse Predictive (:4003)`
     - **FSM State Pill:** `OPTIMAL` / `DEGRADING_WARNING` / `CRITICAL_PREEMPT` / `OFFLINE_FIRST` / `RECONCILING`
     - **Predicted Degradation Risk:** `P(degrade 5–15s): 0.82` + top driver pills (`RTT slope ↑`, `Throughput ↓`)
     - **Compute Location Indicator:** **`Compute: Server`** ↔ **`Compute: Local Edge`** (with execution ms)
     - **Sync Frequency Badge:** `Sync: 2s` → `10s` → `Paused` → `Draining`
     - **Media & Compression Badge:** `Media: high → thumb` | `Gzip+Delta Saved: 74%`
     - **Prefetch & Outbox Counter:** `Prefetch: 142/250 KB` | `WAL: 12` | `DLQ: 1` (clickable modal to inspect/resolve conflicts)
3. **Deterministic Automation Hook (`window.__WEBPULSE_HARNESS__`):**
   - Exposes a lightweight programmatic action hook so the Automated Benchmark Runner (Sub-Plan 5) can execute identical scripted user workflows (browse → search/re-score → open incident → advance triage step → submit mutations → reload page) across all 3 client tiers deterministically.

### Deliverable & Acceptance Gate
- Complete interactive Field Incident Workspace works end-to-end against Gateway (`:6000`) with clean, responsive, low-clutter visual design.
- All 7 adaptation levers have visible UI reflection in the HUD.

---

## Work Package 4B — Three Isolated Origin Builds (`:4001`, `:4002`, `:4003`)

### Work To Be Done
1. **Strict Origin & Proxy Isolation (Zero Shared Connection Pool or SW Scope):**
   - Serve the *exact same* Workspace UI code on three distinct local origins, each wired to its own Chaos Proxy pipe:

| Origin | Tier Flag (`VITE_CLIENT_TIER`) | Chaos Proxy Pipe | Service Worker | ML Predictor & FSM | Proactive Prefetch | Media & Gzip/Delta | Adaptive Sync | Local Compute Worker | IndexedDB WAL + DLQ |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `http://localhost:4001` | `naive` | `:5001` | Off | Off | Off | Off (`high`, full JSON) | Fixed `2s` | Off (Server only) | Off (fails on drop) |
| `http://localhost:4002` | `reactive` | `:5002` | **On** (App shell + reactive cache) | Off (reacts only on timeout/error) | Off | Off (retries full requests) | Fixed `2s` (retries on fail) | Off (Server only, fails/stalls offline) | Reactive retry outbox (starts *after* failure) |
| `http://localhost:4003` | `predictive` | `:5003` | **On** (Shell + prefetch + tiered media) | **On** (<20 KB Worker + Hysteresis FSM) | **On** (Budgeted + `AbortController`) | **On** (Tiered + `gzip` + delta) | **On** (`2s → 10s → paused → drain`) | **On** (`Server ↔ Local Edge`) | **On** (Proactive WAL + LWW/409 DLQ) |

2. **Why the Reactive PWA Tier (`:4002`) Matters:**
   - Directly proves to technical evaluators why standard offline PWA patterns are insufficient:
     - When `tunnel_fade_15s` begins, **Reactive PWA** keeps requesting `high` media and full JSON during the 10s fade, never prefetches the next triage step before the blackout, stalls waiting for server compute timeouts during degradation, and only falls back *after* a request times out.
     - **WebPulse Predictive** detects the fade 6–10s early, prefetches the next triage bundle + thumbnails under budget, downgrades media/payloads, shifts compute to Local Edge, and transitions to `OFFLINE_FIRST` with **zero user-facing stall**.
3. **Out-of-Band Telemetry Reporting:**
   - Clients batch their observability snapshots directly to Gateway `:6000/api/telemetry/batch` (bypassing the Chaos Proxy pipes) so the Observability Console sees real-time client state *even while a client's data pipe is in total `0 kbps` blackout* without distorting benchmark traffic.

### Deliverable & Acceptance Gate
- All three origins boot cleanly simultaneously (`4001`, `4002`, `4003`).
- Chrome DevTools verifies:
  - Separate Service Worker registrations (`4001` has none; `4002` and `4003` are independent).
  - Separate TCP connections to `5001`, `5002`, and `5003`.
  - Under `4003`, Network tab shows `<20 KB` ML worker script (zero multi-MB WASM downloads).

---

## Work Package 4C — Observability & Split-Screen Race Console (`apps/console`, `:4000`)

### Work To Be Done
1. **Scenario & Trace Control Bar:**
   - Dropdown to pick any deterministic Chaos Proxy scenario (`tunnel_fade_15s`, `abrupt_blackout_15s`, `subway_flapping`, `congestion_ramp`, `high_packet_loss`, `burst_recovery_1000`).
   - Controls: **Start Synchronized Race**, **Reset DB & Clients**, **Inject 1,000-Mutation Burst + Poison Pill**, and **Trigger Scripted Workflow Across All Tiers**.
2. **Live Split-Screen Comparison View:**
   - Embeds side-by-side iframes (with quick toggle between **2-Way Race: Naive vs. WebPulse** and **3-Way Race: Naive vs. Reactive PWA vs. WebPulse**) pointing to the *separate origins* `http://localhost:4001`, `http://localhost:4002`, and `http://localhost:4003`—visually clean while maintaining 100% browser origin/socket/SW isolation.
3. **Real-Time Telemetry Charts & Adaptation Timeline:**
   - **Chart 1 (Network Ground Truth vs. Prediction):** Live trace bandwidth (`kbps`) and RTT (`ms`) from Chaos Proxy overlaid with WebPulse's $P(\text{degrade})$ curve, hysteresis thresholds ($\theta_{\text{warn}}$, $\theta_{\text{crit}}$), and vertical FSM state transition markers showing the exact **warning lead time** before blackout.
   - **Chart 2 (3-Tier Live UX & Efficiency Comparison):** Live p95 action latency (`ms`), cumulative bytes transferred (`KB`), workflow step completion count, active compute locus (`Server` vs. `Local Edge`), and WAL/DLQ queue depth across Naive, Reactive PWA, and WebPulse.
4. **Benchmark Report Viewer & Export:**
   - Displays persisted automated benchmark runs from SQLite and allows one-click download of frozen JSON and Markdown reports.

### Deliverable & Acceptance Gate
- Starting `tunnel_fade_15s` from Console (`4000`) visibly drives identical network degradation across all embedded client origins simultaneously, with live synchronized charts showing WebPulse's early warning lead time, `Compute: Server → Local Edge` transition, byte savings, and zero-stall workflow completion.
