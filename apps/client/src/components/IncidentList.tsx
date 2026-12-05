import { useMemo } from 'react';
import type { IncidentSeverity } from '@webpulse/shared';
import { useRuntime, useSnapshot } from '../state/RuntimeContext.js';

export const SEVERITY_CLS: Record<IncidentSeverity, string> = {
  critical: 'bg-red-500/20 text-red-300 border-red-500/40',
  high: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
  medium: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  low: 'bg-slate-500/20 text-slate-300 border-slate-500/40',
};

export function IncidentList() {
  const rt = useRuntime();
  const { incidents, analytics, selected, loading } = useSnapshot();

  const rows = useMemo(() => {
    if (analytics && analytics.results.length > 0) {
      const byId = new Map(incidents.map((i) => [i.id, i]));
      return analytics.results.flatMap((r) => {
        const inc = byId.get(r.id);
        return inc ? [{ inc, score: r.priorityScore }] : [];
      });
    }
    return incidents.map((inc) => ({ inc, score: null as number | null }));
  }, [incidents, analytics]);

  return (
    <section aria-label="Incident queue" className="flex min-h-0 flex-col rounded-xl border border-slate-800 bg-slate-900/60">
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Incident Queue</h2>
        <span className="font-mono text-[11px] text-slate-500">{rows.length} items</span>
      </div>
      <ul className="max-h-[70vh] divide-y divide-slate-800/80 overflow-y-auto" data-testid="incident-list">
        {loading && rows.length === 0 && (
          <li className="px-3 py-6 text-center text-xs text-slate-500">Loading incidents...</li>
        )}
        {!loading && rows.length === 0 && (
          <li className="px-3 py-6 text-center text-xs text-slate-500">
            No incidents available (offline with no local cache).
          </li>
        )}
        {rows.map(({ inc, score }) => {
          const active = selected?.incident.id === inc.id;
          return (
            <li key={inc.id}>
              <button
                type="button"
                onClick={() => void rt.openIncident(inc.id)}
                aria-current={active ? 'true' : undefined}
                className={`flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-slate-800/60 focus-visible:outline-2 focus-visible:outline-sky-400 ${
                  active ? 'bg-slate-800/80' : ''
                }`}
              >
                <span className="flex items-center gap-2">
                  <span
                    className={`rounded border px-1.5 py-px text-[10px] font-semibold uppercase ${SEVERITY_CLS[inc.severity]}`}
                  >
                    {inc.severity}
                  </span>
                  <span className="font-mono text-[10px] text-slate-500">{inc.id}</span>
                  <span className="ml-auto font-mono text-[10px] text-slate-500">
                    {score !== null ? `score ${score.toFixed(1)}` : `SLA ${inc.slaAgeMinutes}m`}
                  </span>
                </span>
                <span className="line-clamp-2 text-xs text-slate-200">{inc.title}</span>
                <span className="text-[10px] capitalize text-slate-500">
                  {inc.status} | {inc.assignee}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
