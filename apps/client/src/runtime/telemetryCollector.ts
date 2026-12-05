import {
  TelemetryRingBuffer,
  type FsmState,
  type TelemetryFeatureVector,
  type TelemetrySample,
} from '@webpulse/shared';

export interface TelemetryTickEvent {
  tsMs: number;
  sample: TelemetrySample;
  features: TelemetryFeatureVector;
  featureArray: Float32Array;
  isWarmedUp: boolean;
  probeBytesSent: number;
  activeProbesInCritical: number;
}

export interface PassiveTransferMetric {
  rttMs: number;
  throughputKbps?: number;
  failed?: boolean;
}

export interface TelemetryCollectorOptions {
  /** Base HTTP URL of the assigned Chaos Proxy pipe (e.g. http://localhost:5003). */
  proxyBaseUrl: string;
  /** Optional custom WebSocket factory (injectable for deterministic unit tests). */
  createWebSocket?: (url: string) => WebSocketLike;
  /** Optional custom fetch function for offline reachability checks. */
  fetchFn?: typeof fetch;
  /** Optional clock provider (ms). */
  nowMs?: () => number;
  /** Tick cadence in ms (default 1000 ms = 1 Hz). */
  tickIntervalMs?: number;
  /** Callback invoked on every 1 Hz feature window update. */
  onTick?: (event: TelemetryTickEvent) => void;
  /** Callback invoked when reachability succeeds in OFFLINE_FIRST. */
  onReachabilityRestored?: (rttMs: number) => void;
  /** Callback invoked on sudden WS disconnect or repeated network errors. */
  onHardConnectivityLoss?: (reason: string) => void;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  removeEventListener?(type: string, listener: (event: { data?: unknown }) => void): void;
}

const WS_OPEN = 1;
const HEARTBEAT_OPTIMAL_MS = 1500;
const HEARTBEAT_CRITICAL_MS = 4000;
const HEARTBEAT_RECONCILING_MS = 2000;
const OFFLINE_BACKOFF_SCHEDULE_MS = [3000, 6000, 10000] as const;

/**
 * Passive-first browser telemetry collector (WP 2B).
 *
 * Prioritizes PerformanceResourceTiming and real fetch instrumentation over
 * active probing, uses a ~24-byte WS heartbeat only at low cadence (1.5s in
 * OPTIMAL -> <1 KB/min), throttles probes in CRITICAL_PREEMPT (0 probes when
 * real traffic is active), and switches to exponential-backoff HEAD checks in
 * OFFLINE_FIRST.
 */
export class PassiveTelemetryCollector {
  private readonly proxyBaseUrl: string;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly fetchFn: typeof fetch;
  private readonly nowMs: () => number;
  private readonly tickIntervalMs: number;
  private readonly onTick?: (event: TelemetryTickEvent) => void;
  private readonly onReachabilityRestored?: (rttMs: number) => void;
  private readonly onHardConnectivityLoss?: (reason: string) => void;

  private readonly ringBuffer = new TelemetryRingBuffer();
  private readonly inflightRequests = new Map<string, number>();

  private fsmState: FsmState = 'OPTIMAL';
  private started = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reachabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private perfObserver: PerformanceObserver | null = null;
  private ws: WebSocketLike | null = null;

  private pingSeq = 0;
  private lastPingSentAt = new Map<number, number>();
  private prevWsRttMs: number | null = null;
  private offlineBackoffIdx = 0;
  private consecutiveNetworkErrors = 0;

  // Per-second passive accumulators
  private secRtts: number[] = [];
  private secThroughputs: number[] = [];
  private secSkews: number[] = [];
  private secCompletedCount = 0;
  private secStalledCount = 0;
  private secErrorCount = 0;

  // Rolling baseline & diagnostics
  private baselineRttMs = 35;
  private lastKnownRttMs = 25;
  private lastKnownThroughputKbps = 15000;
  private lastPassiveActivityAt = 0;
  private probeBytesSent = 0;
  private activeProbesInCritical = 0;

