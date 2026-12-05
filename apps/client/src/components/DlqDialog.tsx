import { useEffect, useRef } from 'react';
import { useRuntime, useSnapshot } from '../state/RuntimeContext.js';

/**
 * Dead-letter / conflict inspector. Uses a native modal <dialog> opened with showModal()
 * (page inert, focus containment, Esc and back-gesture dismissal, focus return are all native).
 */
export function DlqDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const rt = useRuntime();
  const { dlq, walDepth } = useSnapshot();
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Light-dismiss fallback where `closedby` is unsupported (e.g. Safari)
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    const onClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      const inside =
        r.top <= event.clientY && event.clientY <= r.top + r.height &&
        r.left <= event.clientX && event.clientX <= r.left + r.width;
      if (!inside) dialog.close();
    };
    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="dlq-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      className="m-auto w-[min(640px,92vw)] rounded-xl border border-slate-700 bg-slate-900 p-0 text-slate-100 shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
        <h1 id="dlq-title" className="text-sm font-semibold">
          Outbox and conflict inspector
        </h1>
        <form method="dialog">
          <button
            autoFocus
            className="rounded-md border border-slate-600 px-2.5 py-1 text-xs hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400"
          >
            Close
          </button>
        </form>
      </div>

      <div className="max-h-[60vh] space-y-3 overflow-y-auto p-4">
        <p className="font-mono text-xs text-slate-400">
          {walDepth} mutation(s) waiting in the write-ahead log | {dlq.length} in the dead-letter queue
        </p>
        {dlq.length === 0 && (
          <p className="rounded-md border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500">
            No rejected or conflicted mutations. Poison pills (400 / 409) are isolated here so the rest of the
            queue always keeps draining.
          </p>
        )}
        {dlq.map((item) => (
          <article
            key={item.envelope.idempotencyKey}
            className="space-y-2 rounded-lg border border-orange-500/30 bg-orange-500/5 p-3"
          >
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded bg-orange-500/20 px-1.5 py-0.5 font-mono font-semibold text-orange-300">
                HTTP {item.httpStatus}
              </span>
              <span className="font-mono text-slate-400">{item.envelope.incidentId}</span>
              <span className="text-slate-400">{item.reason}</span>
            </div>
            <pre className="overflow-x-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-300">
              {JSON.stringify(item.envelope.fieldPatches)}
            </pre>
            {item.conflictingFields && item.conflictingFields.length > 0 && (
              <p className="text-[11px] text-slate-400">Conflicting fields: {item.conflictingFields.join(', ')}</p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void rt.discardConflict(item.envelope.idempotencyKey)}
                className="rounded-md border border-slate-600 px-2.5 py-1 text-xs hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-400"
              >
                Accept server state
              </button>
              {item.httpStatus === 409 && (
                <button
                  type="button"
                  onClick={() => void rt.rebaseAndRetryConflict(item.envelope.idempotencyKey)}
                  className="rounded-md bg-sky-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-sky-400 focus-visible:outline-2 focus-visible:outline-sky-300"
                >
                  Rebase and retry
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
    </dialog>
  );
}
