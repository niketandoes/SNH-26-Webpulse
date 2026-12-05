import { useMemo, useRef, useState } from 'react';
import { PORTS, type ClientTier, type FsmState, type TelemetrySnapshot } from '@webpulse/shared';
import { CHAOS_URL, GATEWAY_URL, useLiveData, type ClientStatusMsg } from './useLiveData.js';
import { LineChart, type ChartMarker } from './LineChart.js';
import { BenchmarkViewer } from './BenchmarkViewer.js';

interface TierMeta {
  tier: ClientTier;
  label: string;
  port: number;
  color: string;
  badge: string;
}

const TIERS: TierMeta[] = [
  { tier: 'naive', label: 'Naive Baseline', port: PORTS.CLIENT_NAIVE, color: '#f87171', badge: 'border-red-400/50 text-red-300' },
  { tier: 'reactive', label: 'Reactive PWA', port: PORTS.CLIENT_REACTIVE, color: '#fbbf24', badge: 'border-amber-400/50 text-amber-300' },
  { tier: 'predictive', label: 'WebPulse Predictive', port: PORTS.CLIENT_PREDICTIVE, color: '#34d399', badge: 'border-emerald-400/50 text-emerald-300' },
];

const SCENARIO_OPTIONS = [
  ['tunnel_fade_15s', 'Tunnel Fade (10s precursor + 15s blackout)'],
  ['abrupt_blackout_15s', 'Abrupt Zero-Warning Blackout (15s)'],
  ['subway_flapping', 'Subway Flapping (hysteresis stress)'],
  ['congestion_ramp', 'Congestion Ramp (15 Mbps to 64 kbps)'],
  ['high_packet_loss', 'High Packet Loss (15%)'],
  ['burst_recovery_1000', '1,000-Event Burst Recovery'],
] as const;

const STATE_COLOR: Record<FsmState, string> = {
  OPTIMAL: '#34d399',
  DEGRADING_WARNING: '#fbbf24',
  CRITICAL_PREEMPT: '#fb923c',
  OFFLINE_FIRST: '#f87171',
  RECONCILING: '#38bdf8',
};

const STATE_SHORT: Record<FsmState, string> = {
  OPTIMAL: 'OPT',
  DEGRADING_WARNING: 'WARN',
  CRITICAL_PREEMPT: 'CRIT',
  OFFLINE_FIRST: 'OFFLINE',
  RECONCILING: 'RECON',
};

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
}

function Pill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${
        ok ? 'border-emerald-500/40 text-emerald-300' : 'border-red-500/40 text-red-300'
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-red-400'}`} />
      {label}
    </span>
  );
}

