import {
  type ClientTier,
  type ComputeLocus,
  type ComputeQuery,
  type ComputeResult,
  type DeadLetterItem,
  type FsmState,
  type FsmTransitionEvent,
  type Incident,
  type IncidentCompact,
  type IncidentPatch,
  type MediaTier,
  type MutationEnvelope,
  type NextStepBundle,
  type SyncMode,
  type TelemetrySnapshot,
} from '@webpulse/shared';
import {
  PassiveTelemetryCollector,
  type TelemetryTickEvent,
} from './telemetryCollector.js';
import { EdgePredictorClient } from './predictorClient.js';
import { HysteresisAdaptationFsm, getPolicyForState } from './fsm.js';
import { AdaptiveTransport } from './transport.js';
import { AdaptiveSyncEngine } from './syncEngine.js';
import { BudgetedPrefetcher } from './prefetcher.js';
import { ComputeRouter, type ComputeDecisionTelemetry } from './computeRouter.js';
import { ServiceWorkerBridge } from './serviceWorkerBridge.js';
import {
  MemoryClientStore,
  createClientStorage,
  type ClientStorage,
} from '../storage/idbStore.js';

/** Max time a user-facing action may stall before it is recorded as timed out. */
export const ACTION_TIMEOUT_MS = 6000;

export interface RuntimeOptions {
  tier: ClientTier;
  /** Chaos Proxy pipe URL for this tier (e.g. http://localhost:5003). */
  proxyBaseUrl: string;
  /** Direct Gateway URL used ONLY for out-of-band telemetry (never shaped). */
  gatewayUrl: string;
  /** Direct Chaos control-plane URL used ONLY to read the shared run clock. */
  controlUrl: string;
  fetchFn?: typeof fetch;
  storage?: ClientStorage;
  clientId?: string;
  enableWorkers?: boolean;
  enableServiceWorker?: boolean;
  enableTelemetryReporting?: boolean;
  enableChaosClockPoll?: boolean;
}

export interface ActionRecord {
  name: string;
  runTimeMs: number;
  latencyMs: number;
  ok: boolean;
  locus?: ComputeLocus;
  detail?: string;
}

export interface WorkflowProgress {
  running: boolean;
  cyclesDone: number;
  cyclesTotal: number;
  stepsCompleted: number;
  stepsFailed: number;
}

export interface SelectedIncidentView {
  incident: Incident;
  bundle: NextStepBundle | null;
}

export interface RuntimeSnapshot {
  tier: ClientTier;
  runId: string;
  fsmState: FsmState;
  pDegrade: number;
  topDrivers: string[];
  rttMs: number;
  jitterMs: number;
  throughputKbps: number;
  computeLocus: ComputeLocus;
  computeMs: number;
  computeSwitchReason: ComputeDecisionTelemetry['switchedReason'] | null;
  syncMode: SyncMode;
  syncIntervalMs: number;
  mediaTier: MediaTier;
  prefetchUsedBytes: number;
  prefetchBudgetBytes: number;
  walDepth: number;
  dlqDepth: number;
  wireBytes: number;
  rawBytes: number;
  bytesSavedPct: number;
  lostMutations: number;
  swRegistered: boolean;
  loading: boolean;
  lastError: string | null;
  incidents: Incident[];
  dlq: DeadLetterItem[];
  analytics: ComputeResult | null;
  selected: SelectedIncidentView | null;
  lastAction: ActionRecord | null;
  workflow: WorkflowProgress;
  transitions: FsmTransitionEvent[];
}

interface ChaosClock {
  running: boolean;
  runId: string | null;
  elapsedMs: number;
  polledAt: number;
}

interface BrowserWindowLike {
  __WEBPULSE_HARNESS__?: WebPulseRuntime;
  parent?: { postMessage: (msg: unknown, targetOrigin: string) => void };
  location?: { reload: () => void };
  addEventListener: (type: string, handler: (e: MessageEvent) => void) => void;
  removeEventListener: (type: string, handler: (e: MessageEvent) => void) => void;
}

