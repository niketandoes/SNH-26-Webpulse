import { describe, expect, it } from 'vitest';
import { TelemetryRingBuffer } from '@webpulse/shared';
import { predictDegradation } from '../../workers/predictorModel.generated.js';
import { HysteresisAdaptationFsm, getPolicyForState } from '../fsm.js';

describe('Hysteresis Adaptation FSM (WP 3A)', () => {
  it('enforces explicit graduated sync intervals and policy matrix across all 5 states', () => {
    expect(getPolicyForState('OPTIMAL').syncIntervalMs).toBe(2000);
    expect(getPolicyForState('OPTIMAL').computeLocus).toBe('server');
    expect(getPolicyForState('OPTIMAL').mediaTier).toBe('high');

    expect(getPolicyForState('DEGRADING_WARNING', 1200).syncIntervalMs).toBe(10000);
    expect(getPolicyForState('DEGRADING_WARNING', 1200).prefetchEnabled).toBe(true);
    expect(getPolicyForState('DEGRADING_WARNING', 1200).compressOutgoingGzip).toBe(true);

    expect(getPolicyForState('CRITICAL_PREEMPT').syncMode).toBe('paused');
    expect(getPolicyForState('CRITICAL_PREEMPT').computeLocus).toBe('local-edge');
    expect(getPolicyForState('CRITICAL_PREEMPT').prefetchEnabled).toBe(false);

    expect(getPolicyForState('OFFLINE_FIRST').syncMode).toBe('paused');
    expect(getPolicyForState('OFFLINE_FIRST').computeLocus).toBe('local-edge');
    expect(getPolicyForState('OFFLINE_FIRST').mediaTier).toBe('text-only');

    expect(getPolicyForState('RECONCILING').syncMode).toBe('draining');
    expect(getPolicyForState('RECONCILING').routeMutationsToWal).toBe(true);
  });

  it('predicts tunnel_fade_15s degradation >= 5s before blackout using the real <20 KB ML model', () => {
    const rb = new TelemetryRingBuffer();
    const fsm = new HysteresisAdaptationFsm();

    let firstWarningSec: number | null = null;
    let firstCriticalSec: number | null = null;
    const blackoutSec = 20;

    for (let sec = 0; sec <= 25; sec += 1) {
      let rttMs = 20;
      let throughputKbps = 20_000;
      let stallRatio = 0;
      let skewMs = 3;
      let errorRate = 0;

      if (sec >= 10 && sec < 20) {
        const p = (sec - 10) / 10;
        throughputKbps = Math.round(20_000 * Math.pow(120 / 20_000, p));
        rttMs = Math.round(20 + 440 * p * p);
        stallRatio = Math.min(0.45, p * 0.35);
        skewMs = Math.round(4 + 80 * p);
        errorRate = p > 0.6 ? 0.12 : 0.01;
      } else if (sec >= 20) {
        throughputKbps = 0;
        rttMs = 999;
        stallRatio = 1;
        skewMs = 200;
        errorRate = 1;
      }

      rb.push({
        rttMs,
        throughputKbps,
        inflightMaxAgeMs: rttMs * 1.4,
        stallRatio,
        wsHeartbeatSkewMs: skewMs,
        errorRate,
      });

      const pred = predictDegradation(rb.getFeatureArray());
      fsm.tick({
        nowMs: sec * 1000,
        pDegrade: pred.pDegrade,
        topDrivers: pred.topDrivers,
        rttMs,
        throughputKbps,
        stallRatio,
        recentErrorRate: errorRate,
      });

      if (firstWarningSec === null && fsm.getState() === 'DEGRADING_WARNING') {
        firstWarningSec = sec;
      }
      if (firstCriticalSec === null && fsm.getState() === 'CRITICAL_PREEMPT') {
        firstCriticalSec = sec;
      }
    }

    expect(firstWarningSec).not.toBeNull();
    expect(blackoutSec - firstWarningSec!).toBeGreaterThanOrEqual(5);
    expect(firstCriticalSec).not.toBeNull();
    expect(firstCriticalSec!).toBeLessThan(blackoutSec);
    expect(fsm.getState()).toBe('OFFLINE_FIRST');
  });

  it('enters OFFLINE_FIRST within <1s on abrupt zero-warning blackout and recovers via RECONCILING', () => {
    const fsm = new HysteresisAdaptationFsm();

    // 10s calm optimal
    for (let s = 0; s < 10; s += 1) {
      fsm.tick({
        nowMs: s * 1000,
        pDegrade: 0.04,
        rttMs: 20,
        throughputKbps: 20_000,
      });
    }
    expect(fsm.getState()).toBe('OPTIMAL');

    // Sudden step-blackout at t=10s via hard connectivity loss
    const ev = fsm.reportHardConnectivityLoss(10_200, 'econnreset_burst');
    expect(ev?.toState).toBe('OFFLINE_FIRST');
    expect(fsm.getState()).toBe('OFFLINE_FIRST');

    // Recovery requires 2 consecutive healthy reachability probes (< 250 ms)
    expect(fsm.reportReachabilityProbe(25_000, 90)).toBeNull();
    expect(fsm.getState()).toBe('OFFLINE_FIRST');

    const recEv = fsm.reportReachabilityProbe(28_000, 85);
    expect(recEv?.toState).toBe('RECONCILING');

    // Holds RECONCILING while WAL is still draining, then transitions to OPTIMAL after 6s dwell
    fsm.tick({ nowMs: 30_000, pDegrade: 0.05, rttMs: 24, throughputKbps: 18_000, walDepth: 5 });
    expect(fsm.getState()).toBe('RECONCILING');

    fsm.tick({ nowMs: 31_000, pDegrade: 0.05, rttMs: 24, throughputKbps: 18_000, walDepth: 0 });
    expect(fsm.getState()).toBe('RECONCILING');

    fsm.tick({ nowMs: 37_500, pDegrade: 0.05, rttMs: 24, throughputKbps: 18_000, walDepth: 0 });
    expect(fsm.getState()).toBe('OPTIMAL');
  });

  it('prevents rapid per-second oscillation during 60s subway_flapping stress', () => {
    const fsm = new HysteresisAdaptationFsm();

    for (let sec = 0; sec < 60; sec += 1) {
      // Alternate every 3 seconds between noisy spike and brief calm
      const inBadPhase = Math.floor(sec / 3) % 2 === 1;
      fsm.tick({
        nowMs: sec * 1000,
        pDegrade: inBadPhase ? 0.85 : 0.10,
        rttMs: inBadPhase ? 520 : 28,
        throughputKbps: inBadPhase ? 90 : 12_000,
        stallRatio: inBadPhase ? 0.45 : 0,
        walDepth: 0,
      });
    }

    // Because 3s calm intervals are shorter than 5s/6s recovery dwell timers,
    // hysteresis holds CRITICAL_PREEMPT instead of flapping every 3 seconds!
    expect(fsm.getTransitions().length).toBeLessThanOrEqual(4);
    expect(fsm.getState()).toBe('CRITICAL_PREEMPT');
  });
});
