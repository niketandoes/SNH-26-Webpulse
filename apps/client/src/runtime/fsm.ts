import {
  ADAPTATION_DEFAULTS,
  type ComputeLocus,
  type FsmState,
  type FsmTransitionEvent,
  type MediaTier,
  type ProjectionMode,
  type SyncMode,
} from '@webpulse/shared';

export interface StateAdaptationPolicy {
  state: FsmState;
  mediaTier: MediaTier;
  projection: ProjectionMode;
  compressOutgoingGzip: boolean;
  syncMode: SyncMode;
  syncIntervalMs: number;
  prefetchEnabled: boolean;
  prefetchByteBudget: number;
  computeLocus: ComputeLocus;
  routeMutationsToWal: boolean;
}

export interface HysteresisFsmConfig {
  warnThreshold: number;
  critThreshold: number;
  recoverCritThreshold: number;
  recoverOptThreshold: number;
  escalationTicks: number;
  recoverCritDwellMs: number;
  recoverOptDwellMs: number;
  offlineRecoveryProbesRequired: number;
  offlineRecoveryMaxRttMs: number;
}

export interface FsmTickInput {
  nowMs: number;
  pDegrade: number;
  topDrivers?: string[];
  rttMs: number;
  throughputKbps: number;
  stallRatio?: number;
  recentErrorRate?: number;
  isOnline?: boolean;
  walDepth?: number;
}

export const DEFAULT_FSM_CONFIG: HysteresisFsmConfig = {
  // Calibrated to the exported Compact MLP posterior distribution (val optimal threshold = 0.25)
  warnThreshold: 0.30,
  critThreshold: 0.60,
  recoverCritThreshold: 0.24,
  recoverOptThreshold: 0.16,
  escalationTicks: ADAPTATION_DEFAULTS.FSM_ESCALATION_CONSECUTIVE_TICKS,
  recoverCritDwellMs: ADAPTATION_DEFAULTS.FSM_RECOVER_CRIT_DWELL_MS,
  recoverOptDwellMs: ADAPTATION_DEFAULTS.FSM_RECOVER_OPT_DWELL_MS,
  offlineRecoveryProbesRequired: 2,
  offlineRecoveryMaxRttMs: 250,
};

export function getPolicyForState(
  state: FsmState,
  throughputKbps = 15_000,
): StateAdaptationPolicy {
  switch (state) {
    case 'OPTIMAL':
      return {
        state,
        mediaTier: 'high',
        projection: 'full',
        compressOutgoingGzip: false,
        syncMode: 'realtime',
        syncIntervalMs: ADAPTATION_DEFAULTS.SYNC_INTERVAL_OPTIMAL_MS,
        prefetchEnabled: false,
        prefetchByteBudget: 0,
        computeLocus: 'server',
        routeMutationsToWal: false,
      };
    case 'DEGRADING_WARNING':
      return {
        state,
        mediaTier: throughputKbps < 500 ? 'thumbnail' : 'medium',
        projection: 'compact',
        compressOutgoingGzip: true,
        syncMode: 'throttled',
        syncIntervalMs: ADAPTATION_DEFAULTS.SYNC_INTERVAL_WARNING_MS,
        prefetchEnabled: true,
        prefetchByteBudget: ADAPTATION_DEFAULTS.PREFETCH_BYTE_BUDGET,
        computeLocus: 'server',
        routeMutationsToWal: false,
      };
    case 'CRITICAL_PREEMPT':
      return {
        state,
        mediaTier: 'thumbnail',
        projection: 'delta',
        compressOutgoingGzip: true,
        syncMode: 'paused',
        syncIntervalMs: 0,
        prefetchEnabled: false,
        prefetchByteBudget: 0,
        computeLocus: 'local-edge',
        routeMutationsToWal: true,
      };
    case 'OFFLINE_FIRST':
      return {
        state,
        mediaTier: 'text-only',
        projection: 'delta',
        compressOutgoingGzip: true,
        syncMode: 'paused',
        syncIntervalMs: 0,
        prefetchEnabled: false,
        prefetchByteBudget: 0,
        computeLocus: 'local-edge',
        routeMutationsToWal: true,
      };
    case 'RECONCILING':
      return {
        state,
        mediaTier: 'thumbnail',
        projection: 'delta',
        compressOutgoingGzip: true,
        syncMode: 'draining',
        syncIntervalMs: 0,
        prefetchEnabled: false,
        prefetchByteBudget: 0,
        computeLocus: 'local-edge',
        routeMutationsToWal: true,
      };
  }
}

type TransitionListener = (event: FsmTransitionEvent, policy: StateAdaptationPolicy) => void;

/**
 * Hysteresis Adaptation FSM (WP 3A).
 *
 * Fast escalation on consecutive elevated degradation predictions or hard link loss;
 * damped de-escalation with dwell timers and dual thresholds to prevent oscillation
 * under flapping cellular conditions (e.g. subway_flapping).
 */