  constructor(options: TelemetryCollectorOptions) {
    this.proxyBaseUrl = options.proxyBaseUrl.replace(/\/+$/, '');
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.tickIntervalMs = options.tickIntervalMs ?? 1000;
    this.onTick = options.onTick;
    this.onReachabilityRestored = options.onReachabilityRestored;
    this.onHardConnectivityLoss = options.onHardConnectivityLoss;
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.attachPerformanceObserver();
    this.connectWebSocket();

    this.tickTimer = setInterval(() => {
      this.flushSecondTick();
    }, this.tickIntervalMs);

    this.scheduleNextHeartbeat();
  }

  public stop(): void {
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reachabilityTimer) {
      clearTimeout(this.reachabilityTimer);
      this.reachabilityTimer = null;
    }
    if (this.perfObserver) {
      try {
        this.perfObserver.disconnect();
      } catch {
        // ignore
      }
      this.perfObserver = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.inflightRequests.clear();
    this.lastPingSentAt.clear();
  }

  public setFsmState(nextState: FsmState): void {
    if (this.fsmState === nextState) return;
    this.fsmState = nextState;

    // Immediately adjust probe & WS push cadence for the new FSM state
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reachabilityTimer) {
      clearTimeout(this.reachabilityTimer);
      this.reachabilityTimer = null;
    }

    this.notifyWsSyncMode(nextState);

    if (!this.started) return;

