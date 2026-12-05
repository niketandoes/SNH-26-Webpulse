import { useState } from 'react';
import type { Incident, IncidentPatch, IncidentSeverity, IncidentStatus } from '@webpulse/shared';
import { useRuntime, useSnapshot } from '../state/RuntimeContext.js';
import { AdaptiveMedia } from './AdaptiveMedia.js';
import { SEVERITY_CLS } from './IncidentList.js';

const STATUSES: IncidentStatus[] = ['open', 'triaging', 'dispatched', 'resolved'];
const SEVERITIES: IncidentSeverity[] = ['critical', 'high', 'medium', 'low'];

function Editor({ incident }: { incident: Incident }) {
  const rt = useRuntime();
  const [status, setStatus] = useState<IncidentStatus>(incident.status);
  const [severity, setSeverity] = useState<IncidentSeverity>(incident.severity);
  const [assignee, setAssignee] = useState(incident.assignee);
  const [notes, setNotes] = useState(incident.notes);
  const [strict, setStrict] = useState(false);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const patch: IncidentPatch = {};
    if (status !== incident.status) patch.status = status;
    if (severity !== incident.severity) patch.severity = severity;
    if (assignee !== incident.assignee && assignee.trim()) patch.assignee = assignee.trim();
    if (notes !== incident.notes) patch.notes = notes;
    if (Object.keys(patch).length === 0) return;
    setBusy(true);
    try {
      await rt.submitEdit(incident.id, patch, strict);
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100 focus-visible:outline-2 focus-visible:outline-sky-400';

  return (
    <form onSubmit={onSubmit} className="space-y-2.5" aria-label="Edit incident">
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1 text-[11px] text-slate-400">
          Status
          <select className={field} value={status} onChange={(e) => setStatus(e.target.value as IncidentStatus)}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-[11px] text-slate-400">
          Severity
          <select className={field} value={severity} onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}>
            {SEVERITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="block space-y-1 text-[11px] text-slate-400">
        Assignee
        <input className={field} value={assignee} onChange={(e) => setAssignee(e.target.value)} />
      </label>
      <label className="block space-y-1 text-[11px] text-slate-400">
        Field notes
        <textarea className={`${field} min-h-20`} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-[11px] text-slate-400">
          <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
          Strict version lock (409 on conflict)
        </label>
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"
        >
          {busy ? 'Saving...' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}

export function IncidentDetail() {
  const rt = useRuntime();
  const { selected, lastAction } = useSnapshot();

  if (!selected) {
    return (
      <section aria-label="Incident detail" className="flex min-h-64 items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-6 text-center text-sm text-slate-500">
        Select an incident from the queue to open site media, its triage checklist, and the editor.
      </section>
    );
  }

  const { incident, bundle } = selected;
  const steps = incident.steps ?? [];
  const next = steps.find((s) => !s.completed);

  return (
    <section aria-label="Incident detail" className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded border px-1.5 py-px text-[10px] font-semibold uppercase ${SEVERITY_CLS[incident.severity]}`}>
          {incident.severity}
        </span>
        <span className="font-mono text-[11px] text-slate-500">
          {incident.id} v{incident.version}
        </span>
        <span className="ml-auto text-[11px] capitalize text-slate-400">{incident.status}</span>
      </div>
      <h2 className="text-sm font-semibold text-slate-100">{incident.title}</h2>

      <AdaptiveMedia assetId={incident.mediaAssetId} caption={bundle?.textSummary ?? incident.title} />

      <div>
        <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Triage checklist
        </h3>
        <ol className="space-y-1.5">
          {steps.map((s) => (
            <li
              key={s.id}
              className={`rounded-md border px-2.5 py-1.5 text-xs ${
                s.completed
                  ? 'border-emerald-500/30 bg-emerald-500/5 text-slate-400 line-through'
                  : s.id === next?.id
                    ? 'border-sky-500/50 bg-sky-500/10 text-slate-100'
                    : 'border-slate-800 text-slate-400'
              }`}
            >
              {s.title}
            </li>
          ))}
        </ol>
        <button
          type="button"
          disabled={!next}
          onClick={() => void rt.advanceStep(incident.id)}
          className="mt-2 w-full rounded-md border border-sky-500/60 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-sky-300"
        >
          {next ? 'Complete next step' : 'All steps complete'}
        </button>
      </div>

      <Editor key={`${incident.id}:${incident.version}:${incident.updatedAt}`} incident={incident} />

      {lastAction && (
        <p
          role="status"
          className={`rounded-md border px-2.5 py-1.5 font-mono text-[11px] ${
            lastAction.ok
              ? 'border-slate-700 bg-slate-950 text-slate-400'
              : 'border-red-500/40 bg-red-500/10 text-red-300'
          }`}
        >
          {lastAction.name}: {lastAction.ok ? 'ok' : 'failed'} in {Math.round(lastAction.latencyMs)} ms
          {lastAction.detail ? ` (${lastAction.detail})` : ''}
        </p>
      )}
    </section>
  );
}
