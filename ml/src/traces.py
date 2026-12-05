"""Real-world Ghent 4G/LTE trace ingestion + stochastic fading channel augmentation.

Strictly separates trace sessions across train/val/test splits to eliminate
circular validation, and tags each window as gradual_fade, abrupt_blackout,
transient_blip, or stable.
"""

from __future__ import annotations

import math
import subprocess
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import numpy as np

from .features import FEATURE_NAMES, TelemetrySample, WINDOW_SIZE, compute_feature_vector

GHENT_URLS: tuple[str, ...] = (
    "https://users.ugent.be/~jvdrhoof/dataset-4g/logs/logs_all.zip",
    "http://users.ugent.be/~jvdrhoof/dataset-4g/logs/logs_all.zip",
)

DEGRADE_BW_KBPS = 250.0
DEGRADE_RTT_MS = 350.0
DEGRADE_ERR_RATE = 0.15
HORIZON_START_S = 5
HORIZON_END_S = 15


@dataclass
class TraceSession:
    session_id: str
    source: str  # "ghent_4g" | "stochastic_fading"
    profile: str  # transport mode or fading regime
    samples: list[TelemetrySample]
    abrupt_blackout_seconds: set[int]
    transient_blip_seconds: set[int]


def download_ghent_4g_traces(raw_dir: Path, timeout_s: int = 30) -> list[Path]:
    """Download and extract the public Ghent University 4G/LTE mobility logs."""
    ghent_dir = raw_dir / "ghent_4g"
    ghent_dir.mkdir(parents=True, exist_ok=True)

    existing = sorted(p for p in ghent_dir.rglob("report_*") if p.is_file())
    if existing:
        return existing

    zip_path = ghent_dir / "logs_all.zip"
    if not zip_path.exists():
        last_err: Exception | None = None
        for url in GHENT_URLS:
            try:
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": "WebPulse-Dataset-Fetcher/1.0"},
                )
                with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                    zip_path.write_bytes(resp.read())
                last_err = None
                break
            except Exception as exc:  # noqa: BLE001
                last_err = exc
        if not zip_path.exists():
            # Fallback to OS curl (uses OS native TLS trust store for university intermediate chains)
            for url in GHENT_URLS:
                res = subprocess.run(
                    ["curl", "-fsSL", "-o", str(zip_path), url],
                    capture_output=True,
                    check=False,
                )
                if res.returncode == 0 and zip_path.exists() and zip_path.stat().st_size > 0:
                    last_err = None
                    break
        if last_err is not None and not zip_path.exists():
            raise RuntimeError(f"Failed to download Ghent 4G dataset: {last_err}") from last_err

    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(ghent_dir)

    return sorted(p for p in ghent_dir.rglob("report_*") if p.is_file())


def _is_degraded(s: TelemetrySample) -> bool:
    return (
        s.throughput_kbps < DEGRADE_BW_KBPS
        or s.rtt_ms > DEGRADE_RTT_MS
        or s.error_rate >= DEGRADE_ERR_RATE
    )