    if (nextState === 'OFFLINE_FIRST') {
      this.offlineBackoffIdx = 0;
      this.scheduleOfflineReachabilityCheck();
    } else {
      if (!this.ws || this.ws.readyState !== WS_OPEN) {
        this.connectWebSocket();
      }
      this.scheduleNextHeartbeat();
    }
  }

  public getProbeDiagnostics(): { probeBytesSent: number; activeProbesInCritical: number } {
    return {
      probeBytesSent: this.probeBytesSent,
      activeProbesInCritical: this.activeProbesInCritical,
    };
  }

  public getRingBuffer(): TelemetryRingBuffer {
    return this.ringBuffer;
  }

  /**
   * Instruments foreground/background app fetches passively (zero extra requests).
   */
  public trackRequestStart(requestId: string): void {
    const now = this.nowMs();
    this.inflightRequests.set(requestId, now);
    this.lastPassiveActivityAt = now;
  }

  public trackRequestEnd(requestId: string, bytesTransferred = 0): void {
    const now = this.nowMs();
    const startedAt = this.inflightRequests.get(requestId);
    this.inflightRequests.delete(requestId);
    this.lastPassiveActivityAt = now;

    if (startedAt === undefined) return;
    const durationMs = Math.max(1, now - startedAt);
    this.consecutiveNetworkErrors = 0;

    const throughputKbps =
      bytesTransferred > 256 ? (bytesTransferred * 8) / durationMs : undefined;

    this.recordPassiveTransfer({
      rttMs: durationMs,
      throughputKbps,
      failed: false,
    });
  }

  public trackRequestError(requestId: string, reason = 'network_error'): void {
    this.inflightRequests.delete(requestId);
    this.lastPassiveActivityAt = this.nowMs();
    this.secErrorCount += 1;
    this.secCompletedCount += 1;
    this.consecutiveNetworkErrors += 1;

    if (this.consecutiveNetworkErrors >= 2) {
      this.onHardConnectivityLoss?.(reason);
    }
  }

  /**
   * Direct passive observation hook (used by PerformanceResourceTiming and unit tests).
   */
  public recordPassiveTransfer(metric: PassiveTransferMetric): void {
    this.lastPassiveActivityAt = this.nowMs();
    this.secCompletedCount += 1;

    if (metric.failed) {
      this.secErrorCount += 1;
      return;
    }

    const rtt = Math.max(1, metric.rttMs);
    this.secRtts.push(rtt);
    this.lastKnownRttMs = rtt;

    // Update rolling calm baseline RTT with slow EWMA when healthy
    if (rtt < 250) {
      this.baselineRttMs = this.baselineRttMs * 0.92 + rtt * 0.08;
    }

    const stallThreshold = Math.max(400, this.baselineRttMs * 2.5);
    if (rtt > stallThreshold) {
      this.secStalledCount += 1;
    }

    if (metric.throughputKbps !== undefined && Number.isFinite(metric.throughputKbps)) {
      const bw = Math.max(0, Math.min(50_000, metric.throughputKbps));
      this.secThroughputs.push(bw);
      this.lastKnownThroughputKbps = bw;
    }
  }

  /**
   * Force a 1 Hz aggregation tick (also callable directly in deterministic tests).
   */
  public flushSecondTick(): TelemetryTickEvent {
    const now = this.nowMs();

    let inflightMaxAgeMs = 0;
    let activeStalled = 0;
    const stallThreshold = Math.max(400, this.baselineRttMs * 2.5);
    for (const startedAt of this.inflightRequests.values()) {
      const age = Math.max(0, now - startedAt);
      if (age > inflightMaxAgeMs) {
        inflightMaxAgeMs = age;
      }
      if (age > stallThreshold) {
        activeStalled += 1;
      }
    }

    const rttMs =
      this.secRtts.length > 0
        ? this.secRtts.reduce((a, b) => a + b, 0) / this.secRtts.length
        : this.lastKnownRttMs;

    const throughputKbps =
      this.secThroughputs.length > 0
        ? this.secThroughputs.reduce((a, b) => a + b, 0) / this.secThroughputs.length
        : this.lastKnownThroughputKbps;

    const wsHeartbeatSkewMs =
      this.secSkews.length > 0
        ? this.secSkews.reduce((a, b) => a + b, 0) / this.secSkews.length
        : 0;

    const totalEvents = this.secCompletedCount + this.inflightRequests.size;
    const stallRatio =
      totalEvents > 0 ? Math.min(1, (this.secStalledCount + activeStalled) / totalEvents) : 0;
    const errorRate =
      this.secCompletedCount > 0 ? Math.min(1, this.secErrorCount / this.secCompletedCount) : 0;

    const sample: TelemetrySample = {
      rttMs,
      throughputKbps,
      inflightMaxAgeMs,
      stallRatio,
      wsHeartbeatSkewMs,
      errorRate,
    };

    this.ringBuffer.push(sample);

    // Clear per-second accumulators
    this.secRtts = [];
    this.secThroughputs = [];
    this.secSkews = [];
    this.secCompletedCount = 0;
    this.secStalledCount = 0;
    this.secErrorCount = 0;

    const features = this.ringBuffer.getFeatureVector();
    const event: TelemetryTickEvent = {
      tsMs: Math.round(now),
      sample,
      features,
      featureArray: this.ringBuffer.getFeatureArray(),
      isWarmedUp: this.ringBuffer.isWarmedUp,
      probeBytesSent: this.probeBytesSent,
      activeProbesInCritical: this.activeProbesInCritical,
    };

    this.onTick?.(event);
    return event;
  }

  private attachPerformanceObserver(): void {
    if (typeof PerformanceObserver === 'undefined') {
      return;
    }
    try {
      this.perfObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const res = entry as PerformanceResourceTiming;
          if (!res.name || !res.name.startsWith(this.proxyBaseUrl)) {
            continue;
          }
          const ttfb = res.responseStart - res.requestStart;
          const transferDur = res.responseEnd - res.responseStart;
          const bytes = res.transferSize || res.decodedBodySize || 0;
          const throughputKbps =
            bytes > 256 && transferDur > 1 ? (bytes * 8) / transferDur : undefined;

          if (ttfb > 0) {
            this.recordPassiveTransfer({
              rttMs: ttfb,
              throughputKbps,
              failed: false,
            });
          }
        }
      });
      this.perfObserver.observe({ type: 'resource', buffered: true });
    } catch {
      this.perfObserver = null;
    }
  }

  private connectWebSocket(): void {
    if (this.fsmState === 'OFFLINE_FIRST') {
      return;
    }
    try {
      const wsUrl = this.proxyBaseUrl.replace(/^http/, 'ws') + '/ws';
      const ws = this.createWebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.notifyWsSyncMode(this.fsmState);
      });

      ws.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            seq?: number;
          };
          if (msg.type === 'pong' && typeof msg.seq === 'number') {
            const sentAt = this.lastPingSentAt.get(msg.seq);
            this.lastPingSentAt.delete(msg.seq);
            if (sentAt !== undefined) {
              const rtt = Math.max(1, this.nowMs() - sentAt);
              const skew = this.prevWsRttMs !== null ? Math.abs(rtt - this.prevWsRttMs) : 0;
              this.prevWsRttMs = rtt;
              this.secRtts.push(rtt);
              this.secSkews.push(skew);
              this.lastKnownRttMs = rtt;
            }
          }
        } catch {
          // ignore non-JSON WS frames
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) {
          this.ws = null;
        }
        if (this.started && this.fsmState !== 'OFFLINE_FIRST') {
          this.onHardConnectivityLoss?.('ws_closed');
        }
      });
    } catch {
      this.ws = null;
    }
  }

  private notifyWsSyncMode(state: FsmState): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    const mode =
      state === 'OPTIMAL'
        ? 'realtime'
        : state === 'DEGRADING_WARNING'
          ? 'throttled'
          : 'paused';
    try {
      this.ws.send(JSON.stringify({ type: 'set_sync_mode', mode }));
    } catch {
      // ignore send errors on closing socket
    }
  }

  private scheduleNextHeartbeat(): void {
    if (!this.started || this.fsmState === 'OFFLINE_FIRST') {
      return;
    }

    const intervalMs =
      this.fsmState === 'CRITICAL_PREEMPT'
        ? HEARTBEAT_CRITICAL_MS
        : this.fsmState === 'RECONCILING'
          ? HEARTBEAT_RECONCILING_MS
          : HEARTBEAT_OPTIMAL_MS;

    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      this.sendHeartbeatIfNeeded();
      this.scheduleNextHeartbeat();
    }, intervalMs);
  }

  private sendHeartbeatIfNeeded(): void {
    if (!this.started || this.fsmState === 'OFFLINE_FIRST') {
      return;
    }

    // Automatic probe throttling under CRITICAL_PREEMPT:
    // If real traffic is active or happened within the last 4s, emit ZERO active probes.
    if (this.fsmState === 'CRITICAL_PREEMPT') {
      const recentPassiveMs = this.nowMs() - this.lastPassiveActivityAt;
      if (this.inflightRequests.size > 0 || recentPassiveMs < HEARTBEAT_CRITICAL_MS) {
        return;
      }
      this.activeProbesInCritical += 1;
    }

    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return;
    }

    const seq = ++this.pingSeq;
    const payload = `{"type":"ping","seq":${seq}}`;
    this.lastPingSentAt.set(seq, this.nowMs());
    this.probeBytesSent += payload.length;
    try {
      this.ws.send(payload);
    } catch {
      this.lastPingSentAt.delete(seq);
    }
  }

  /**
   * Schedules a fast follow-up HEAD /health probe while OFFLINE_FIRST. Used by the
   * runtime to confirm recovery with a second consecutive healthy probe (the FSM
   * requires two probes with RTT < 250 ms before entering RECONCILING).
   */
  public rescheduleOfflineProbe(delayMs = 1000): void {
    if (!this.started || this.fsmState !== 'OFFLINE_FIRST') {
      return;
    }
    if (this.reachabilityTimer) {
      clearTimeout(this.reachabilityTimer);
    }
    this.reachabilityTimer = setTimeout(() => {
      this.reachabilityTimer = null;
      void this.runOfflineProbe();
    }, delayMs);
  }

  private async runOfflineProbe(): Promise<void> {
    if (!this.started || this.fsmState !== 'OFFLINE_FIRST') {
      return;
    }
    const start = this.nowMs();
    try {
      const res = await this.fetchFn(`${this.proxyBaseUrl}/health`, {
        method: 'HEAD',
        cache: 'no-store',
      });
      if (res.ok) {
        const rtt = Math.max(1, this.nowMs() - start);
        this.onReachabilityRestored?.(rtt);
        return;
      }
    } catch {
      // Still offline; continue exponential backoff
    }
    this.scheduleOfflineReachabilityCheck();
  }

  private scheduleOfflineReachabilityCheck(): void {
    if (!this.started || this.fsmState !== 'OFFLINE_FIRST') {
      return;
    }
    const delayMs =
      OFFLINE_BACKOFF_SCHEDULE_MS[
        Math.min(this.offlineBackoffIdx, OFFLINE_BACKOFF_SCHEDULE_MS.length - 1)
      ]!;
    this.offlineBackoffIdx += 1;

    this.reachabilityTimer = setTimeout(() => {
      this.reachabilityTimer = null;
      void this.runOfflineProbe();
    }, delayMs);
  }
}
