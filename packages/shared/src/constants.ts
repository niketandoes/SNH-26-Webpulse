export const PORTS = {
  CONSOLE: 4000,
  CLIENT_NAIVE: 4001,
  CLIENT_REACTIVE: 4002,
  CLIENT_PREDICTIVE: 4003,
  CHAOS_CONTROL: 5000,
  CHAOS_PIPE_NAIVE: 5001,
  CHAOS_PIPE_REACTIVE: 5002,
  CHAOS_PIPE_PREDICTIVE: 5003,
  GATEWAY: 6000,
} as const;

export const HEADERS = {
  CLIENT_TIER: 'x-webpulse-client-tier',
  MEDIA_TIER: 'x-webpulse-media-tier',
  PROJECTION: 'x-webpulse-projection',
  CLIENT_STATE: 'x-webpulse-client-state',
  IDEMPOTENCY_KEY: 'idempotency-key',
  CAUSAL_SEQ: 'x-causal-seq',
  ASSET_BYTES: 'x-asset-bytes',
} as const;

export const FSM_STATES = [
  'OPTIMAL',
  'DEGRADING_WARNING',
  'CRITICAL_PREEMPT',
  'OFFLINE_FIRST',
  'RECONCILING',
] as const;

export const CLIENT_TIERS = ['naive', 'reactive', 'predictive'] as const;

export const MEDIA_TIERS = ['high', 'medium', 'thumbnail', 'text-only'] as const;

export const PROJECTION_MODES = ['full', 'compact', 'delta'] as const;

export const COMPUTE_LOCI = ['server', 'local-edge'] as const;

export const SYNC_MODES = ['realtime', 'throttled', 'paused', 'draining'] as const;

export const TRACE_SCENARIO_IDS = [
  'tunnel_fade_15s',
  'abrupt_blackout_15s',
  'subway_flapping',
  'congestion_ramp',
  'high_packet_loss',
  'burst_recovery_1000',
] as const;

/**
 * Fixed-order 11-element feature vector shared identically between the
 * Python RTX 4050 trainer and the <20 KB TypeScript Web Worker predictor.
 */
export const TELEMETRY_FEATURE_NAMES = [
  'rtt_ms_last',
  'rtt_ms_mean',
  'rtt_ms_p95',
  'rtt_slope',
  'jitter_ms',
  'throughput_kbps_last',
  'throughput_slope',
  'inflight_max_age_ms',
  'stall_ratio',
  'ws_heartbeat_skew_ms',
  'recent_error_rate',
] as const;

export const ADAPTATION_DEFAULTS = {
  PREFETCH_BYTE_BUDGET: 250 * 1024,
  SYNC_INTERVAL_OPTIMAL_MS: 2000,
  SYNC_INTERVAL_WARNING_MS: 10000,
  FSM_WARN_THRESHOLD: 0.55,
  FSM_CRIT_THRESHOLD: 0.78,
  FSM_RECOVER_CRIT_THRESHOLD: 0.45,
  FSM_RECOVER_OPT_THRESHOLD: 0.30,
  FSM_ESCALATION_CONSECUTIVE_TICKS: 2,
  FSM_RECOVER_CRIT_DWELL_MS: 5000,
  FSM_RECOVER_OPT_DWELL_MS: 6000,
  COMPUTE_SERVER_FAILOVER_MS: 800,
} as const;
