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
