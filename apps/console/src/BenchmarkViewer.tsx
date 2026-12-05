import { useCallback, useEffect, useState } from 'react';
import type { BenchmarkScenarioResult, ClientTier } from '@webpulse/shared';
import { GATEWAY_URL } from './useLiveData.js';

interface BenchRun {
  runId: string;
  result: BenchmarkScenarioResult;
}

const TIERS: ClientTier[] = ['naive', 'reactive', 'predictive'];
const TIER_LABEL: Record<ClientTier, string> = {
  naive: 'Naive',
  reactive: 'Reactive PWA',
  predictive: 'WebPulse',
};

function download(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function toMarkdown(runs: BenchRun[]): string {
  const lines = [
    '# WebPulse 3-Way Benchmark Report',
    '',
    '| Scenario | Tier | Workflow % | p95 action (ms) | Compute p95 (ms) | Wire KB | Saved % | Lost % | Dup % | DLQ |',
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const run of runs) {
    for (const tier of TIERS) {
      const m = run.result.tiers[tier];
      lines.push(
        `| ${run.result.scenarioId} | ${TIER_LABEL[tier]} | ${m.workflowCompletionPct.toFixed(0)} | ${Math.round(
          m.actionLatencyP95Ms,
        )} | ${Math.round(m.computeLatencyP95Ms)} | ${(m.totalWireBytes / 1024).toFixed(0)} | ${m.bytesSavedPct.toFixed(
          0,
        )} | ${m.mutationLossPct.toFixed(1)} | ${m.duplicateMutationPct.toFixed(1)} | ${m.dlqIsolatedCount} |`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

export function BenchmarkViewer() {
  const [runs, setRuns] = useState<BenchRun[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${GATEWAY_URL}/api/benchmarks?limit=30`);
      const body = (await res.json()) as { runs: BenchRun[] };
      setRuns(body.runs);
      setError(null);
    } catch {
      setError('Gateway unreachable');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section aria-label="Benchmark reports" className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Benchmark reports</h2>
        <div className="ml-auto flex gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            className="rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
          >
            Refresh
          </button>
          <button
            type="button"
            disabled={runs.length === 0}
            onClick={() => download('webpulse-benchmarks.json', JSON.stringify(runs, null, 2), 'application/json')}
            className="rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            Download JSON
          </button>
          <button
            type="button"
            disabled={runs.length === 0}
            onClick={() => download('webpulse-benchmarks.md', toMarkdown(runs), 'text/markdown')}
            className="rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            Download Markdown
          </button>
        </div>
      </div>

      {error && <p className="text-xs text-red-300">{error}</p>}
      {!error && runs.length === 0 && (
        <p className="text-xs text-slate-500">
          No persisted benchmark runs yet. The automated 3-way suite (Sub-Plan 5) writes its results here.
        </p>
      )}

      {runs.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px] text-slate-300">
            <thead className="text-slate-500">
              <tr>
                <th className="py-1 pr-3 font-medium">Scenario</th>
                <th className="py-1 pr-3 font-medium">Tier</th>
                <th className="py-1 pr-3 text-right font-medium">Workflow %</th>
                <th className="py-1 pr-3 text-right font-medium">p95 (ms)</th>
                <th className="py-1 pr-3 text-right font-medium">Wire KB</th>
                <th className="py-1 pr-3 text-right font-medium">Lost %</th>
                <th className="py-1 text-right font-medium">DLQ</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {runs.flatMap((run) =>
                TIERS.map((tier) => {
                  const m = run.result.tiers[tier];
                  return (
                    <tr key={`${run.runId}-${tier}`} className="border-t border-slate-800">
                      <td className="py-1 pr-3">{run.result.scenarioId}</td>
                      <td className="py-1 pr-3">{TIER_LABEL[tier]}</td>
                      <td className="py-1 pr-3 text-right">{m.workflowCompletionPct.toFixed(0)}</td>
                      <td className="py-1 pr-3 text-right">{Math.round(m.actionLatencyP95Ms)}</td>
                      <td className="py-1 pr-3 text-right">{(m.totalWireBytes / 1024).toFixed(0)}</td>
                      <td className="py-1 pr-3 text-right">{m.mutationLossPct.toFixed(1)}</td>
                      <td className="py-1 text-right">{m.dlqIsolatedCount}</td>
                    </tr>
                  );
                }),
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