function TierCard({
  meta,
  latest,
  status,
  series,
}: {
  meta: TierMeta;
  latest: TelemetrySnapshot | undefined;
  status: ClientStatusMsg | undefined;
  series: TelemetrySnapshot[];
}) {
  const computeP95 = p95(series.filter((e) => e.computeMs > 0).map((e) => e.computeMs));
  const wireKb = latest ? (latest.bytesTx + latest.bytesRx) / 1024 : 0;
  const rawKb = latest ? latest.rawBytesBeforeOpt / 1024 : 0;
  const wf = status?.workflow;

  const rows: Array<[string, string]> = [
    ['FSM state', latest ? latest.fsmState : '-'],
    ['Compute locus', latest ? (latest.computeLocus === 'local-edge' ? 'Local Edge' : 'Server') : '-'],
    ['Compute p95', computeP95 > 0 ? `${computeP95.toFixed(1)} ms` : '-'],
    ['Sync', latest ? (latest.syncMode === 'paused' ? 'Paused' : latest.syncMode === 'draining' ? 'Draining' : `${latest.syncIntervalMs / 1000}s`) : '-'],
    ['Media tier', latest ? latest.mediaTier : '-'],
    ['Wire transferred', `${wireKb.toFixed(0)} KB${rawKb > 0 ? ` (raw ${rawKb.toFixed(0)} KB)` : ''}`],
    ['WAL / DLQ', latest ? `${latest.walDepth} / ${latest.dlqDepth}` : '-'],
    ['Workflow steps', wf ? `${wf.stepsCompleted} ok / ${wf.stepsFailed} failed (${wf.cyclesDone}/${wf.cyclesTotal})` : '-'],
    ['Lost mutations', status ? String(status.lostMutations) : '-'],
  ];

  return (
    <article className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <h3 className={`mb-2 inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${meta.badge}`}>
        {meta.label}
      </h3>
      <dl className="space-y-1">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3 text-[11px]">
            <dt className="text-slate-500">{k}</dt>
            <dd className="truncate text-right font-mono text-slate-200">{v}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

export default function App() {
  const { chaos, history, telemetry, chaosUp, gatewayUp, clientStatus, clearLive } = useLiveData();
  const [scenarioId, setScenarioId] = useState<string>('tunnel_fade_15s');
  const [timeScale, setTimeScale] = useState(1);
  const [threeWay, setThreeWay] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const frames = useRef<Partial<Record<ClientTier, HTMLIFrameElement | null>>>({});

  const visibleTiers = threeWay ? TIERS : TIERS.filter((t) => t.tier !== 'reactive');

  const post = (tier: ClientTier, message: Record<string, unknown>) => {
    const meta = TIERS.find((t) => t.tier === tier);
    frames.current[tier]?.contentWindow?.postMessage(message, `http://localhost:${meta?.port}`);
  };
  const postAll = (message: Record<string, unknown>) => {
    for (const t of TIERS) post(t.tier, message);
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice(`${label} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    } finally {
      setBusy(null);
    }
  };

  const startRace = () =>
    run('Start race', async () => {
      clearLive();
      const runId = `race-${scenarioId}-${Date.now()}`;
      const res = await fetch(`${CHAOS_URL}/run/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId, runId, timeScale }),
      });
      if (!res.ok) throw new Error(`chaos proxy responded ${res.status}`);
      const snap = (await res.json()) as { elapsedMs: number };
      void snap;
      const durationMs = 60_000;
      const intervalMs = 2500;
      const cycles = Math.ceil(durationMs / timeScale / intervalMs);
      window.setTimeout(() => postAll({ type: 'webpulse:run_workflow', options: { cycles, intervalMs } }), 400);
    });

  const stopRace = () =>
    run('Stop race', async () => {
      postAll({ type: 'webpulse:cancel_workflow' });
      await fetch(`${CHAOS_URL}/run/stop`, { method: 'POST' });
    });

  const resetAll = () =>
    run('Reset', async () => {
      postAll({ type: 'webpulse:cancel_workflow' });
      await fetch(`${CHAOS_URL}/run/reset`, { method: 'POST' });
      await fetch(`${GATEWAY_URL}/api/admin/reset`, { method: 'POST' });
      clearLive();
      postAll({ type: 'webpulse:reset' });
    });

  const injectBurst = () =>
    run('Inject burst', async () => {
      postAll({ type: 'webpulse:inject_burst', count: 1000, poison: true });
    });

  // Derived chart data ----------------------------------------------------------
  const scenarioDurationMs = useMemo(() => {
    const dur: Record<string, number> = {
      tunnel_fade_15s: 50_000,
      abrupt_blackout_15s: 45_000,
      subway_flapping: 60_000,
      congestion_ramp: 60_000,
      high_packet_loss: 55_000,
      burst_recovery_1000: 55_000,
    };
    return dur[chaos?.scenarioId ?? scenarioId] ?? 60_000;
  }, [chaos?.scenarioId, scenarioId]);

  const predictive = telemetry.predictive;

  const { markers, leadTimeSec, blackoutAtMs } = useMemo(() => {
    const m: ChartMarker[] = [];
    let prev: FsmState | null = null;
    let firstWarn: number | null = null;
    for (const ev of predictive) {
      if (ev.fsmState !== prev) {
        m.push({ x: ev.tsMs, label: STATE_SHORT[ev.fsmState], color: STATE_COLOR[ev.fsmState] });
        if (
          firstWarn === null &&
          (ev.fsmState === 'DEGRADING_WARNING' || ev.fsmState === 'CRITICAL_PREEMPT')
        ) {
          firstWarn = ev.tsMs;
        }
        prev = ev.fsmState;
      }
    }
    const blackout = history.find((h) => h.bw === 0)?.tMs ?? null;
    if (blackout !== null) {
      m.push({ x: blackout, label: 'LINK LOST', color: '#f87171' });
    }
    const lead = blackout !== null && firstWarn !== null && firstWarn < blackout ? (blackout - firstWarn) / 1000 : null;
    return { markers: m, leadTimeSec: lead, blackoutAtMs: blackout };
  }, [predictive, history]);

  const xMax = Math.max(1000, scenarioDurationMs);

  return (
    <div className="min-h-dvh bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 px-5 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-base font-semibold tracking-tight">WebPulse Observability and Race Console</h1>
          <span className="rounded-full border border-slate-700 px-2 py-0.5 font-mono text-[10px] text-slate-400">
            SNH-WD-04
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Pill ok={chaosUp} label={`Chaos :${PORTS.CHAOS_CONTROL}`} />
            <Pill ok={gatewayUp} label={`Gateway :${PORTS.GATEWAY}`} />
          </div>
        </div>
      </header>

      <main className="space-y-5 p-5">
        <section aria-label="Scenario controls" className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <label className="min-w-64 flex-1 space-y-1 text-[11px] text-slate-400">
            Chaos scenario
            <select
              value={scenarioId}
              onChange={(e) => setScenarioId(e.target.value)}
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-2 text-xs text-slate-100"
            >
              {SCENARIO_OPTIONS.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="w-24 space-y-1 text-[11px] text-slate-400">
            Time scale
            <input
              type="number"
              min={1}
              max={10}
              step={1}
              value={timeScale}
              onChange={(e) => setTimeScale(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
              className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-2 text-xs text-slate-100"
            />
          </label>
          <button
            type="button"
            disabled={busy !== null || !chaosUp}
            onClick={() => void startRace()}
            className="rounded-md bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            Start synchronized race
          </button>
          <button
            type="button"
            disabled={busy !== null || !chaosUp}
            onClick={() => void stopRace()}
            className="rounded-md border border-slate-600 px-4 py-2 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            Stop
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void injectBurst()}
            className="rounded-md border border-orange-500/60 px-4 py-2 text-xs text-orange-300 hover:bg-orange-500/10 disabled:opacity-50"
          >
            Inject 1,000 mutations + poison pills
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void resetAll()}
            className="rounded-md border border-red-500/50 px-4 py-2 text-xs text-red-300 hover:bg-red-500/10 disabled:opacity-50"
          >
            Reset DB and clients
          </button>
          <label className="flex items-center gap-2 pb-2 text-[11px] text-slate-400">
            <input type="checkbox" checked={threeWay} onChange={(e) => setThreeWay(e.target.checked)} />
            3-way race (include Reactive PWA)
          </label>
          {notice && <p className="w-full text-xs text-red-300">{notice}</p>}
          <p className="w-full font-mono text-[11px] text-slate-500">
            {chaos?.running
              ? `Running ${chaos.scenarioId} | t = ${(chaos.elapsedMs / 1000).toFixed(1)}s | link ${chaos.activeFrame?.bandwidthKbps ?? 0} kbps, ${chaos.activeFrame?.latencyMs ?? 0} ms`
              : 'Idle. Pick a scenario and start a synchronized race across all isolated client origins.'}
          </p>
        </section>

        <section
          aria-label="Split-screen race"
          className={`grid gap-3 ${threeWay ? 'xl:grid-cols-3' : 'xl:grid-cols-2'}`}
        >
          {visibleTiers.map((t) => (
            <div key={t.tier} className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60">
              <div className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5">
                <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${t.badge}`}>{t.label}</span>
                <span className="font-mono text-[10px] text-slate-500">
                  localhost:{t.port} {'->'} pipe :{5000 + (t.port - 4000)}
                </span>
              </div>
              <iframe
                ref={(el) => {
                  frames.current[t.tier] = el;
                }}
                title={`${t.label} client`}
                src={`http://localhost:${t.port}`}
                className="h-[640px] w-full bg-slate-950"
              />
            </div>
          ))}
        </section>

        <section aria-label="Live telemetry charts" className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Network ground truth vs. prediction
            </h2>
            {leadTimeSec !== null ? (
              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-0.5 font-mono text-[11px] text-emerald-300">
                WebPulse warning lead time: {leadTimeSec.toFixed(1)}s before link loss
              </span>
            ) : blackoutAtMs !== null ? (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-0.5 font-mono text-[11px] text-amber-300">
                No pre-blackout warning (zero-precursor drop absorbed by offline-first fallback)
              </span>
            ) : null}
          </div>
          <div className="grid gap-3 xl:grid-cols-3">
            <LineChart
              title="Link bandwidth (log scale)"
              yMax={20000}
              yLog
              yUnit=" kbps"
              xMax={xMax}
              markers={markers}
              series={[{ id: 'bw', label: 'bandwidth', color: '#38bdf8', points: history.map((h) => [h.tMs, h.bw]) }]}
              hlines={[{ y: 250, label: 'degrade threshold 250 kbps', color: '#f87171' }]}
            />
            <LineChart
              title="Link latency"
              yMax={700}
              yUnit=" ms"
              xMax={xMax}
              series={[
                { id: 'rtt', label: 'trace RTT', color: '#a78bfa', points: history.map((h) => [h.tMs, h.rtt]) },
                {
                  id: 'crtt',
                  label: 'WebPulse measured RTT',
                  color: '#34d399',
                  points: predictive.map((e) => [e.tsMs, Math.min(700, e.rttMs)]),
                },
              ]}
            />
            <LineChart
              title="P(degradation in 5-15s) + FSM states"
              yMax={1}
              xMax={xMax}
              markers={markers}
              series={[
                { id: 'p', label: 'P(degrade)', color: '#fbbf24', points: predictive.map((e) => [e.tsMs, e.pDegrade]) },
              ]}
              hlines={[
                { y: 0.3, label: 'warn 0.30', color: '#fbbf24' },
                { y: 0.6, label: 'crit 0.60', color: '#fb923c' },
              ]}
            />
          </div>
        </section>

        <section aria-label="Three-tier comparison" className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Live UX and efficiency comparison
          </h2>
          <div className="grid gap-3 md:grid-cols-3">
            {TIERS.map((t) => (
              <TierCard
                key={t.tier}
                meta={t}
                latest={telemetry[t.tier][telemetry[t.tier].length - 1]}
                status={clientStatus[t.tier]}
                series={telemetry[t.tier]}
              />
            ))}
          </div>
          <LineChart
            title="Cumulative wire bytes per tier"
            yMax={Math.max(
              50,
              ...TIERS.flatMap((t) => telemetry[t.tier].map((e) => (e.bytesTx + e.bytesRx) / 1024)),
            )}
            yUnit=" KB"
            xMax={xMax}
            height={140}
            series={TIERS.map((t) => ({
              id: t.tier,
              label: t.label,
              color: t.color,
              points: telemetry[t.tier].map((e) => [e.tsMs, (e.bytesTx + e.bytesRx) / 1024] as [number, number]),
            }))}
          />
        </section>

        <BenchmarkViewer />
      </main>
    </div>
  );
}
