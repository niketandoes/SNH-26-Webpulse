"""Shared 11-feature rolling-window telemetry extractor.

Must stay numerically identical (< 1e-5) to packages/shared/src/telemetry.ts.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

FEATURE_NAMES: tuple[str, ...] = (
    "rtt_ms_last",
    "rtt_ms_mean",
    "rtt_ms_p95",
    "rtt_slope",
    "jitter_ms",
    "throughput_kbps_last",
    "throughput_slope",
    "inflight_max_age_ms",
    "stall_ratio",
    "ws_heartbeat_skew_ms",
    "recent_error_rate",
)

WINDOW_SIZE = 10


@dataclass(frozen=True)
class TelemetrySample:
    rtt_ms: float
    throughput_kbps: float
    inflight_max_age_ms: float
    stall_ratio: float
    ws_heartbeat_skew_ms: float
    error_rate: float


def _clamp01(value: float) -> float:
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return float(value)


def _linear_percentile(values: Sequence[float], pct: float) -> float:
    n = len(values)
    if n == 0:
        return 0.0
    sorted_vals = sorted(values)
    if n == 1:
        return float(sorted_vals[0])
    pos = (pct / 100.0) * (n - 1)
    lo = int(pos)
    hi = min(n - 1, lo + 1)
    frac = pos - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def _ols_slope(values: Sequence[float]) -> float:
    n = len(values)
    if n < 2:
        return 0.0
    mean_x = (n - 1) / 2.0
    mean_y = sum(values) / n
    num = 0.0
    den = 0.0
    for i, y in enumerate(values):
        dx = i - mean_x
        num += dx * (y - mean_y)
        den += dx * dx
    return float(num / den) if den > 0.0 else 0.0


def compute_feature_vector(window: Sequence[TelemetrySample]) -> dict[str, float]:
    """Compute the exact 11-feature vector from a 1..10 sample 1 Hz rolling window."""
    if not window:
        return {
            "rtt_ms_last": 25.0,
            "rtt_ms_mean": 25.0,
            "rtt_ms_p95": 25.0,
            "rtt_slope": 0.0,
            "jitter_ms": 0.0,
            "throughput_kbps_last": 15000.0,
            "throughput_slope": 0.0,
            "inflight_max_age_ms": 0.0,
            "stall_ratio": 0.0,
            "ws_heartbeat_skew_ms": 0.0,
            "recent_error_rate": 0.0,
        }

    tail = window[-WINDOW_SIZE:]
    n = len(tail)
    rtts = [float(s.rtt_ms) for s in tail]
    bws = [float(s.throughput_kbps) for s in tail]

    rtt_mean = sum(rtts) / n
    rtt_p95 = _linear_percentile(rtts, 95.0)
    rtt_slope = _ols_slope(rtts)
    bw_slope = _ols_slope(bws)

    if n >= 2:
        jitter = sum(abs(rtts[i] - rtts[i - 1]) for i in range(1, n)) / (n - 1)
    else:
        jitter = 0.0

    stall_mean = _clamp01(sum(float(s.stall_ratio) for s in tail) / n)
    skew_mean = max(0.0, sum(float(s.ws_heartbeat_skew_ms) for s in tail) / n)
    err_mean = _clamp01(sum(float(s.error_rate) for s in tail) / n)

    return {
        "rtt_ms_last": rtts[-1],
        "rtt_ms_mean": rtt_mean,
        "rtt_ms_p95": rtt_p95,
        "rtt_slope": rtt_slope,
        "jitter_ms": jitter,
        "throughput_kbps_last": bws[-1],
        "throughput_slope": bw_slope,
        "inflight_max_age_ms": max(0.0, float(tail[-1].inflight_max_age_ms)),
        "stall_ratio": stall_mean,
        "ws_heartbeat_skew_ms": skew_mean,
        "recent_error_rate": err_mean,
    }


def compute_feature_array(window: Sequence[TelemetrySample]) -> list[float]:
    vec = compute_feature_vector(window)
    return [vec[name] for name in FEATURE_NAMES]
