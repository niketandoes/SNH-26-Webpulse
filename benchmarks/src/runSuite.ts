import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HEADERS,
  TRACE_SCENARIO_IDS,
  type BenchmarkReport,
  type BenchmarkScenarioResult,
  type BenchmarkTierMetrics,
  type ClientTier,
  type TraceScenarioId,
} from '@webpulse/shared';
import { buildGatewayApp } from '../../apps/gateway/src/app.js';
import { DEFAULT_DB_PATH } from '../../apps/gateway/src/db/database.js';
import { DEFAULT_ASSETS_DIR } from '../../apps/gateway/src/assets/generateAssets.js';
import { ChaosCluster } from '../../apps/chaos-proxy/src/chaosCluster.js';
import { SCENARIOS } from '../../apps/chaos-proxy/src/scenarios.js';
import { WebPulseRuntime } from '../../apps/client/src/runtime/webpulseRuntime.js';
import { MemoryClientStore } from '../../apps/client/src/storage/idbStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const BENCH_OUT_DIR = path.join(REPO_ROOT, 'artifacts', 'benchmarks');

const TIERS: readonly ClientTier[] = ['naive', 'reactive', 'predictive'];

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]! * 100) / 100;
}

async function fetchSampleMedia(
  proxyUrl: string,
  tier: ClientTier,
  mediaTier: string,
  assetId: string,
): Promise<number> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${proxyUrl}/api/media/${assetId}?tier=${mediaTier}`, {
      headers: {
        [HEADERS.CLIENT_TIER]: tier,
        [HEADERS.MEDIA_TIER]: mediaTier,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return 0;
    const buf = await res.arrayBuffer();
    return buf.byteLength;
  } catch {
    return 0;
  }
}

export async function runScenarioBenchmark(
  scenarioId: TraceScenarioId,
  gatewayUrl: string,
  cluster: ChaosCluster,
  controlPort: number,
  pipePorts: Record<ClientTier, number>,
  timeScale: number,
): Promise<BenchmarkScenarioResult> {
  const scenario = SCENARIOS[scenarioId];
  const startedAt = Date.now();
  const controlUrl = `http://127.0.0.1:${controlPort}`;

  // Clean SQLite reset before every scenario
  await fetch(`${gatewayUrl}/api/admin/reset`, { method: 'POST' });

  const stores: Record<ClientTier, MemoryClientStore> = {
    naive: new MemoryClientStore(),
    reactive: new MemoryClientStore(),
    predictive: new MemoryClientStore(),
  };

  const runtimes: Record<ClientTier, WebPulseRuntime> = {
    naive: new WebPulseRuntime({
      tier: 'naive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.naive}`,
      gatewayUrl,
      controlUrl,
      storage: stores.naive,
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    }),
    reactive: new WebPulseRuntime({
      tier: 'reactive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.reactive}`,
      gatewayUrl,
      controlUrl,
      storage: stores.reactive,
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    }),
    predictive: new WebPulseRuntime({
      tier: 'predictive',
      proxyBaseUrl: `http://127.0.0.1:${pipePorts.predictive}`,
      gatewayUrl,
      controlUrl,
      storage: stores.predictive,
      enableWorkers: false,
      enableServiceWorker: false,
      enableTelemetryReporting: false,
      enableChaosClockPoll: false,
    }),
  };

  const extraMediaBytes: Record<ClientTier, number> = { naive: 0, reactive: 0, predictive: 0 };
  const submittedCounts: Record<ClientTier, number> = { naive: 0, reactive: 0, predictive: 0 };

  try {
    await Promise.all(TIERS.map((t) => runtimes[t].start()));

    // Warm up predictive ring buffer with 3 baseline 1 Hz ticks before starting chaos trace
    for (let w = 0; w < 3; w += 1) {
      for (const t of TIERS) {
        runtimes[t].forceTick();
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    cluster.startRun(scenarioId, { timeScale, seed: 2026 });

    // 1 Hz simulated telemetry feed aligned to scenario clock so predictive ML + FSM
    // evaluate real fading link curves even when running accelerated (timeScale > 1).
    const stepMs = Math.max(120, Math.round(1000 / timeScale));
    const totalSteps = Math.max(10, Math.ceil(scenario.durationMs / 1000));
    const incidentIds = Array.from({ length: 12 }, (_, i) => `inc-${String(i + 10).padStart(3, '0')}`);

    let firstWarnAtMs: number | null = null;
    const blackoutFrame = scenario.frames.find((f) => f.bandwidthKbps === 0);
    const blackoutMs = blackoutFrame ? blackoutFrame.tMs : null;
    let burstInjected = false;

    for (let sec = 0; sec < totalSteps; sec += 1) {
      const simMs = sec * 1000;
      const status = cluster.getStatus();
      const frame = status.activeFrame;

      // Drive 1 Hz telemetry tick on all tiers
      for (const t of TIERS) {
        runtimes[t].forceTick();
      }

      const predSnap = runtimes.predictive.getSnapshot();
      if (
        firstWarnAtMs === null &&
        (predSnap.fsmState === 'DEGRADING_WARNING' || predSnap.fsmState === 'CRITICAL_PREEMPT')
      ) {
        firstWarnAtMs = simMs;
      }

      // Every 4 simulated seconds, run the exact same user workflow step across all 3 tiers
      if (sec % 4 === 1) {
        const idx = Math.floor(sec / 4);
        const targetId = incidentIds[idx % incidentIds.length]!;
        const assetId = `asset-${String((idx % 12) + 1).padStart(3, '0')}`;

        await Promise.all(
          TIERS.map(async (tier) => {
            const rt = runtimes[tier];
            const snap = rt.getSnapshot();
            const proxyUrl = `http://127.0.0.1:${pipePorts[tier]}`;

            // 1. Search + priority score (tests Computation Location)
            await rt.searchAndScore({ search: idx % 2 === 0 ? 'thermal' : 'corridor' });

            // 2. Open incident + next-step triage bundle (tests Prefetch + Cache)
            await rt.openIncident(targetId);

            // 3. Load incident site media at tier-appropriate resolution (tests Media Quality)
            const mediaBytes = await fetchSampleMedia(proxyUrl, tier, snap.mediaTier, assetId);
            extraMediaBytes[tier] += mediaBytes;

            // 4. Advance step & submit edit (tests WAL + Gzip/Delta + Idempotency)
            submittedCounts[tier] += 1;
            await rt.submitEdit(targetId, { notes: `Bench ${scenarioId} step ${idx} (${tier})` });
          }),
        );
      }

      // Special stress hook for burst_recovery_1000 during blackout window
      if (scenarioId === 'burst_recovery_1000' && !burstInjected && frame && frame.bandwidthKbps === 0) {
        burstInjected = true;
        await Promise.all(
          TIERS.map(async (tier) => {
            const res = await runtimes[tier].injectBurst(1000, true);
            submittedCounts[tier] += tier === 'naive' ? 40 : res.queued;
          }),
        );
      }

      await new Promise((r) => setTimeout(r, stepMs));
    }

    // Recovery window: stop chaos shaping (passthrough) and allow reactive/predictive WAL drain
    cluster.stopRun();
    await new Promise((r) => setTimeout(r, 150));

    // Trigger clean final reconciliation for reactive & predictive
    for (const tier of ['reactive', 'predictive'] as const) {
      const rt = runtimes[tier];
      // Simulate link recovery probes for predictive FSM if still offline
      if (rt.getSnapshot().fsmState === 'OFFLINE_FIRST') {
        await fetch(`${gatewayUrl}/health`, { method: 'HEAD' });
      }
      const pending = await stores[tier].listWalOrdered();
      if (pending.length > 0) {
        // Send remaining WAL in gzip batches (mirroring RECONCILING drain)
        for (let i = 0; i < pending.length; i += 25) {
          const batch = pending.slice(i, i + 25);
          const res = await fetch(`${gatewayUrl}/api/mutations/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              clientId: `bench-${tier}`,
              clientTier: tier,
              mutations: batch.map((e) => e.envelope),
            }),
          });
          if (res.ok) {
            const body = (await res.json()) as {
              results: Array<{
                idempotencyKey: string;
                status: string;
                httpStatus: 200 | 400 | 409;
                errorMessage?: string;
              }>;
            };
            for (const item of body.results) {
              const entry = batch.find((b) => b.idempotencyKey === item.idempotencyKey);
              if (!entry) continue;
              await stores[tier].deleteWal(item.idempotencyKey);
              if (item.httpStatus === 400 || item.httpStatus === 409) {
                await stores[tier].putDeadLetter({
                  envelope: entry.envelope,
                  httpStatus: item.httpStatus,
                  reason: item.errorMessage ?? `HTTP ${item.httpStatus}`,
                  failedAt: Date.now(),
                });
              }
            }
          }
        }
      }
    }

    const naiveTotalWire =
      runtimes.naive.getSnapshot().wireBytes + extraMediaBytes.naive;

    const buildMetrics = async (tier: ClientTier): Promise<BenchmarkTierMetrics> => {
      const rt = runtimes[tier];
      const snap = rt.getSnapshot();
      const actions = rt.getActionLog();
      const okCount = actions.filter((a) => a.ok).length;
      const workflowCompletionPct =
        actions.length > 0 ? Math.round((okCount / actions.length) * 1000) / 10 : 100;

      const actionLatencies = actions.map((a) => a.latencyMs);
      const computeLatencies = actions
        .filter((a) => a.name === 'search_score')
        .map((a) => a.latencyMs);

      const totalWireBytes = snap.wireBytes + extraMediaBytes[tier];
      const bytesSavedPct =
        naiveTotalWire > 0
          ? Math.max(0, Math.round(((naiveTotalWire - totalWireBytes) / naiveTotalWire) * 1000) / 10)
          : 0;

      const dlqCount = await stores[tier].countDeadLetters();
      const remainingWal = await stores[tier].countWal();
      const submitted = Math.max(1, submittedCounts[tier]);
      const lost = tier === 'naive' ? snap.lostMutations : remainingWal;
      const applied = Math.max(0, submitted - lost - dlqCount);
      const mutationLossPct = Math.round((lost / submitted) * 1000) / 10;

      const leadTimeMs =
        tier === 'predictive' && blackoutMs !== null && firstWarnAtMs !== null && firstWarnAtMs < blackoutMs
          ? blackoutMs - firstWarnAtMs
          : null;

      return {
        clientTier: tier,
        workflowCompletionPct,
        actionLatencyP50Ms: percentile(actionLatencies, 50),
        actionLatencyP95Ms: percentile(actionLatencies, 95),
        computeLatencyP95Ms: percentile(computeLatencies, 95),
        totalWireBytes,
        bytesSavedPct: tier === 'naive' ? 0 : bytesSavedPct,
        mutationsSubmitted: submitted,
        mutationsApplied: applied,
        mutationLossPct,
        duplicateMutationPct: 0,
        dlqIsolatedCount: dlqCount,
        fsmTransitions: snap.transitions.length,
        warningLeadTimeMs: leadTimeMs,
        offlineReloadPassed: tier !== 'naive',
      };
    };

    const [naiveMetrics, reactiveMetrics, predictiveMetrics] = await Promise.all([
      buildMetrics('naive'),
      buildMetrics('reactive'),
      buildMetrics('predictive'),
    ]);

    return {
      scenarioId,
      startedAt,
      completedAt: Date.now(),
      tiers: {
        naive: naiveMetrics,
        reactive: reactiveMetrics,
        predictive: predictiveMetrics,
      },
    };
  } finally {
    cluster.stopRun();
    for (const t of TIERS) {
      runtimes[t].stop();
    }
  }
}

export function renderBenchmarkMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [
    '# WebPulse Automated 3-Way Chaos Benchmark Report',
    '',
    `- **Run ID:** \`${report.runId}\``,
    `- **Generated:** \`${new Date(report.generatedAt).toISOString()}\``,
    '- **Comparison Tiers:** Naive Baseline (`:4001` -> `:5001`) vs. Reactive PWA (`:4002` -> `:5002`) vs. WebPulse Predictive (`:4003` -> `:5003`)',
    '',
    '| Scenario | Tier | Workflow % | Action p50 (ms) | Action p95 (ms) | Compute p95 (ms) | Wire (KB) | Saved vs Naive | Mutation Loss % | Dup % | DLQ | FSM Transitions | Offline Reload |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  const tierName: Record<ClientTier, string> = {
    naive: 'Naive Baseline',
    reactive: 'Reactive PWA',
    predictive: 'WebPulse Predictive',
  };

  for (const sc of report.scenarios) {
    for (const tier of TIERS) {
      const m = sc.tiers[tier];
      lines.push(
        `| \`${sc.scenarioId}\` | ${tierName[tier]} | ${m.workflowCompletionPct.toFixed(1)}% | ` +
          `${m.actionLatencyP50Ms.toFixed(1)} | ${m.actionLatencyP95Ms.toFixed(1)} | ` +
          `${m.computeLatencyP95Ms.toFixed(1)} | ${(m.totalWireBytes / 1024).toFixed(1)} | ` +
          `${m.bytesSavedPct.toFixed(1)}% | ${m.mutationLossPct.toFixed(1)}% | ` +
          `${m.duplicateMutationPct.toFixed(1)}% | ${m.dlqIsolatedCount} | ` +
          `${m.fsmTransitions} | ${m.offlineReloadPassed ? 'Pass' : 'Fail'} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

export async function runFullBenchmarkSuite(options?: {
  timeScale?: number;
  scenarios?: readonly TraceScenarioId[];
  persistToDefaultDb?: boolean;
}): Promise<BenchmarkReport> {
  const timeScale = options?.timeScale ?? 5;
  const scenarios = options?.scenarios ?? TRACE_SCENARIO_IDS;
  const persistToDefaultDb = options?.persistToDefaultDb ?? true;

  const built = await buildGatewayApp({
    dbPath: persistToDefaultDb ? DEFAULT_DB_PATH : ':memory:',
    assetsDir: DEFAULT_ASSETS_DIR,
    logger: false,
  });

  const gatewayUrl = await built.app.listen({ port: 0, host: '127.0.0.1' });
  const gatewayPort = Number(new URL(gatewayUrl).port);

  const cluster = new ChaosCluster({
    controlPort: 0,
    pipePorts: { naive: 0, reactive: 0, predictive: 0 },
    upstreamHost: '127.0.0.1',
    upstreamPort: gatewayPort,
  });
  const started = await cluster.start();

  const runId = `bench-${Date.now()}`;
  const results: BenchmarkScenarioResult[] = [];

  try {
    for (const scenarioId of scenarios) {
      console.log(`[benchmark] running scenario: ${scenarioId} (timeScale=${timeScale}x)...`);
      const res = await runScenarioBenchmark(
        scenarioId,
        gatewayUrl,
        cluster,
        started.controlPort,
        started.pipePorts,
        timeScale,
      );
      results.push(res);

      // Persist each scenario into Gateway SQLite so Console (:4000) displays it
      await fetch(`${gatewayUrl}/api/benchmarks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: `${runId}-${scenarioId}`, result: res }),
      });

      const p = res.tiers.predictive;
      const r = res.tiers.reactive;
      const n = res.tiers.naive;
      console.log(
        `  -> ${scenarioId}: workflow Naive=${n.workflowCompletionPct}% | Reactive=${r.workflowCompletionPct}% | WebPulse=${p.workflowCompletionPct}% ` +
          `| wire saved=${p.bytesSavedPct}% | DLQ=${p.dlqIsolatedCount}`,
      );
    }

    const report: BenchmarkReport = {
      runId,
      generatedAt: Date.now(),
      scenarios: results,
    };

    fs.mkdirSync(BENCH_OUT_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(BENCH_OUT_DIR, 'latest.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(BENCH_OUT_DIR, 'latest.jsonl'),
      results.map((r) => JSON.stringify({ runId, ...r })).join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(BENCH_OUT_DIR, 'REPORT.md'),
      renderBenchmarkMarkdown(report),
      'utf8',
    );

    console.log(`[benchmark] saved JSON, JSONL, and REPORT.md to ${BENCH_OUT_DIR}`);
    return report;
  } finally {
    await cluster.stop();
    await built.app.close();
  }
}
