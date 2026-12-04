import { PORTS } from '@webpulse/shared';

export default function App() {
  return (
    <main className="min-h-screen p-6 font-sans">
      <div className="mx-auto max-w-5xl rounded-xl border border-slate-800 bg-slate-900/70 p-6">
        <h1 className="text-xl font-semibold tracking-tight">
          WebPulse Observability &amp; 3-Way Race Console
        </h1>
        <p className="mt-2 text-sm text-slate-400">
          Scaffold ready (WP 1A). Isolated client origins: :{PORTS.CLIENT_NAIVE} (Naive), :
          {PORTS.CLIENT_REACTIVE} (Reactive PWA), :{PORTS.CLIENT_PREDICTIVE} (WebPulse Predictive).
        </p>
      </div>
    </main>
  );
}