export class HysteresisAdaptationFsm {
  private readonly config: HysteresisFsmConfig;
  private state: FsmState = 'OPTIMAL';
  private readonly transitions: FsmTransitionEvent[] = [];
  private readonly listeners = new Set<TransitionListener>();

  private warnConsecutiveTicks = 0;
  private critConsecutiveTicks = 0;
  private recoverDwellStartMs: number | null = null;
  private healthyReachabilityProbes = 0;
  private lastPDegrade = 0;
  private lastDrivers: string[] = [];

  constructor(config?: Partial<HysteresisFsmConfig>) {
    this.config = { ...DEFAULT_FSM_CONFIG, ...config };
  }

  public getState(): FsmState {
    return this.state;
  }

  public getPolicy(throughputKbps = 15_000): StateAdaptationPolicy {
    return getPolicyForState(this.state, throughputKbps);
  }

  public getTransitions(): readonly FsmTransitionEvent[] {
    return this.transitions;
  }

  public subscribe(listener: TransitionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public reset(): void {
    this.state = 'OPTIMAL';
    this.transitions.length = 0;
    this.warnConsecutiveTicks = 0;
    this.critConsecutiveTicks = 0;
    this.recoverDwellStartMs = null;
    this.healthyReachabilityProbes = 0;
    this.lastPDegrade = 0;
    this.lastDrivers = [];
  }

  /**
   * Zero-warning abrupt blackout fast path (handles instant step drops without
   * waiting for ML window escalation).
   */
  public reportHardConnectivityLoss(nowMs: number, reason: string): FsmTransitionEvent | null {
    if (this.state === 'OFFLINE_FIRST') {
      return null;
    }
    this.healthyReachabilityProbes = 0;
    this.recoverDwellStartMs = null;
    return this.transitionTo('OFFLINE_FIRST', nowMs, `hard_loss:${reason}`, Math.max(this.lastPDegrade, 0.99), [
      'Connectivity lost',
    ]);
  }

  /**
   * Called by the PassiveTelemetryCollector when an OFFLINE_FIRST HEAD /health probe succeeds.
   */
  public reportReachabilityProbe(nowMs: number, rttMs: number): FsmTransitionEvent | null {
    if (this.state !== 'OFFLINE_FIRST') {
      return null;
    }
    if (rttMs < this.config.offlineRecoveryMaxRttMs) {
      this.healthyReachabilityProbes += 1;
      if (this.healthyReachabilityProbes >= this.config.offlineRecoveryProbesRequired) {
        this.healthyReachabilityProbes = 0;
        this.recoverDwellStartMs = null;
        return this.transitionTo(
          'RECONCILING',
          nowMs,
          `reachability_restored:${Math.round(rttMs)}ms`,
          this.lastPDegrade,
          ['Link recovered'],
        );
      }
    } else {
      this.healthyReachabilityProbes = 0;
    }
    return null;
  }

  /**
   * Advances the FSM on each 1 Hz telemetry + prediction tick.
   */
  public tick(input: FsmTickInput): FsmTransitionEvent | null {
    const {
      nowMs,
      pDegrade,
      topDrivers = [],
      rttMs,
      throughputKbps,
      stallRatio = 0,
      recentErrorRate = 0,
      isOnline = true,
      walDepth = 0,
    } = input;

    this.lastPDegrade = pDegrade;
    this.lastDrivers = topDrivers;

    // Immediate offline fast-path if browser reports offline or total link collapse
    if (!isOnline || (throughputKbps <= 0 && recentErrorRate >= 0.5)) {
      return this.reportHardConnectivityLoss(nowMs, !isOnline ? 'navigator_offline' : 'zero_throughput');
    }

    const severePhysicalStress =
      rttMs >= 380 || throughputKbps <= 220 || stallRatio >= 0.35 || recentErrorRate >= 0.25;
    const moderatePhysicalStress = rttMs >= 160 || throughputKbps <= 1200 || stallRatio >= 0.15;

    switch (this.state) {
      case 'OPTIMAL': {
        this.recoverDwellStartMs = null;
        const meetsWarn = pDegrade >= this.config.warnThreshold || moderatePhysicalStress;
        const meetsCrit = pDegrade >= this.config.critThreshold || severePhysicalStress;

        this.warnConsecutiveTicks = meetsWarn ? this.warnConsecutiveTicks + 1 : 0;
        this.critConsecutiveTicks = meetsCrit ? this.critConsecutiveTicks + 1 : 0;

        if (this.critConsecutiveTicks >= this.config.escalationTicks) {
          this.warnConsecutiveTicks = 0;
          this.critConsecutiveTicks = 0;
          return this.transitionTo(
            'CRITICAL_PREEMPT',
            nowMs,
            `critical_predicted:p=${pDegrade.toFixed(2)}`,
            pDegrade,
            topDrivers,
          );
        }

        if (this.warnConsecutiveTicks >= this.config.escalationTicks) {
          this.warnConsecutiveTicks = 0;
          return this.transitionTo(
            'DEGRADING_WARNING',
            nowMs,
            `degradation_predicted:p=${pDegrade.toFixed(2)}`,
            pDegrade,
            topDrivers,
          );
        }
        return null;
      }

      case 'DEGRADING_WARNING': {
        const meetsCrit = pDegrade >= this.config.critThreshold || severePhysicalStress;
        this.critConsecutiveTicks = meetsCrit ? this.critConsecutiveTicks + 1 : 0;

        if (this.critConsecutiveTicks >= this.config.escalationTicks) {
          this.critConsecutiveTicks = 0;
          this.recoverDwellStartMs = null;
          return this.transitionTo(
            'CRITICAL_PREEMPT',
            nowMs,
            `escalated_critical:p=${pDegrade.toFixed(2)}`,
            pDegrade,
            topDrivers,
          );
        }

        const isCalm = pDegrade < this.config.recoverOptThreshold && !moderatePhysicalStress;
        if (isCalm) {
          if (this.recoverDwellStartMs === null) {
            this.recoverDwellStartMs = nowMs;
          } else if (nowMs - this.recoverDwellStartMs >= this.config.recoverOptDwellMs) {
            this.recoverDwellStartMs = null;
            return this.transitionTo(
              'OPTIMAL',
              nowMs,
              `recovered_stable:dwell=${this.config.recoverOptDwellMs}ms`,
              pDegrade,
              [],
            );
          }
        } else {
          this.recoverDwellStartMs = null;
        }
        return null;
      }

      case 'CRITICAL_PREEMPT': {
        const canRecover = pDegrade < this.config.recoverCritThreshold && !severePhysicalStress;
        if (canRecover) {
          if (this.recoverDwellStartMs === null) {
            this.recoverDwellStartMs = nowMs;
          } else if (nowMs - this.recoverDwellStartMs >= this.config.recoverCritDwellMs) {
            this.recoverDwellStartMs = null;
            return this.transitionTo(
              'RECONCILING',
              nowMs,
              `critical_recovered:dwell=${this.config.recoverCritDwellMs}ms`,
              pDegrade,
              [],
            );
          }
        } else {
          this.recoverDwellStartMs = null;
        }
        return null;
      }

      case 'OFFLINE_FIRST': {
        // Recovery from OFFLINE_FIRST is driven by reportReachabilityProbe();
        // if live healthy telemetry arrives while online, count it as a probe too.
        if (isOnline && throughputKbps > 250 && rttMs < this.config.offlineRecoveryMaxRttMs) {
          return this.reportReachabilityProbe(nowMs, rttMs);
        }
        return null;
      }

      case 'RECONCILING': {
        // Re-escalate if network collapses again mid-drain
        const reDegraded = pDegrade >= this.config.critThreshold || severePhysicalStress;
        this.critConsecutiveTicks = reDegraded ? this.critConsecutiveTicks + 1 : 0;
        if (this.critConsecutiveTicks >= this.config.escalationTicks) {
          this.critConsecutiveTicks = 0;
          this.recoverDwellStartMs = null;
          return this.transitionTo(
            'CRITICAL_PREEMPT',
            nowMs,
            `reconcile_re_degraded:p=${pDegrade.toFixed(2)}`,
            pDegrade,
            topDrivers,
          );
        }

        // Only return to OPTIMAL once WAL is completely drained AND dwell timer holds
        const readyForOptimal =
          walDepth === 0 && pDegrade < this.config.recoverOptThreshold && !moderatePhysicalStress;
        if (readyForOptimal) {
          if (this.recoverDwellStartMs === null) {
            this.recoverDwellStartMs = nowMs;
          } else if (nowMs - this.recoverDwellStartMs >= this.config.recoverOptDwellMs) {
            this.recoverDwellStartMs = null;
            return this.transitionTo(
              'OPTIMAL',
              nowMs,
              'wal_drained_and_stable',
              pDegrade,
              [],
            );
          }
        } else {
          this.recoverDwellStartMs = null;
        }
        return null;
      }
    }
  }

  private transitionTo(
    toState: FsmState,
    ts: number,
    triggerReason: string,
    pDegrade: number,
    topDrivers: string[],
  ): FsmTransitionEvent {
    const event: FsmTransitionEvent = {
      ts,
      fromState: this.state,
      toState,
      triggerReason,
      pDegrade,
      topDrivers,
    };
    this.state = toState;
    this.transitions.push(event);
    const policy = this.getPolicy();
    for (const listener of this.listeners) {
      listener(event, policy);
    }
    return event;
  }
}