function getBrowserWindow(): BrowserWindowLike | null {
  const g = globalThis as unknown as { window?: BrowserWindowLike };
  return typeof g.window !== 'undefined' ? g.window : null;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}_timeout_${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

const DEFAULT_WEIGHTS = {
  severityWeight: 0.45,
  slaAgeWeight: 0.25,
  populationWeight: 0.2,
  incompleteStepsWeight: 0.1,
};

export const DEFAULT_COMPUTE_QUERY: ComputeQuery = {
  search: '',
  sector: 'all',
  severity: 'all',
  status: 'all',
  weights: DEFAULT_WEIGHTS,
};

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * WebPulseRuntime (WP 4A/4B): wires telemetry -> edge predictor -> hysteresis FSM ->
 * sync / prefetch / compute / service-worker adaptations, with tier-specific
 * behavior so the three isolated origins share identical UI + API contracts:
 *   naive      : no cache, no SW, no prediction, server compute only, fails on drop
 *   reactive   : SW + IndexedDB cache + retry outbox that only starts AFTER failure
 *   predictive : full predictive engine (this class's FSM path)
 */
export class WebPulseRuntime {
  public readonly tier: ClientTier;

  private readonly opts: RuntimeOptions;
  private readonly mainFetch: typeof fetch;
  private readonly oobFetch: typeof fetch;
  private readonly storage: ClientStorage;
  private readonly clientId: string;
  private readonly sw: ServiceWorkerBridge;

  private collector: PassiveTelemetryCollector | null = null;
  private transport: AdaptiveTransport | null = null;
  private sync: AdaptiveSyncEngine | null = null;
  private compute: ComputeRouter | null = null;
  private predictor: EdgePredictorClient | null = null;
  private fsm: HysteresisAdaptationFsm | null = null;
  private prefetcher: BudgetedPrefetcher | null = null;

  private started = false;
  private readonly listeners = new Set<() => void>();
  private snapshot: RuntimeSnapshot;

  // Live state mirrors
  private reactiveOffline = false;
  private pDegrade = 0;
  private topDrivers: string[] = [];
  private rttMs = 25;
  private jitterMs = 0;
  private throughputKbps = 15_000;
  private computeLocus: ComputeLocus = 'server';
  private computeMs = 0;
  private computeReason: ComputeDecisionTelemetry['switchedReason'] | null = null;
  private walDepth = 0;
  private dlqItems: DeadLetterItem[] = [];
  private incidents: Incident[] = [];
  private analytics: ComputeResult | null = null;
  private selected: SelectedIncidentView | null = null;
  private lastAction: ActionRecord | null = null;
  private lastError: string | null = null;
  private loading = true;
  private swRegistered = false;
  private lostMutations = 0;
  private naiveSeq = 0;
  private readonly actionLog: ActionRecord[] = [];
  private workflow: WorkflowProgress = {
    running: false,
    cyclesDone: 0,
    cyclesTotal: 0,
    stepsCompleted: 0,
    stepsFailed: 0,
  };
  private cancelWorkflowFlag = false;

  private chaos: ChaosClock = { running: false, runId: null, elapsedMs: 0, polledAt: 0 };
  private telemetryQueue: TelemetrySnapshot[] = [];
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private messageHandler: ((e: MessageEvent) => void) | null = null;

  constructor(options: RuntimeOptions) {
    this.opts = options;
    this.tier = options.tier;
    this.mainFetch = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.oobFetch = (input, init) => fetch(input, init);
    this.storage =
      options.storage ??
      (this.tier === 'naive' ? new MemoryClientStore() : createClientStorage(`webpulse-${this.tier}`));
    this.clientId =
      options.clientId ?? `${this.tier}-${Math.random().toString(36).slice(2, 8)}`;
    this.sw = new ServiceWorkerBridge(this.tier);
    this.snapshot = this.buildSnapshot();
  }

  // ---------------------------------------------------------------------------
  // External-store API for React (useSyncExternalStore)
  // ---------------------------------------------------------------------------

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): RuntimeSnapshot => this.snapshot;

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const l of this.listeners) l();
  }

  private nowMs(): number {
    return performance.now();
  }

  private getFsmState(): FsmState {
    if (this.tier === 'predictive' && this.fsm) return this.fsm.getState();
    if (this.tier === 'reactive' && this.reactiveOffline) return 'OFFLINE_FIRST';
    return 'OPTIMAL';
  }

  private currentPolicy() {
    if (this.tier === 'predictive' && this.fsm) {
      return this.fsm.getPolicy(this.throughputKbps);
    }
    return getPolicyForState('OPTIMAL');
  }

  private getRunTimeMs(): number {
    if (this.chaos.running) {
      return Math.round(this.chaos.elapsedMs + (this.nowMs() - this.chaos.polledAt));
    }
    return Math.round(this.nowMs());
  }

  private buildSnapshot(): RuntimeSnapshot {
    const counters = this.transport?.getByteCounters();
    const wire = (counters?.wireBytesTx ?? 0) + (counters?.wireBytesRx ?? 0);
    const raw = counters?.rawBytesBeforeOpt ?? 0;
    const state = this.getFsmState();
    const policy = this.currentPolicy();
    const prefetchDiag = this.prefetcher?.getDiagnostics();

    return {
      tier: this.tier,
      runId: this.chaos.runId ?? 'adhoc',
      fsmState: state,
      pDegrade: this.pDegrade,
      topDrivers: this.topDrivers,
      rttMs: this.rttMs,
      jitterMs: this.jitterMs,
      throughputKbps: this.throughputKbps,
      computeLocus: this.computeLocus,
      computeMs: this.computeMs,
      computeSwitchReason: this.computeReason,
      syncMode: this.tier === 'predictive' ? policy.syncMode : 'realtime',
      syncIntervalMs: this.tier === 'predictive' ? policy.syncIntervalMs : 2000,
      mediaTier: policy.mediaTier,
      prefetchUsedBytes: prefetchDiag?.usedBytes ?? 0,
      prefetchBudgetBytes: prefetchDiag?.budgetBytes ?? 0,
      walDepth: this.walDepth,
      dlqDepth: this.dlqItems.length,
      wireBytes: wire,
      rawBytes: raw,
      bytesSavedPct: raw > 0 ? Math.max(0, Math.round(((raw - wire) / raw) * 100)) : 0,
      lostMutations: this.lostMutations,
      swRegistered: this.swRegistered,
      loading: this.loading,
      lastError: this.lastError,
      incidents: this.incidents,
      dlq: this.dlqItems,
      analytics: this.analytics,
      selected: this.selected,
      lastAction: this.lastAction,
      workflow: { ...this.workflow },
      transitions: this.fsm ? [...this.fsm.getTransitions()] : [],
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const enableWorkers = this.opts.enableWorkers ?? typeof Worker !== 'undefined';
    const isPredictive = this.tier === 'predictive';

    this.collector = new PassiveTelemetryCollector({
      proxyBaseUrl: this.opts.proxyBaseUrl,
      fetchFn: this.mainFetch,
      onTick: (ev) => {
        void this.onCollectorTick(ev);
      },
      onReachabilityRestored: (rtt) => this.handleReachability(rtt),
      onHardConnectivityLoss: (reason) => this.handleHardLoss(reason),
    });

    this.transport = new AdaptiveTransport({
      proxyBaseUrl: this.opts.proxyBaseUrl,
      clientTier: this.tier,
      fetchFn: this.mainFetch,
      telemetry: this.collector,
      onForegroundAction: () => {
        this.prefetcher?.preemptForForeground();
      },
    });

    this.sync = new AdaptiveSyncEngine({
      clientId: this.clientId,
      clientTier: this.tier,
      storage: this.storage,
      transport: this.transport,
      alwaysFullProjection: this.tier === 'naive',
      onIncidentsChanged: (list) => this.onIncidentsChanged(list),
      onConflict: () => {
        void this.refreshQueueDepths();
      },
    });

    this.compute = new ComputeRouter({
      proxyBaseUrl: this.opts.proxyBaseUrl,
      clientTier: this.tier,
      allowLocalOffload: isPredictive,
      enableWorker: enableWorkers,
      fetchFn: this.mainFetch,
      onComputeCompleted: (d) => {
        this.computeLocus = d.computeLocus;
        this.computeMs = d.executionMs;
        this.computeReason = d.switchedReason;
        this.emit();
      },
    });

    if (isPredictive) {
      this.predictor = new EdgePredictorClient(enableWorkers);
      this.fsm = new HysteresisAdaptationFsm();
      this.fsm.subscribe((ev) => this.onFsmTransition(ev));
      this.prefetcher = new BudgetedPrefetcher({
        proxyBaseUrl: this.opts.proxyBaseUrl,
        fetchFn: this.mainFetch,
        swBridge: this.sw,
        onCompactIncidentsLoaded: async (items) => {
          await this.storage.putIncidents(items as IncidentCompact[]);
          this.onIncidentsChanged(await this.storage.listIncidents());
        },
      });
    }

    if (this.opts.enableServiceWorker !== false) {
      const status = await this.sw.initialize();
      this.swRegistered = status.registered;
    }

    this.collector.start();
    this.sync.start();

    this.attachBrowserHooks();
    this.startBackgroundTimers();

    await this.loadIncidents();
    this.loading = false;
    await this.refreshQueueDepths();
    this.emit();
  }

  public stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.collector?.stop();
    this.sync?.stop();
    this.predictor?.dispose();
    this.compute?.dispose();
    this.prefetcher?.abortAll('runtime_stop');
    const win = getBrowserWindow();
    if (win && this.messageHandler) {
      win.removeEventListener('message', this.messageHandler);
      this.messageHandler = null;
    }
    this.predictor = null;
    this.prefetcher = null;
  }

  private attachBrowserHooks(): void {
    const win = getBrowserWindow();
    if (!win) return;
    win.__WEBPULSE_HARNESS__ = this;

    this.messageHandler = (e: MessageEvent) => {
      const d = e.data as { type?: string; options?: { cycles?: number; intervalMs?: number }; count?: number; poison?: boolean } | null;
      if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
      switch (d.type) {
        case 'webpulse:run_workflow':
          void this.runScriptedWorkflow(d.options);
          break;
        case 'webpulse:cancel_workflow':
          this.cancelWorkflow();
          break;
        case 'webpulse:inject_burst':
          void this.injectBurst(d.count ?? 1000, d.poison ?? true);
          break;
        case 'webpulse:reset':
          void this.resetClientState().then(() => {
            win.location?.reload();
          });
          break;
        default:
          break;
      }
    };
    win.addEventListener('message', this.messageHandler);
  }

  private startBackgroundTimers(): void {
    // Shared run clock (direct to chaos control plane, never through a shaped pipe)
    if (this.opts.enableChaosClockPoll !== false) {
      this.timers.push(setInterval(() => void this.pollChaosClock(), 1000));
      void this.pollChaosClock();
    }

    // Out-of-band telemetry batching (direct to gateway, priority: low)
    if (this.opts.enableTelemetryReporting !== false) {
      this.timers.push(setInterval(() => void this.flushTelemetry(), 2000));
    }

    // Reactive outbox: retries only AFTER a failure left items in the WAL
    if (this.tier === 'reactive') {
      this.timers.push(
        setInterval(() => {
          if (this.reactiveOffline || !this.sync) return;
          void (async () => {
            if ((await this.storage.countWal()) > 0) {
              await this.sync!.drainAllWal({ skipPacing: true });
              await this.refreshQueueDepths();
              this.onIncidentsChanged(await this.storage.listIncidents());
            }
          })();
        }, 3000),
      );
    }
  }

  private async pollChaosClock(): Promise<void> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      const res = await this.oobFetch(`${this.opts.controlUrl}/status`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return;
      const body = (await res.json()) as { running: boolean; runId: string | null; elapsedMs: number };
      this.chaos = {
        running: body.running,
        runId: body.runId,
        elapsedMs: body.elapsedMs,
        polledAt: this.nowMs(),
      };
    } catch {
      // control plane unreachable: keep last known clock
    }
  }

  private async flushTelemetry(): Promise<void> {
    if (this.telemetryQueue.length === 0) return;
    const batch = this.telemetryQueue.splice(0, this.telemetryQueue.length);
    try {
      await this.oobFetch(`${this.opts.gatewayUrl}/api/telemetry/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        keepalive: true,
        priority: 'low',
      } as RequestInit & { priority: 'low' });
    } catch {
      // Re-queue (bounded) so short gateway hiccups do not drop the trace
      this.telemetryQueue.unshift(...batch.slice(-200));
    }
  }

  // ---------------------------------------------------------------------------
  // Telemetry -> prediction -> FSM pipeline
  // ---------------------------------------------------------------------------

  private isOnline(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  private async onCollectorTick(ev: TelemetryTickEvent): Promise<void> {
    this.rttMs = ev.sample.rttMs;
    this.jitterMs = ev.features.jitter_ms;
    this.throughputKbps = ev.sample.throughputKbps;
    this.sync?.updateMeasuredRtt(ev.sample.rttMs);

    if (this.tier === 'predictive' && this.predictor && this.fsm && ev.isWarmedUp) {
      const pred = await this.predictor.predict(ev.featureArray);
      this.pDegrade = pred.pDegrade;
      this.topDrivers = pred.topDrivers;

      // OFFLINE_FIRST recovery is driven exclusively by reachability probes: live
      // telemetry is stale while the link is down and must not fake a recovery.
      if (this.fsm.getState() !== 'OFFLINE_FIRST') {
        this.fsm.tick({
          nowMs: this.nowMs(),
          pDegrade: pred.pDegrade,
          topDrivers: pred.topDrivers,
          rttMs: ev.sample.rttMs,
          throughputKbps: ev.sample.throughputKbps,
          stallRatio: ev.sample.stallRatio,
          recentErrorRate: ev.sample.errorRate,
          isOnline: this.isOnline(),
          walDepth: this.walDepth,
        });
      }
    }

    await this.refreshQueueDepths();
    this.recordTelemetry(ev);
    this.postStatusToParent();
    this.emit();
  }

  private recordTelemetry(ev: TelemetryTickEvent): void {
    const counters = this.transport?.getByteCounters();
    const policy = this.currentPolicy();
    const snap: TelemetrySnapshot = {
      runId: this.chaos.runId ?? 'adhoc',
      clientTier: this.tier,
      tsMs: this.getRunTimeMs(),
      fsmState: this.getFsmState(),
      pDegrade: this.pDegrade,
      rttMs: ev.sample.rttMs,
      jitterMs: ev.features.jitter_ms,
      throughputKbps: ev.sample.throughputKbps,
      computeLocus: this.computeLocus,
      computeMs: this.computeMs,
      syncMode: this.tier === 'predictive' ? policy.syncMode : 'realtime',
      syncIntervalMs: this.tier === 'predictive' ? policy.syncIntervalMs : 2000,
      mediaTier: policy.mediaTier,
      prefetchUsedBytes: this.prefetcher?.getDiagnostics().usedBytes ?? 0,
      walDepth: this.walDepth,
      dlqDepth: this.dlqItems.length,
      bytesTx: counters?.wireBytesTx ?? 0,
      bytesRx: counters?.wireBytesRx ?? 0,
      rawBytesBeforeOpt: counters?.rawBytesBeforeOpt ?? 0,
    };
    this.telemetryQueue.push(snap);
    if (this.telemetryQueue.length > 400) {
      this.telemetryQueue.splice(0, this.telemetryQueue.length - 400);
    }
  }

  private postStatusToParent(): void {
    const win = getBrowserWindow();
    if (!win || !win.parent || win.parent === (win as unknown)) return;
    try {
      win.parent.postMessage(
        {
          type: 'webpulse:status',
          tier: this.tier,
          fsmState: this.getFsmState(),
          workflow: this.workflow,
          lastAction: this.lastAction,
          walDepth: this.walDepth,
          dlqDepth: this.dlqItems.length,
          lostMutations: this.lostMutations,
        },
        '*',
      );
    } catch {
      // ignore cross-origin posting errors
    }
  }

  private onFsmTransition(ev: FsmTransitionEvent): void {
    const state = ev.toState;
    this.collector?.setFsmState(state);
    this.sync?.setFsmState(state);
    this.sw.notifyState(state);

    if (state === 'DEGRADING_WARNING') {
      this.prefetcher?.resetEpisodeBudget();
      const candidates = [...this.incidents]
        .sort(
          (a, b) =>
            (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) ||
            b.slaAgeMinutes - a.slaAgeMinutes,
        )
        .map((i) => i.id);
      const first = this.selected?.incident.id;
      const ordered = first ? [first, ...candidates.filter((id) => id !== first)] : candidates;
      void this.prefetcher?.runWarningPrefetch({
        fsmState: state,
        candidateIncidentIds: ordered.slice(0, 5),
      });
    } else if (state === 'CRITICAL_PREEMPT' || state === 'OFFLINE_FIRST') {
      this.prefetcher?.abortAll(`fsm_${state.toLowerCase()}`);
    }
    this.emit();
  }

  private handleHardLoss(reason: string): void {
    if (this.tier === 'predictive' && this.fsm) {
      this.fsm.reportHardConnectivityLoss(this.nowMs(), reason);
    } else if (this.tier === 'reactive' && !this.reactiveOffline) {
      // Reactive tier only notices the failure AFTER requests have already errored out
      this.reactiveOffline = true;
      this.collector?.setFsmState('OFFLINE_FIRST');
      this.emit();
    }
    // naive: has no concept of connectivity state
  }

  private handleReachability(rttMs: number): void {
    if (this.tier === 'predictive' && this.fsm) {
      this.fsm.reportReachabilityProbe(this.nowMs(), rttMs);
      if (this.fsm.getState() === 'OFFLINE_FIRST') {
        // Needs a second consecutive healthy probe before RECONCILING
        this.collector?.rescheduleOfflineProbe(1000);
      }
    } else if (this.tier === 'reactive' && this.reactiveOffline) {
      this.reactiveOffline = false;
      this.collector?.setFsmState('OPTIMAL');
      this.emit();
    }
  }

  private async refreshQueueDepths(): Promise<void> {
    this.walDepth = await this.storage.countWal();
    this.dlqItems = await this.storage.listDeadLetters();
  }

  private onIncidentsChanged(list: Incident[]): void {
    this.incidents = list;
    this.compute?.syncDataset(list);
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Public workspace API (used by React UI and the benchmark harness)
  // ---------------------------------------------------------------------------

  public getMediaUrl(assetId: string, tier: MediaTier): string {
    return (
      this.transport?.getMediaUrl(assetId, tier) ??
      `${this.opts.proxyBaseUrl}/api/media/${encodeURIComponent(assetId)}?tier=${tier}`
    );
  }

  public getActionLog(): ActionRecord[] {
    return [...this.actionLog];
  }

  public getWorkflowProgress(): WorkflowProgress {
    return { ...this.workflow };
  }

  public async loadIncidents(): Promise<number> {
    try {
      await this.sync?.pullOnce(false);
    } catch (err) {
      // Offline at load: fall back to whatever the persisted local store holds
      this.lastError = err instanceof Error ? err.message : 'load_failed';
    }
    const local = await this.storage.listIncidents();
    this.onIncidentsChanged(local);
    return local.length;
  }

  private async timed(
    name: string,
    fn: () => Promise<{ ok: boolean; locus?: ComputeLocus; detail?: string }>,
  ): Promise<ActionRecord> {
    const t0 = this.nowMs();
    let ok = false;
    let detail: string | undefined;
    let locus: ComputeLocus | undefined;
    try {
      const res = await withTimeout(fn(), ACTION_TIMEOUT_MS, name);
      ok = res.ok;
      detail = res.detail;
      locus = res.locus;
    } catch (err) {
      ok = false;
      detail = err instanceof Error ? err.message : 'failed';
    }
    const record: ActionRecord = {
      name,
      runTimeMs: this.getRunTimeMs(),
      latencyMs: Math.round((this.nowMs() - t0) * 100) / 100,
      ok,
      locus,
      detail,
    };
    this.actionLog.push(record);
    this.lastAction = record;
    this.lastError = ok ? null : (detail ?? 'action_failed');
    this.emit();
    return record;
  }

  public openIncident(id: string): Promise<ActionRecord> {
    return this.timed('open_incident', async () => {
      this.prefetcher?.preemptForForeground();
      const fsmState = this.getFsmState();
      let incident: Incident | null = null;
      let bundle: NextStepBundle | null = null;

      if (this.tier === 'naive') {
        // Standard app: always round-trips to the server, no local fallback
        incident = await this.transport!.fetchIncidentDetail({ incidentId: id, fsmState });
        bundle = (await this.transport!.fetchNextStepBundle({ incidentId: id, fsmState })).bundle;
        await this.storage.putIncidents([incident]);
      } else if (this.tier === 'reactive') {
        // Network-first with a short timeout, falls back to cache only AFTER failure
        try {
          incident = await withTimeout(
            this.transport!.fetchIncidentDetail({ incidentId: id, fsmState }),
            3000,
            'detail',
          );
          await this.storage.putIncidents([incident]);
        } catch {
          incident = await this.storage.getIncident(id);
        }
        // Reactive can only show a next-step bundle it had already fetched via the SW cache
        const res = await this.transport!.fetchNextStepBundle({ incidentId: id, fsmState });
        bundle = res.bundle;
      } else {
        // Predictive: local-first. Prefetched bundle if available, otherwise derive
        // the next step from the durable local copy (zero network wait).
        incident = await this.storage.getIncident(id);
        bundle = this.prefetcher?.getCachedBundle(id) ?? null;
        if (!incident) {
          incident = await this.transport!.fetchIncidentDetail({ incidentId: id, fsmState });
          await this.storage.putIncidents([incident]);
        }
        if (!bundle && fsmState === 'OPTIMAL') {
          try {
            bundle = (await this.transport!.fetchNextStepBundle({ incidentId: id, fsmState })).bundle;
          } catch {
            bundle = null;
          }
        }
        if (!bundle) {
          const remaining = (incident.steps ?? []).filter((s) => !s.completed);
          bundle = {
            incidentId: incident.id,
            version: incident.version,
            nextStep: remaining[0] ?? null,
            remainingSteps: remaining.length,
            thumbnailUrl: `/api/media/${incident.mediaAssetId}?tier=thumbnail`,
            textSummary: `${incident.title} [${incident.severity.toUpperCase()} / ${incident.status}]`,
            dominantColor: '#1e293b',
            byteEstimate: 0,
          };
        }
      }

      if (!incident) {
        throw new Error('incident_unavailable');
      }
      this.selected = { incident, bundle };
      return { ok: true, detail: bundle ? 'bundle_ready' : 'incident_only' };
    });
  }

  public searchAndScore(query: Partial<ComputeQuery> = {}): Promise<ActionRecord> {
    return this.timed('search_score', async () => {
      this.prefetcher?.preemptForForeground();
      const full: ComputeQuery = {
        ...DEFAULT_COMPUTE_QUERY,
        ...query,
        weights: { ...DEFAULT_WEIGHTS, ...(query.weights ?? {}) },
      };
      const { result, decision } = await this.compute!.execute(full, this.getFsmState());
      this.analytics = result;
      return { ok: true, locus: decision.computeLocus, detail: decision.switchedReason };
    });
  }

  private async mutate(
    incidentId: string,
    patch: IncidentPatch,
    strict = false,
  ): Promise<{ ok: boolean; detail: string }> {
    this.prefetcher?.preemptForForeground();

    if (this.tier === 'naive') {
      // No WAL, no retries: a failed request means the edit is lost
      const existing = await this.storage.getIncident(incidentId);
      const envelope: MutationEnvelope = {
        idempotencyKey: `${this.clientId}-${++this.naiveSeq}-${Date.now()}`,
        clientId: this.clientId,
        causalSeq: this.naiveSeq,
        incidentId,
        baseVersion: existing?.version ?? 1,
        fieldPatches: patch,
        clientTimestamp: Date.now(),
        conflictMode: strict ? 'strict' : 'lww',
        priority: 'normal',
      };
      try {
        const { response } = await this.transport!.sendMutationBatch({
          request: { clientId: this.clientId, clientTier: this.tier, mutations: [envelope] },
          fsmState: 'OPTIMAL',
          compressGzip: false,
        });
        const item = response.results[0];
        if (item && (item.status === 'applied' || item.status === 'duplicate_ignored')) {
          if (item.serverState) {
            await this.storage.putIncidents([item.serverState]);
            this.onIncidentsChanged(await this.storage.listIncidents());
          }
          return { ok: true, detail: 'applied' };
        }
        this.lostMutations += 1;
        return { ok: false, detail: item?.status ?? 'rejected' };
      } catch (err) {
        this.lostMutations += 1;
        throw err;
      }
    }

    const res = await this.sync!.submitMutation({
      incidentId,
      patch,
      conflictMode: strict ? 'strict' : 'lww',
      priority: 'normal',
    });
    await this.refreshQueueDepths();
    return { ok: true, detail: res.sentImmediately ? 'applied' : 'queued_in_wal' };
  }

  public advanceStep(incidentId: string): Promise<ActionRecord> {
    return this.timed('advance_step', async () => {
      const inc = await this.storage.getIncident(incidentId);
      const step = inc?.steps?.find((s) => !s.completed);
      if (!inc || !step) {
        return { ok: true, detail: 'no_remaining_steps' };
      }
      const res = await this.mutate(incidentId, { stepId: step.id, stepCompleted: true });
      if (this.selected?.incident.id === incidentId) {
        const updated = await this.storage.getIncident(incidentId);
        if (updated) {
          const remaining = (updated.steps ?? []).filter((s) => !s.completed);
          this.selected = {
            incident: updated,
            bundle: this.selected.bundle
              ? { ...this.selected.bundle, nextStep: remaining[0] ?? null, remainingSteps: remaining.length }
              : null,
          };
        }
      }
      return res;
    });
  }

  public submitEdit(incidentId: string, patch: IncidentPatch, strict = false): Promise<ActionRecord> {
    return this.timed('submit_edit', async () => {
      const res = await this.mutate(incidentId, patch, strict);
      if (this.selected?.incident.id === incidentId) {
        const updated = await this.storage.getIncident(incidentId);
        if (updated) {
          this.selected = { incident: updated, bundle: this.selected.bundle };
        }
      }
      return res;
    });
  }

  public async discardConflict(idempotencyKey: string): Promise<void> {
    await this.sync?.discardConflict(idempotencyKey);
    await this.refreshQueueDepths();
    this.emit();
  }

  public async rebaseAndRetryConflict(idempotencyKey: string): Promise<void> {
    await this.sync?.rebaseAndRetryConflict(idempotencyKey);
    await this.refreshQueueDepths();
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Benchmark harness: scripted workflow + burst injection
  // ---------------------------------------------------------------------------

  public cancelWorkflow(): void {
    this.cancelWorkflowFlag = true;
  }

  public async runScriptedWorkflow(options?: {
    cycles?: number;
    intervalMs?: number;
  }): Promise<WorkflowProgress> {
    if (this.workflow.running) return { ...this.workflow };
    const cycles = options?.cycles ?? 24;
    const intervalMs = options?.intervalMs ?? 2500;
    this.cancelWorkflowFlag = false;
    this.workflow = { running: true, cyclesDone: 0, cyclesTotal: cycles, stepsCompleted: 0, stepsFailed: 0 };
    this.emit();

    // Deterministic incident rotation so all three tiers perform identical work
    const ids = Array.from({ length: 12 }, (_, i) => `inc-${String(i + 10).padStart(3, '0')}`);

    for (let c = 0; c < cycles; c += 1) {
      if (this.cancelWorkflowFlag) break;
      const id = ids[c % ids.length]!;
      await this.searchAndScore({ search: c % 3 === 0 ? 'thermal' : '' });
      await this.openIncident(id);
      const step = await this.advanceStep(id);
      if (step.ok) this.workflow.stepsCompleted += 1;
      else this.workflow.stepsFailed += 1;
      if (c % 2 === 1) {
        await this.submitEdit(id, { notes: `Field note cycle ${c + 1}` });
      }
      this.workflow = { ...this.workflow, cyclesDone: c + 1 };
      this.emit();
      await new Promise((r) => setTimeout(r, intervalMs));
    }

    this.workflow = { ...this.workflow, running: false };
    this.emit();
    return { ...this.workflow };
  }

  /**
   * Injects `count` offline mutations (predictive/reactive: durably into the WAL;
   * naive: bounded direct attempts that are simply lost on failure). With `poison`,
   * mutation #3 is a strict conflict and #17 is malformed.
   */
  public async injectBurst(count = 1000, poison = true): Promise<{ queued: number; lost: number }> {
    if (poison) {
      // Another operator bumps inc-003 out-of-band so strict baseVersion=1 truly conflicts
      try {
        await this.oobFetch(`${this.opts.gatewayUrl}/api/incidents/inc-003`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `burst-bump-${Date.now()}`,
          },
          body: JSON.stringify({
            clientId: 'remote-dispatch',
            causalSeq: 1,
            baseVersion: 1,
            conflictMode: 'lww',
            clientTimestamp: Date.now() + 3_600_000,
            fieldPatches: { status: 'dispatched' },
          }),
        });
      } catch {
        // gateway unreachable: conflict simply will not materialize
      }
    }

    let queued = 0;
    const lostBefore = this.lostMutations;
    const total = this.tier === 'naive' ? Math.min(count, 40) : count;

    for (let i = 1; i <= total; i += 1) {
      const isConflict = poison && i === 3;
      const isMalformed = poison && i === 17;
      const incId = isConflict
        ? 'inc-003'
        : isMalformed
          ? 'inc-017'
          : `inc-${String(((i - 1) % 60) + 10).padStart(3, '0')}`;
      const patch: IncidentPatch = isConflict
        ? { status: 'resolved' }
        : isMalformed
          ? { severity: 'INVALID_SEVERITY' as unknown as 'low' }
          : { notes: `Offline burst update #${i}` };

      if (this.tier === 'naive') {
        try {
          await this.mutate(incId, patch, isConflict);
        } catch {
          // counted as lost inside mutate()
        }
      } else {
        await this.sync!.submitMutation({
          incidentId: incId,
          patch,
          conflictMode: isConflict ? 'strict' : 'lww',
          forceBaseVersion: isConflict ? 1 : undefined,
          queueOnly: true,
        });
        queued += 1;
      }
    }

    await this.refreshQueueDepths();
    this.emit();
    return { queued, lost: this.lostMutations - lostBefore };
  }

  public async resetClientState(): Promise<void> {
    this.cancelWorkflowFlag = true;
    await this.storage.clearAll();
    await this.sw.clearAllCaches();
    this.transport?.resetCounters();
    this.actionLog.length = 0;
    this.lastAction = null;
    this.lostMutations = 0;
    this.incidents = [];
    this.analytics = null;
    this.selected = null;
    this.walDepth = 0;
    this.dlqItems = [];
    this.workflow = { running: false, cyclesDone: 0, cyclesTotal: 0, stepsCompleted: 0, stepsFailed: 0 };
    this.emit();
  }

  /** Test/diagnostic hook: forces one 1 Hz aggregation tick. */
  public forceTick(): TelemetryTickEvent | null {
    return this.collector ? this.collector.flushSecondTick() : null;
  }
}
