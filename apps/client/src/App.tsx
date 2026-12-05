import { useState } from 'react';
import { RuntimeProvider } from './state/RuntimeContext.js';
import { Hud } from './components/Hud.js';
import { IncidentList } from './components/IncidentList.js';
import { IncidentDetail } from './components/IncidentDetail.js';
import { AnalyticsPanel } from './components/AnalyticsPanel.js';
import { DlqDialog } from './components/DlqDialog.js';

function Shell() {
  const [dlqOpen, setDlqOpen] = useState(false);
  return (
    <div className="min-h-dvh bg-slate-950 text-slate-100">
      <Hud onOpenDlq={() => setDlqOpen(true)} />
      <main className="grid gap-4 p-4 lg:grid-cols-[300px_minmax(0,1fr)_340px]">
        <IncidentList />
        <IncidentDetail />
        <AnalyticsPanel />
      </main>
      <DlqDialog open={dlqOpen} onClose={() => setDlqOpen(false)} />
    </div>
  );
}

export default function App() {
  return (
    <RuntimeProvider>
      <Shell />
    </RuntimeProvider>
  );
}
