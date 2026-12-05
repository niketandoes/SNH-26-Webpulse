import type { TraceFrame, TraceScenario, TraceScenarioId } from '@webpulse/shared';

export const TICK_MS = 250;

export const PASSTHROUGH_FRAME: TraceFrame = {
  tMs: 0,
  bandwidthKbps: 200_000,
  latencyMs: 2,
  jitterMs: 0,
  dropRate: 0,
  resetProbability: 0,
  labelDegradingSoon: 0,
};

function lerp(a: number, b: number, t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return a + (b - a) * clamped;
}

function buildFrames(durationMs: number, fn: (tMs: number) => Omit<TraceFrame, 'tMs'>): TraceFrame[] {
  const frames: TraceFrame[] = [];
  for (let tMs = 0; tMs <= durationMs; tMs += TICK_MS) {
    frames.push({ tMs, ...fn(tMs) });
  }
  return frames;
}

/**
 * 1. Tunnel Fade (15s blackout with 10s realistic physical precursor)
 * 0-10s: Optimal 4G/5G (20 Mbps, 20ms RTT)
 * 10-20s: Physical fade (RTT 20->460ms, jitter 3->95ms, BW 20Mbps->120kbps)
 * 20-35s: Total tunnel blackout (0 kbps, socket resets)
 * 35-50s: Ramp recovery (250kbps -> 20Mbps)
 */
const tunnelFade15s: TraceScenario = {
  id: 'tunnel_fade_15s',
  name: 'Tunnel Fade (10s Precursor + 15s Blackout)',
  description:
    'Realistic physical tunnel entry with 10s rising RTT, jitter spikes, and collapsing bandwidth prior to 15s complete signal loss.',
  durationMs: 50_000,
  hasPrecursor: true,
  frames: buildFrames(50_000, (t) => {
    if (t < 10_000) {
      return {
        bandwidthKbps: 20_000,
        latencyMs: 20,
        jitterMs: 4,
        dropRate: 0,
        resetProbability: 0,
        labelDegradingSoon: t >= 5_000 ? 1 : 0,
      };
    }
    if (t < 20_000) {
      const p = (t - 10_000) / 10_000;
      // Exponential bandwidth decay mimicking RF path-loss fade
      const bw = Math.round(20_000 * Math.pow(120 / 20_000, p));
      return {
        bandwidthKbps: bw,
        latencyMs: Math.round(lerp(20, 460, p * p)),
        jitterMs: Math.round(lerp(4, 95, p)),
        dropRate: Number(lerp(0, 0.12, p).toFixed(3)),
        resetProbability: Number(lerp(0, 0.08, p).toFixed(3)),
        labelDegradingSoon: 1,
      };
    }
    if (t < 35_000) {
      return {
        bandwidthKbps: 0,
        latencyMs: 0,
        jitterMs: 0,
        dropRate: 1,
        resetProbability: 1,
        labelDegradingSoon: 1,
      };
    }
    const r = (t - 35_000) / 15_000;
    return {
      bandwidthKbps: Math.round(lerp(350, 20_000, r)),
      latencyMs: Math.round(lerp(280, 22, r)),
      jitterMs: Math.round(lerp(45, 4, r)),
      dropRate: Number(lerp(0.05, 0, r).toFixed(3)),
      resetProbability: 0,
      labelDegradingSoon: 0,
    };
  }),
};

/**
 * 2. Abrupt Zero-Warning Blackout (15s)
 * Instant step-drop with zero precursor signal -> tests instant offline fallback
 * and verifies honest ML scope boundary.
 */
const abruptBlackout15s: TraceScenario = {
  id: 'abrupt_blackout_15s',
  name: 'Abrupt Zero-Warning Blackout (15s)',
  description:
    'Instantaneous step-function link severing with zero precursor telemetry. Tests instant offline-first fallback rather than proactive prediction.',
  durationMs: 45_000,
  hasPrecursor: false,
  frames: buildFrames(45_000, (t) => {
    if (t < 15_000 || t >= 30_000) {
      return {
        bandwidthKbps: 20_000,
        latencyMs: 18,
        jitterMs: 3,
        dropRate: 0,
        resetProbability: 0,
        labelDegradingSoon: 0,
      };
    }
    return {
      bandwidthKbps: 0,
      latencyMs: 0,
      jitterMs: 0,
      dropRate: 1,
      resetProbability: 1,
      labelDegradingSoon: 0,
    };
  }),
};

/**
 * 3. Subway Flapping
 * Repeated 6-8s oscillations between good 4G and severe degradation to stress-test
 * Hysteresis FSM dwell & anti-oscillation behavior.
 */
const subwayFlapping: TraceScenario = {
  id: 'subway_flapping',
  name: 'Subway Flapping (Hysteresis Stress)',
  description:
    'Alternating 7-second bursts of clean 4G and severe 80kbps/600ms congestion with 15% mid-flight resets.',
  durationMs: 60_000,
  hasPrecursor: true,
  frames: buildFrames(60_000, (t) => {
    const cycle = t % 14_000;
    const isDegraded = cycle >= 7_000;
    const approachingDrop = cycle >= 4_500 && cycle < 7_000;
    if (!isDegraded) {
      return {
        bandwidthKbps: approachingDrop ? 3_500 : 12_000,
        latencyMs: approachingDrop ? 130 : 28,
        jitterMs: approachingDrop ? 38 : 6,
        dropRate: approachingDrop ? 0.03 : 0,
        resetProbability: 0,
        labelDegradingSoon: approachingDrop ? 1 : 0,
      };
    }
    return {
      bandwidthKbps: 80,
      latencyMs: 600,
      jitterMs: 140,
      dropRate: 0.15,
      resetProbability: 0.15,
      labelDegradingSoon: 1,
    };
  }),
};

