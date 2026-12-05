import {
  ADAPTATION_DEFAULTS,
  HEADERS,
  runTriageCompute,
  type ClientTier,
  type ComputeLocus,
  type ComputeQuery,
  type ComputeResult,
  type FsmState,
  type Incident,
  type IncidentCompact,
} from '@webpulse/shared';
import type {
  ComputeWorkerRequest,
  ComputeWorkerResponse,
} from '../workers/compute.worker.js';

export interface ComputeDecisionTelemetry {
  computeLocus: ComputeLocus;
  executionMs: number;
  datasetCount: number;
  switchedReason:
    | 'server_nominal'
    | 'server_only_tier'
    | 'fsm_preempt_local'
    | 'server_timeout_failover'
    | 'server_error_failover';
}

export interface ComputeRouterOptions {
  proxyBaseUrl: string;
  clientTier: ClientTier;
  /** True for WebPulse Predictive; false for Naive & Reactive PWA tiers. */
  allowLocalOffload?: boolean;
  serverFailoverMs?: number;
  fetchFn?: typeof fetch;
  enableWorker?: boolean;
  onComputeCompleted?: (telemetry: ComputeDecisionTelemetry) => void;
}

/**
 * Adaptive Computation Location Switcher (WP 3E - Lever 7: Computation Location).
 *
 * - In OPTIMAL / DEGRADING_WARNING: dispatches search, priority scoring, and
 *   analytics aggregation to POST /api/compute/triage-analytics (Server Compute),
 *   failing over automatically to the Local Edge Web Worker if > 800 ms or error.
 * - In CRITICAL_PREEMPT / OFFLINE_FIRST / RECONCILING: routes 100% directly to
 *   the Local Edge Web Worker over cached/prefetched data (< 10 ms, zero network wait).
 */
export class ComputeRouter {
  private readonly proxyBaseUrl: string;
  private readonly clientTier: ClientTier;
  private readonly allowLocalOffload: boolean;
  private readonly serverFailoverMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly onComputeCompleted?: (telemetry: ComputeDecisionTelemetry) => void;

  private worker: Worker | null = null;
  private localDataset: Array<Incident | IncidentCompact> = [];
  private reqId = 0;
  private readonly pending = new Map<number, (result: ComputeResult) => void>();
  private lastDecision: ComputeDecisionTelemetry = {
    computeLocus: 'server',
    executionMs: 0,
    datasetCount: 0,
    switchedReason: 'server_nominal',
  };

  constructor(options: ComputeRouterOptions) {
    this.proxyBaseUrl = options.proxyBaseUrl.replace(/\/+$/, '');
    this.clientTier = options.clientTier;
    this.allowLocalOffload = options.allowLocalOffload ?? options.clientTier === 'predictive';
    this.serverFailoverMs = options.serverFailoverMs ?? ADAPTATION_DEFAULTS.COMPUTE_SERVER_FAILOVER_MS;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.onComputeCompleted = options.onComputeCompleted;

    const useWorker = options.enableWorker ?? typeof Worker !== 'undefined';
    if (this.allowLocalOffload && useWorker) {
      try {
        this.worker = new Worker(
          new URL('../workers/compute.worker.ts', import.meta.url),
          { type: 'module' },
        );
        this.worker.onmessage = (event: MessageEvent<ComputeWorkerResponse>) => {
          if (event.data.type === 'compute_result') {
            const resolve = this.pending.get(event.data.id);
            if (resolve) {
              this.pending.delete(event.data.id);
              resolve(event.data.result);
            }
          }
        };
      } catch {
        this.worker = null;
      }
    }
  }

  public getLastDecision(): ComputeDecisionTelemetry {
    return this.lastDecision;
  }

  public syncDataset(incidents: readonly (Incident | IncidentCompact)[]): void {
    this.localDataset = [...incidents];
    if (this.worker) {
      const msg: ComputeWorkerRequest = {
        type: 'sync_dataset',
        incidents: this.localDataset,
      };
      this.worker.postMessage(msg);
    }
  }

  public async execute(query: ComputeQuery, fsmState: FsmState): Promise<{
    result: ComputeResult;
    decision: ComputeDecisionTelemetry;
  }> {
    const forceLocal =
      this.allowLocalOffload &&
      (fsmState === 'CRITICAL_PREEMPT' ||
        fsmState === 'OFFLINE_FIRST' ||
        fsmState === 'RECONCILING');

    if (forceLocal) {
      const t0 = performance.now();
      const result = await this.runLocal(query);
      const decision: ComputeDecisionTelemetry = {
        computeLocus: 'local-edge',
        executionMs: Math.round((performance.now() - t0) * 100) / 100,
        datasetCount: result.datasetCount,
        switchedReason: 'fsm_preempt_local',
      };
      this.recordDecision(decision);
      return { result, decision };
    }

    // Attempt server-side compute first
    const t0 = performance.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = this.allowLocalOffload
      ? setTimeout(() => {
          timedOut = true;
          controller.abort('compute_failover_timeout');
        }, this.serverFailoverMs)
      : null;

    try {
      const res = await this.fetchFn(`${this.proxyBaseUrl}/api/compute/triage-analytics`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [HEADERS.CLIENT_TIER]: this.clientTier,
          [HEADERS.CLIENT_STATE]: fsmState,
        },
        body: JSON.stringify(query),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Server compute failed with HTTP ${res.status}`);
      }

      const result = (await res.json()) as ComputeResult;
      const decision: ComputeDecisionTelemetry = {
        computeLocus: 'server',
        executionMs: Math.round((performance.now() - t0) * 100) / 100,
        datasetCount: result.datasetCount,
        switchedReason: this.allowLocalOffload ? 'server_nominal' : 'server_only_tier',
      };
      this.recordDecision(decision);
      return { result, decision };
    } catch (err) {
      if (!this.allowLocalOffload) {
        throw err;
      }
      const fallbackStart = performance.now();
      const result = await this.runLocal(query);
      const decision: ComputeDecisionTelemetry = {
        computeLocus: 'local-edge',
        executionMs: Math.round((performance.now() - fallbackStart) * 100) / 100,
        datasetCount: result.datasetCount,
        switchedReason: timedOut ? 'server_timeout_failover' : 'server_error_failover',
      };
      this.recordDecision(decision);
      return { result, decision };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private runLocal(query: ComputeQuery): Promise<ComputeResult> {
    if (!this.worker) {
      return Promise.resolve(runTriageCompute(this.localDataset, query, 'local-edge'));
    }
    const id = ++this.reqId;
    return new Promise<ComputeResult>((resolve) => {
      this.pending.set(id, resolve);
      const msg: ComputeWorkerRequest = { type: 'run_compute', id, query };
      this.worker!.postMessage(msg);
    });
  }

  private recordDecision(decision: ComputeDecisionTelemetry): void {
    this.lastDecision = decision;
    this.onComputeCompleted?.(decision);
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.pending.clear();
  }
}
