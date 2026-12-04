import { PORTS, type ClientTier } from '@webpulse/shared';

const CLIENT_TIER = (import.meta.env.VITE_CLIENT_TIER as ClientTier | undefined) ?? 'predictive';
const PROXY_URL =
  (import.meta.env.VITE_PROXY_URL as string | undefined) ??
  `http://localhost:${PORTS.CHAOS_PIPE_PREDICTIVE}`;

export default function App() {
  return (
    <main className="min-h-screen p-6 font-sans">
      <div className="mx-auto max-w-4xl rounded-xl border border-slate-800 bg-slate-900/70 p-6">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-xl font-semibold tracking-tight">WebPulse Field Incident Workspace</h1>
          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-medium uppercase tracking-wider text-emerald-300">
            Tier: {CLIENT_TIER}
          </span>
        </div>
        <p className="mt-3 text-sm text-slate-400">
          Scaffold ready (WP 1A). Proxy pipe endpoint: <code className="text-slate-200">{PROXY_URL}</code>
        </p>
      </div>
    </main>
  );
}