/**
 * 4. Congestion Ramp
 * Gradual 30s bandwidth collapse (15 Mbps -> 64 kbps) + sustained congestion.
 */
const congestionRamp: TraceScenario = {
  id: 'congestion_ramp',
  name: 'Congestion Ramp (15 Mbps -> 64 kbps)',
  description:
    'Gradual 30s cell-edge bandwidth collapse with rising RTT/jitter, testing media downgrade, gzip+delta, sync throttling, and Local Edge compute.',
  durationMs: 60_000,
  hasPrecursor: true,
  frames: buildFrames(60_000, (t) => {
    if (t < 5_000) {
      return {
        bandwidthKbps: 15_000,
        latencyMs: 22,
        jitterMs: 4,
        dropRate: 0,
        resetProbability: 0,
        labelDegradingSoon: 0,
      };
    }
    if (t < 35_000) {
      const p = (t - 5_000) / 30_000;
      const bw = Math.round(15_000 * Math.pow(64 / 15_000, p));
      return {
        bandwidthKbps: bw,
        latencyMs: Math.round(lerp(22, 360, p)),
        jitterMs: Math.round(lerp(4, 120, p)),
        dropRate: Number(lerp(0, 0.08, p).toFixed(3)),
        resetProbability: Number(lerp(0, 0.04, p).toFixed(3)),
        labelDegradingSoon: 1,
      };
    }
    if (t < 50_000) {
      return {
        bandwidthKbps: 64,
        latencyMs: 360,
        jitterMs: 120,
        dropRate: 0.08,
        resetProbability: 0.04,
        labelDegradingSoon: 1,
      };
    }
    const r = (t - 50_000) / 10_000;
    return {
      bandwidthKbps: Math.round(lerp(200, 15_000, r)),
      latencyMs: Math.round(lerp(250, 22, r)),
      jitterMs: Math.round(lerp(60, 4, r)),
      dropRate: 0,
      resetProbability: 0,
      labelDegradingSoon: 0,
    };
  }),
};

/**
 * 5. High Packet Loss (15%)
 */
const highPacketLoss: TraceScenario = {
  id: 'high_packet_loss',
  name: 'High Packet Loss (15% Mid-Flight Resets)',
  description:
    'Sustained 15% packet/socket drop rate with elevated jitter on a constrained 500 kbps link.',
  durationMs: 55_000,
  hasPrecursor: true,
  frames: buildFrames(55_000, (t) => {
    if (t < 5_000 || t >= 45_000) {
      return {
        bandwidthKbps: 15_000,
        latencyMs: 24,
        jitterMs: 4,
        dropRate: 0,
        resetProbability: 0,
        labelDegradingSoon: t >= 2_000 && t < 5_000 ? 1 : 0,
      };
    }
    return {
      bandwidthKbps: 500,
      latencyMs: 140,
      jitterMs: 65,
      dropRate: 0.15,
      resetProbability: 0.15,
      labelDegradingSoon: 1,
    };
  }),
};

/**
 * 6. 1,000-Event Burst Recovery
 */
const burstRecovery1000: TraceScenario = {
  id: 'burst_recovery_1000',
  name: '1,000-Event Burst Recovery',
  description:
    'Extended 25s blackout for queuing 1,000 offline mutations (including 409/400 poison pills), followed by a constrained 400 kbps recovery drain window.',
  durationMs: 55_000,
  hasPrecursor: true,
  frames: buildFrames(55_000, (t) => {
    if (t < 5_000) {
      const p = t / 5_000;
      return {
        bandwidthKbps: Math.round(lerp(15_000, 400, p)),
        latencyMs: Math.round(lerp(20, 260, p)),
        jitterMs: Math.round(lerp(4, 65, p)),
        dropRate: 0,
        resetProbability: 0,
        labelDegradingSoon: 1,
      };
    }
    if (t < 30_000) {
      return {
        bandwidthKbps: 0,
        latencyMs: 0,
        jitterMs: 0,
        dropRate: 1,
        resetProbability: 1,
        labelDegradingSoon: 1,
      };
    }
    return {
      bandwidthKbps: 400,
      latencyMs: 95,
      jitterMs: 20,
      dropRate: 0.01,
      resetProbability: 0,
      labelDegradingSoon: 0,
    };
  }),
};

export const SCENARIOS: Record<TraceScenarioId, TraceScenario> = {
  tunnel_fade_15s: tunnelFade15s,
  abrupt_blackout_15s: abruptBlackout15s,
  subway_flapping: subwayFlapping,
  congestion_ramp: congestionRamp,
  high_packet_loss: highPacketLoss,
  burst_recovery_1000: burstRecovery1000,
};

export function getFrameAtTime(scenario: TraceScenario, elapsedMs: number): TraceFrame {
  if (scenario.frames.length === 0) {
    return PASSTHROUGH_FRAME;
  }
  const idx = Math.min(
    scenario.frames.length - 1,
    Math.max(0, Math.floor(elapsedMs / TICK_MS)),
  );
  return scenario.frames[idx] ?? PASSTHROUGH_FRAME;
}
