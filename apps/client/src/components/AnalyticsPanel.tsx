import { useEffect, useRef, useState } from 'react';
import type { ChartBucket, ComputeWeights, IncidentSector, IncidentSeverity } from '@webpulse/shared';
import { useRuntime, useSnapshot } from '../state/RuntimeContext.js';

function Bars({ title, buckets }: { title: string; buckets: ChartBucket[] }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return (
    <div>
      <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{title}</h4>
      <ul className="space-y-1">
        {buckets.map((b) => (
          <li key={b.key} className="grid grid-cols-[88px_1fr_28px] items-center gap-2 text-[11px] text-slate-400">
            <span className="truncate">{b.label}</span>
            <span className="h-2 overflow-hidden rounded-full bg-slate-800">
              <span
                className="block h-full rounded-full bg-sky-400/80 transition-[width] duration-300"
                style={{ width: `${(b.count / max) * 100}%` }}
              />
            </span>
            <span className="text-right font-mono text-slate-300">{b.count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const WEIGHT_LABELS: Array<[keyof ComputeWeights, string]> = [
  ['severityWeight', 'Severity'],
  ['slaAgeWeight', 'SLA age'],
  ['populationWeight', 'Population'],
  ['incompleteStepsWeight', 'Open steps'],
];

export function AnalyticsPanel() {
  const rt = useRuntime();
  const { analytics, computeLocus, computeMs, fsmState, incidents } = useSnapshot();
  const [search, setSearch] = useState('');
  const [sector, setSector] = useState<IncidentSector | 'all'>('all');
  const [severity, setSeverity] = useState<IncidentSeverity | 'all'>('all');
  const [weights, setWeights] = useState<ComputeWeights>({
    severityWeight: 0.45,
    slaAgeWeight: 0.25,
    populationWeight: 0.2,
    incompleteStepsWeight: 0.1,
  });
  const hasData = incidents.length > 0;
  const latest = useRef({ search, sector, severity, weights });
  latest.current = { search, sector, severity, weights };

  // Debounced re-run on input change; also re-runs when the FSM state flips so the
  // Server <-> Local Edge compute switch is visible live.
  useEffect(() => {
    if (!hasData) return;
    const t = setTimeout(() => {
      const q = latest.current;
      void rt.searchAndScore({
        search: q.search,
        sector: q.sector,
        severity: q.severity,
        weights: q.weights,
      });
    }, 350);
    return () => clearTimeout(t);
  }, [rt, search, sector, severity, weights, fsmState, hasData]);

  const isLocal = computeLocus === 'local-edge';
  const field = 'w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-400';

  return (
    <section aria-label="Triage analytics" className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Priority and analytics</h2>
        <span
          data-testid="compute-locus"
          className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
            isLocal
              ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300'
              : 'border-slate-600 bg-slate-800 text-slate-300'
          }`}
        >
          Compute: {isLocal ? 'Local Edge' : 'Server'} | {computeMs.toFixed(1)} ms
        </span>
      </div>

      <label className="block space-y-1 text-[11px] text-slate-400">
        Search incidents
        <input
          type="search"
          className={field}
          placeholder="e.g. thermal, corridor, A. Rao"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1 text-[11px] text-slate-400">
          Sector
          <select className={field} value={sector} onChange={(e) => setSector(e.target.value as IncidentSector | 'all')}>
            <option value="all">All sectors</option>
            <option value="power_grid">Power Grid</option>
            <option value="telecom_tower">Telecom Tower</option>
            <option value="water_main">Water Main</option>
            <option value="bridge_inspection">Bridge Inspection</option>
          </select>
        </label>
        <label className="space-y-1 text-[11px] text-slate-400">
          Severity
          <select className={field} value={severity} onChange={(e) => setSeverity(e.target.value as IncidentSeverity | 'all')}>
            <option value="all">All severities</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </label>
      </div>

      <fieldset className="space-y-1.5">
        <legend className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Priority weights
        </legend>
        {WEIGHT_LABELS.map(([key, label]) => (
          <label key={key} className="grid grid-cols-[84px_1fr_32px] items-center gap-2 text-[11px] text-slate-400">
            {label}
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={weights[key]}
              onChange={(e) => setWeights((w) => ({ ...w, [key]: Number(e.target.value) }))}
            />
            <span className="text-right font-mono text-slate-300">{weights[key].toFixed(2)}</span>
          </label>
        ))}
      </fieldset>

      {analytics ? (
        <>
          <p className="font-mono text-[11px] text-slate-500">
            {analytics.totalMatched} matched of {analytics.datasetCount}
          </p>
          <Bars title="By sector" buckets={analytics.sectorBuckets} />
          <Bars title="By severity" buckets={analytics.severityBuckets} />
          <div>
            <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Top priority
            </h4>
            <ol className="space-y-1">
              {analytics.results.slice(0, 5).map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => void rt.openIncident(r.id)}
                    className="flex w-full items-center justify-between gap-2 rounded border border-slate-800 px-2 py-1 text-left text-[11px] text-slate-300 hover:border-slate-600 focus-visible:outline-2 focus-visible:outline-sky-400"
                  >
                    <span className="truncate">{r.title}</span>
                    <span className="shrink-0 font-mono text-sky-300">{r.priorityScore.toFixed(1)}</span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </>
      ) : (
        <p className="text-[11px] text-slate-500">
          {hasData ? 'Computing priority scores...' : 'Waiting for incident data.'}
        </p>
      )}
    </section>
  );
}