def _derive_coupled_samples_from_bw(
    bw_kbps_series: np.ndarray,
    rng: np.random.Generator,
    base_rtt: float,
) -> list[TelemetrySample]:
    """Derive physically coupled RTT, jitter, inflight age, stalls, skew, and error rate
    from real measured 1 Hz 4G/LTE throughput traces using an M/M/1-inspired queueing
    latency model + AR(1) wireless noise."""
    samples: list[TelemetrySample] = []
    prev_rtt = base_rtt
    ar_noise = 0.0

    for bw_raw in bw_kbps_series:
        bw = float(max(0.0, bw_raw))
        ar_noise = 0.55 * ar_noise + float(rng.normal(0.0, 6.0))

        if bw < 20.0:
            rtt = min(1400.0, max(520.0, prev_rtt + abs(ar_noise) * 8.0 + 180.0))
            err = float(np.clip(0.35 + rng.uniform(0.0, 0.5), 0.0, 1.0))
            stall = float(np.clip(0.45 + rng.uniform(0.0, 0.45), 0.0, 1.0))
            inflight = float(np.clip(rtt * 2.2 + rng.uniform(150.0, 900.0), 0.0, 5000.0))
        else:
            # Queueing latency rises inversely as bottleneck bandwidth drops below ~2 Mbps
            queue_delay = 58_000.0 / (bw + 85.0)
            rtt = float(max(12.0, base_rtt + queue_delay + ar_noise))
            congestion_factor = float(np.clip((420.0 - bw) / 420.0, 0.0, 1.0))
            err = float(
                np.clip(
                    congestion_factor * 0.22 + (0.04 if rtt > 360.0 else 0.0) + rng.normal(0.0, 0.01),
                    0.0,
                    1.0,
                )
            )
            stall = float(
                np.clip(
                    congestion_factor * 0.32 + max(0.0, (rtt - 220.0) / 800.0),
                    0.0,
                    1.0,
                )
            )
            inflight = float(max(0.0, rtt * (1.05 + congestion_factor * 1.4) + rng.uniform(0.0, 45.0)))

        skew = float(max(0.0, abs(rtt - prev_rtt) * 0.72 + abs(rng.normal(0.0, 4.0))))
        samples.append(
            TelemetrySample(
                rtt_ms=round(rtt, 3),
                throughput_kbps=round(bw, 3),
                inflight_max_age_ms=round(inflight, 3),
                stall_ratio=round(stall, 4),
                ws_heartbeat_skew_ms=round(skew, 3),
                error_rate=round(err, 4),
            )
        )
        prev_rtt = rtt

    return samples


