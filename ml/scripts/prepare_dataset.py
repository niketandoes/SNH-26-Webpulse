"""WP 2A: Prepare non-circular real (Ghent 4G/LTE) + stochastic wireless dataset splits.

Outputs:
  - ml/data/processed/{train,val,test}.csv
  - ml/data/processed/dataset_summary.json
  - ml/artifacts/feature_parity_vectors.json (consumed by Vitest for Python-TS parity < 1e-5)
"""

from __future__ import annotations

import csv
import json
import sys
from collections import Counter
from pathlib import Path

ML_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ML_ROOT))

from src.features import FEATURE_NAMES, TelemetrySample, WINDOW_SIZE, compute_feature_vector  # noqa: E402
from src.traces import (  # noqa: E402
    TraceSession,
    build_labeled_rows,
    download_ghent_4g_traces,
    generate_stochastic_sessions,
    parse_ghent_4g_file,
    split_sessions_strict,
)

CSV_COLUMNS = [
    "session_id",
    "source",
    "profile",
    "t_sec",
    "event_type",
    "lead_time_s",
    "label",
    *FEATURE_NAMES,
]


def write_csv(path: Path, rows: list[dict[str, object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        writer.writerows(rows)


def export_feature_parity_vectors(sessions: list[TraceSession], out_path: Path, count: int = 100) -> None:
    """Export 100 real rolling windows + exact Python 11-feature outputs for Vitest parity check."""
    vectors: list[dict[str, object]] = []
    per_session = max(1, (count // max(1, len(sessions))) + 2)
    for sess in sessions:
        if len(sess.samples) < WINDOW_SIZE + 5:
            continue
        step = max(1, (len(sess.samples) - WINDOW_SIZE) // per_session)
        for start in range(0, len(sess.samples) - WINDOW_SIZE, step):
            win: list[TelemetrySample] = sess.samples[start : start + WINDOW_SIZE]
            feats = compute_feature_vector(win)
            vectors.append(
                {
                    "sessionId": sess.session_id,
                    "window": [
                        {
                            "rttMs": s.rtt_ms,
                            "throughputKbps": s.throughput_kbps,
                            "inflightMaxAgeMs": s.inflight_max_age_ms,
                            "stallRatio": s.stall_ratio,
                            "wsHeartbeatSkewMs": s.ws_heartbeat_skew_ms,
                            "errorRate": s.error_rate,
                        }
                        for s in win
                    ],
                    "expectedFeatures": feats,
                }
            )
            if len(vectors) >= count:
                break
        if len(vectors) >= count:
            break

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"count": len(vectors), "vectors": vectors}, indent=2), encoding="utf-8")


def main() -> None:
    raw_dir = ML_ROOT / "data" / "raw"
    processed_dir = ML_ROOT / "data" / "processed"
    artifacts_dir = ML_ROOT / "artifacts"

    print("[prepare_dataset] Fetching/loading Ghent 4G/LTE real mobility logs...")
    ghent_files = download_ghent_4g_traces(raw_dir)
    ghent_sessions: list[TraceSession] = []
    for i, fp in enumerate(ghent_files):
        sess = parse_ghent_4g_file(fp, seed=1000 + i)
        if sess is not None:
            ghent_sessions.append(sess)
    print(f"[prepare_dataset] Parsed {len(ghent_sessions)} real Ghent 4G sessions from {len(ghent_files)} log files.")

    stoch_sessions = generate_stochastic_sessions(count=36, base_seed=2026)
    print(f"[prepare_dataset] Generated {len(stoch_sessions)} stochastic Rayleigh/Markov sessions.")

    all_sessions = ghent_sessions + stoch_sessions
    train_sess, val_sess, test_sess = split_sessions_strict(all_sessions, seed=42)

    train_rows = build_labeled_rows(train_sess)
    val_rows = build_labeled_rows(val_sess)
    test_rows = build_labeled_rows(test_sess)

    # Assert zero session leakage across materialized rows
    train_sids = {r["session_id"] for r in train_rows}
    val_sids = {r["session_id"] for r in val_rows}
    test_sids = {r["session_id"] for r in test_rows}
    assert train_sids.isdisjoint(val_sids)
    assert train_sids.isdisjoint(test_sids)
    assert val_sids.isdisjoint(test_sids)

    write_csv(processed_dir / "train.csv", train_rows)
    write_csv(processed_dir / "val.csv", val_rows)
    write_csv(processed_dir / "test.csv", test_rows)

    def summarize(name: str, rows: list[dict[str, object]], sess_list: list[TraceSession]) -> dict[str, object]:
        labels = Counter(int(r["label"]) for r in rows)
        events = Counter(str(r["event_type"]) for r in rows)
        sources = Counter(str(r["source"]) for r in rows)
        pos_rate = (labels[1] / len(rows)) if rows else 0.0
        return {
            "split": name,
            "sessions": len(sess_list),
            "rows": len(rows),
            "positive_count": labels[1],
            "negative_count": labels[0],
            "positive_rate": round(pos_rate, 4),
            "event_types": dict(events),
            "sources": dict(sources),
        }

    summary = {
        "feature_names": list(FEATURE_NAMES),
        "window_size_s": WINDOW_SIZE,
        "horizon_s": [5, 15],
        "zero_session_leakage_verified": True,
        "splits": {
            "train": summarize("train", train_rows, train_sess),
            "val": summarize("val", val_rows, val_sess),
            "test": summarize("test", test_rows, test_sess),
        },
    }
    (processed_dir / "dataset_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")

    export_feature_parity_vectors(test_sess, artifacts_dir / "feature_parity_vectors.json", count=100)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
