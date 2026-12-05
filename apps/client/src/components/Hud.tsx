import type { ClientTier, FsmState } from '@webpulse/shared';
import { useSnapshot } from '../state/RuntimeContext.js';

const STATE_STYLE: Record<FsmState, string> = {
  OPTIMAL: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300',
  DEGRADING_WARNING: 'border-amber-500/50 bg-amber-500/15 text-amber-300',
  CRITICAL_PREEMPT: 'border-orange-500/60 bg-orange-500/15 text-orange-300',
  OFFLINE_FIRST: 'border-red-500/60 bg-red-500/15 text-red-300',
  RECONCILING: 'border-sky-500/50 bg-sky-500/15 text-sky-300',
};

const TIER_STYLE: Record<ClientTier, { label: string; cls: string }> = {
  naive: { label: 'Naive Baseline', cls: 'border-red-400/50 bg-red-400/10 text-red-300' },
  reactive: { label: 'Reactive PWA', cls: 'border-amber-400/50 bg-amber-400/10 text-amber-300' },
  predictive: { label: 'WebPulse Predictive', cls: 'border-emerald-400/50 bg-emerald-400/10 text-emerald-300' },
};

function Chip({ label, value, tone = 'text-slate-100' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex min-w-0 flex-col rounded-md border border-slate-800 bg-slate-900/80 px-2.5 py-1.5">
      <span className="text-[10px] uppercase tracking-wider text-slate-500">{label}</span>
      <span className={`truncate font-mono text-xs font-medium ${tone}`}>{value}</span>
    </div>
  );
}

function syncLabel(mode: string, ms: number): string {
  if (mode === 'realtime' || mode === 'throttled') return `${ms / 1000}s`;
  if (mode === 'paused') return 'Paused';
  return 'Draining';
}

export function Hud({ onOpenDlq }: { onOpenDlq: () => void }) {
  const s = useSnapshot();
  const tier = TIER_STYLE[s.tier];
  const isLocal = s.computeLocus === 'local-edge';
  const prefetchKb = Math.round(s.prefetchUsedBytes / 1024);
  const prefetchBudgetKb = Math.round(s.prefetchBudgetBytes / 1024);

  return (
    <header className="sticky top-0 z-10 border-b border-slate-800 bg-slate-950/95 px-4 py-3 backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-2 text-sm font-semibold tracking-tight text-slate-200">
          Field Incident Workspace
        </h1>
        <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${tier.cls}`}>
          {tier.label}
        </span>
        <span
          data-testid="fsm-state"
          className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${STATE_STYLE[s.fsmState]}`}
        >
          {s.fsmState}
        </span>

        <div className="ml-auto flex items-center gap-3 font-mono text-xs text-slate-400">
          <span>RTT {Math.round(s.rttMs)} ms</span>
          <span>
            BW{' '}
            {s.throughputKbps >= 1000
              ? `${(s.throughputKbps / 1000).toFixed(1)} Mbps`
              : `${Math.round(s.throughputKbps)} kbps`}
          </span>
        </div>
      </div>

      {s.tier === 'predictive' && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-[10px] uppercase tracking-wider text-slate-500">P(degrade 5-15s)</span>
            <div
              className="h-2 w-28 overflow-hidden rounded-full bg-slate-800"
              role="meter"
              aria-label="Predicted degradation probability"
              aria-valuemin={0}
              aria-valuemax={1}
              aria-valuenow={Number(s.pDegrade.toFixed(2))}
            >
              <div
                className={`h-full transition-[width] duration-500 ${
                  s.pDegrade >= 0.6 ? 'bg-red-400' : s.pDegrade >= 0.3 ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
                style={{ width: `${Math.min(100, Math.round(s.pDegrade * 100))}%` }}
              />
            </div>
            <span className="font-mono text-xs text-slate-200">{s.pDegrade.toFixed(2)}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {s.topDrivers.map((d) => (
              <span
                key={d}
                className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300"
              >
                {d}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
        <Chip
          label="Compute"
          value={`${isLocal ? 'Local Edge' : 'Server'} (${s.computeMs.toFixed(1)} ms)`}
          tone={isLocal ? 'text-emerald-300' : 'text-slate-100'}
        />
        <Chip label="Sync" value={syncLabel(s.syncMode, s.syncIntervalMs)} />
        <Chip label="Media" value={s.mediaTier} />
        <Chip label="Gzip+Delta Saved" value={`${s.bytesSavedPct}%`} />
        <Chip
          label="Prefetch"
          value={s.prefetchBudgetBytes > 0 ? `${prefetchKb}/${prefetchBudgetKb} KB` : 'off'}
        />
        <Chip label="Service Worker" value={s.swRegistered ? 'active' : 'none'} />
        <button
          type="button"
          onClick={onOpenDlq}
          className="flex min-w-0 flex-col rounded-md border border-slate-800 bg-slate-900/80 px-2.5 py-1.5 text-left hover:border-slate-600 focus-visible:outline-2 focus-visible:outline-sky-400"
        >
          <span className="text-[10px] uppercase tracking-wider text-slate-500">Outbox / Conflicts</span>
          <span className="font-mono text-xs font-medium text-slate-100">
            WAL {s.walDepth} | DLQ{' '}
            <span className={s.dlqDepth > 0 ? 'text-orange-300' : ''}>{s.dlqDepth}</span>
            {s.lostMutations > 0 && <span className="text-red-300"> | Lost {s.lostMutations}</span>}
          </span>
        </button>
      </div>
    </header>
  );
}