def parse_ghent_4g_file(path: Path, seed: int) -> TraceSession | None:
    """Parse one Ghent 4G log (ts_ms rel_ms lat lon bytes duration_ms) into 1 Hz samples."""
    bw_by_sec: dict[int, list[float]] = {}
    with path.open("r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            parts = line.strip().split()
            if len(parts) < 6:
                continue
            try:
                rel_ms = float(parts[1])
                n_bytes = float(parts[4])
                dur_ms = float(parts[5])
            except ValueError:
                continue
            if dur_ms <= 0.0:
                continue
            sec = int(rel_ms // 1000.0)
            kbps = (n_bytes * 8.0) / dur_ms  # (bytes * 8 bits) / ms == kbps
            bw_by_sec.setdefault(sec, []).append(min(50_000.0, max(0.0, kbps)))

    if len(bw_by_sec) < 40:
        return None

    min_sec = min(bw_by_sec)
    max_sec = max(bw_by_sec)
    total_secs = min(max_sec - min_sec + 1, 900)
    bw_series = np.zeros(total_secs, dtype=np.float64)
    last_known = 5000.0

    for i in range(total_secs):
        vals = bw_by_sec.get(min_sec + i)
        if vals:
            last_known = float(sum(vals) / len(vals))
            bw_series[i] = last_known
        else:
            # Missing reporting second during mobility log indicates stalled/zero throughput
            bw_series[i] = 0.0

    name = path.name
    profile = "unknown"
    for mode in ("bicycle", "bus", "car", "foot", "train", "tram"):
        if mode in name.lower():
            profile = mode
            break

    rng = np.random.default_rng(seed)
    base_rtt = float(rng.uniform(22.0, 48.0))
    samples = _derive_coupled_samples_from_bw(bw_series, rng, base_rtt)

    # Identify genuine abrupt drops (high BW -> sudden collapse within 1s)
    abrupt: set[int] = set()
    for t in range(1, len(samples)):
        if bw_series[t - 1] > 1500.0 and bw_series[t] < 50.0:
            abrupt.add(t)

    return TraceSession(
        session_id=f"ghent_{name}",
        source="ghent_4g",
        profile=profile,
        samples=samples,
        abrupt_blackout_seconds=abrupt,
        transient_blip_seconds=set(),
    )


def generate_stochastic_sessions(count: int = 36, base_seed: int = 2026) -> list[TraceSession]:
    """Generate parameterized Rayleigh/Markov wireless fading traces with randomized
    ramp durations (4-20s), non-linear decay curves, transient false-alarm blips, and
    abrupt zero-warning blackouts (strictly distinct from Chaos Proxy scripts)."""
    regimes = ("exponential_fade", "sigmoid_congestion", "lognormal_burst", "mixed_mobility")
    sessions: list[TraceSession] = []

    for idx in range(count):
        rng = np.random.default_rng(base_seed + idx * 97)
        regime = regimes[idx % len(regimes)]
        duration = int(rng.integers(140, 240))
        bw_series = np.full(duration, float(rng.uniform(7_000.0, 24_000.0)), dtype=np.float64)
        abrupt_secs: set[int] = set()
        blip_secs: set[int] = set()

        # Baseline Rayleigh-like multiplicative mobility fluctuation
        walk = 0.0
        for t in range(duration):
            walk = 0.85 * walk + float(rng.normal(0.0, 0.14))
            bw_series[t] *= math.exp(np.clip(walk, -0.7, 0.6))

        # Inject 2-3 randomized gradual fade episodes per session
        cursor = int(rng.integers(18, 30))
        while cursor < duration - 40:
            roll = float(rng.uniform(0.0, 1.0))
            if roll < 0.62:
                # Gradual physical fade with randomized shape & duration (4..20s)
                ramp_len = int(rng.integers(5, 19))
                hold_len = int(rng.integers(8, 20))
                rec_len = int(rng.integers(6, 15))
                start_bw = max(2500.0, float(bw_series[cursor]))
                floor_bw = float(rng.choice([0.0, 35.0, 90.0, 150.0]))

                for k in range(ramp_len):
                    t = cursor + k
                    if t >= duration:
                        break
                    p = (k + 1) / ramp_len
                    if regime == "exponential_fade":
                        factor = math.pow(max(0.005, floor_bw / start_bw), p)
                        bw_series[t] = start_bw * factor * float(rng.uniform(0.85, 1.15))
                    elif regime == "sigmoid_congestion":
                        sig = 1.0 / (1.0 + math.exp(-8.0 * (p - 0.55)))
                        bw_series[t] = start_bw * (1.0 - sig) + floor_bw * sig
                    else:
                        bw_series[t] = start_bw * math.pow(1.0 - p, 1.8) + floor_bw

                for k in range(hold_len):
                    t = cursor + ramp_len + k
                    if t >= duration:
                        break
                    bw_series[t] = floor_bw * float(rng.uniform(0.6, 1.25))

                for k in range(rec_len):
                    t = cursor + ramp_len + hold_len + k
                    if t >= duration:
                        break
                    p = (k + 1) / rec_len
                    bw_series[t] = floor_bw + (start_bw - floor_bw) * p

                cursor += ramp_len + hold_len + rec_len + int(rng.integers(14, 28))
            elif roll < 0.84:
                # Transient 1-2s blip (false-alarm hard negative: recovers immediately!)
                blip_len = int(rng.integers(1, 3))
                for k in range(blip_len):
                    t = cursor + k
                    if t < duration:
                        bw_series[t] = float(rng.uniform(500.0, 1400.0))
                        blip_secs.add(t)
                cursor += blip_len + int(rng.integers(12, 22))
            else:
                # Abrupt zero-warning blackout (zero precursor -> tests honest boundary!)
                hold_len = int(rng.integers(8, 16))
                abrupt_secs.add(cursor)
                for k in range(hold_len):
                    t = cursor + k
                    if t < duration:
                        bw_series[t] = 0.0
                cursor += hold_len + int(rng.integers(18, 28))

        base_rtt = float(rng.uniform(18.0, 45.0))
        samples = _derive_coupled_samples_from_bw(bw_series, rng, base_rtt)

        # Boost RTT slightly during transient blips to create realistic hard negatives
        for t in blip_secs:
            s = samples[t]
            samples[t] = TelemetrySample(
                rtt_ms=round(s.rtt_ms + float(rng.uniform(60.0, 130.0)), 3),
                throughput_kbps=s.throughput_kbps,
                inflight_max_age_ms=round(s.inflight_max_age_ms + 90.0, 3),
                stall_ratio=s.stall_ratio,
                ws_heartbeat_skew_ms=round(s.ws_heartbeat_skew_ms + 35.0, 3),
                error_rate=s.error_rate,
            )

        sessions.append(
            TraceSession(
                session_id=f"stoch_{regime}_{idx:03d}",
                source="stochastic_fading",
                profile=regime,
                samples=samples,
                abrupt_blackout_seconds=abrupt_secs,
                transient_blip_seconds=blip_secs,
            )
        )

    return sessions


def build_labeled_rows(sessions: Iterable[TraceSession]) -> list[dict[str, object]]:
    """Extract 1 Hz 10-second rolling-window feature vectors and [t+5s, t+15s] labels."""
    rows: list[dict[str, object]] = []

    for sess in sessions:
        samples = sess.samples
        n = len(samples)
        if n <= WINDOW_SIZE + HORIZON_END_S:
            continue

        degraded_flags = [_is_degraded(s) for s in samples]

        for t in range(WINDOW_SIZE - 1, n - HORIZON_END_S):
            # Predictive target applies while current link has not yet collapsed
            if degraded_flags[t]:
                continue

            window = samples[t - WINDOW_SIZE + 1 : t + 1]
            feats = compute_feature_vector(window)

            horizon_slice = degraded_flags[t + HORIZON_START_S : t + HORIZON_END_S + 1]
            degrades_in_horizon = any(horizon_slice)

            # Determine exact lead time to first degradation second in horizon
            lead_time_s = -1
            if degrades_in_horizon:
                for offset, flag in enumerate(horizon_slice, start=HORIZON_START_S):
                    if flag:
                        lead_time_s = offset
                        break

            # Classify event_type cleanly
            horizon_range = range(t + HORIZON_START_S, t + HORIZON_END_S + 1)
            if degrades_in_horizon:
                is_abrupt = any(sec in sess.abrupt_blackout_seconds for sec in horizon_range)
                event_type = "abrupt_blackout" if is_abrupt else "gradual_fade"
            elif any(sec in sess.transient_blip_seconds for sec in range(t - 3, t + 1)):
                event_type = "transient_blip"
            else:
                event_type = "stable"

            # Physically unpredictable zero-warning abrupt drops should not be treated as
            # learnable positive patterns during training, while still tagged in test sets.
            y_label = 1 if (degrades_in_horizon and event_type == "gradual_fade") else 0

            row: dict[str, object] = {
                "session_id": sess.session_id,
                "source": sess.source,
                "profile": sess.profile,
                "t_sec": t,
                "event_type": event_type,
                "lead_time_s": lead_time_s,
                "label": y_label,
            }
            for name in FEATURE_NAMES:
                row[name] = round(feats[name], 6)
            rows.append(row)

    return rows


def split_sessions_strict(
    sessions: list[TraceSession],
    seed: int = 42,
) -> tuple[list[TraceSession], list[TraceSession], list[TraceSession]]:
    """Split strictly by whole trace session ID (70% train / 15% val / 15% test),
    stratified by source so both real Ghent 4G and stochastic traces appear in all splits
    with zero session leakage."""
    rng = np.random.default_rng(seed)
    by_source: dict[str, list[TraceSession]] = {}
    for s in sessions:
        by_source.setdefault(s.source, []).append(s)

    train: list[TraceSession] = []
    val: list[TraceSession] = []
    test: list[TraceSession] = []

    for source_sessions in by_source.values():
        ordered = sorted(source_sessions, key=lambda x: x.session_id)
        perm = rng.permutation(len(ordered))
        shuffled = [ordered[int(i)] for i in perm]
        n = len(shuffled)
        n_train = max(1, int(round(n * 0.70)))
        n_val = max(1, int(round(n * 0.15)))
        train.extend(shuffled[:n_train])
        val.extend(shuffled[n_train : n_train + n_val])
        test.extend(shuffled[n_train + n_val :])

    train_ids = {s.session_id for s in train}
    val_ids = {s.session_id for s in val}
    test_ids = {s.session_id for s in test}
    assert train_ids.isdisjoint(val_ids), "Session leakage between train and val!"
    assert train_ids.isdisjoint(test_ids), "Session leakage between train and test!"
    assert val_ids.isdisjoint(test_ids), "Session leakage between val and test!"

    return train, val, test
