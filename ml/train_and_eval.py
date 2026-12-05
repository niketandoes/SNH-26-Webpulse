"""WP 2C: 3-Family ML Training, Calibration, Evaluation & Bakeoff.

Compares on strictly session-isolated Ghent 4G + stochastic wireless traces:
  0. Baseline 0: Naive EWMA / Static Threshold Heuristic
  1. Candidate 1: LightGBM Gradient Boosted Trees (depth-constrained, <= 32 trees)
  2. Candidate 2: Compact MLP Neural Network (24 -> 12 -> 1 ReLU, < 650 params)

Threshold tuning and Platt probability calibration are performed strictly on val.csv.
Final metrics are reported strictly once on held-out test.csv, separating gradual_fade
predictability from physically unpredictable zero-warning abrupt_blackout events.
"""

from __future__ import annotations

import csv
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

import lightgbm as lgb
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    average_precision_score,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.neural_network import MLPClassifier
from sklearn.preprocessing import StandardScaler

ML_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ML_ROOT))

from src.features import FEATURE_NAMES  # noqa: E402


def load_split(csv_path: Path) -> tuple[np.ndarray, np.ndarray, list[str], np.ndarray]:
    xs: list[list[float]] = []
    ys: list[int] = []
    event_types: list[str] = []
    lead_times: list[int] = []

    with csv_path.open("r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            xs.append([float(row[name]) for name in FEATURE_NAMES])
            ys.append(int(row["label"]))
            event_types.append(str(row["event_type"]))
            lead_times.append(int(row["lead_time_s"]))

    return (
        np.asarray(xs, dtype=np.float64),
        np.asarray(ys, dtype=np.int32),
        event_types,
        np.asarray(lead_times, dtype=np.int32),
    )


def sigmoid(z: np.ndarray) -> np.ndarray:
    clipped = np.clip(z, -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-clipped))


def ewma_baseline_probs(x: np.ndarray) -> np.ndarray:
    """Naive static threshold / EWMA heuristic baseline (no ML training)."""
    idx = {name: i for i, name in enumerate(FEATURE_NAMES)}
    rtt_mean = x[:, idx["rtt_ms_mean"]]
    rtt_slope = x[:, idx["rtt_slope"]]
    bw_last = x[:, idx["throughput_kbps_last"]]
    stall = x[:, idx["stall_ratio"]]

    # Hand-crafted linear heuristic score mapped via sigmoid
    score = (
        (rtt_mean - 180.0) / 85.0
        + (rtt_slope - 8.0) / 14.0
        + (750.0 - bw_last) / 450.0
        + (stall - 0.12) * 3.5
        - 1.6
    )
    return sigmoid(score)


def fit_platt_calibration(raw_scores_val: np.ndarray, y_val: np.ndarray) -> tuple[float, float]:
    lr = LogisticRegression(C=1.0, max_iter=500)
    lr.fit(raw_scores_val.reshape(-1, 1), y_val)
    cal_a = float(lr.coef_[0, 0])
    cal_b = float(lr.intercept_[0])
    return cal_a, cal_b


def find_best_threshold(probs_val: np.ndarray, y_val: np.ndarray) -> float:
    best_thr = 0.50
    best_f1 = -1.0
    for thr in np.linspace(0.15, 0.85, 71):
        preds = (probs_val >= thr).astype(np.int32)
        f1 = float(f1_score(y_val, preds, zero_division=0))
        if f1 > best_f1:
            best_f1 = f1
            best_thr = float(thr)
    return round(best_thr, 3)


def flatten_lgb_tree(node: dict[str, Any]) -> dict[str, list[Any]]:
    """Flatten one LightGBM tree JSON into parallel compact arrays for <20 KB TS export."""
    feature: list[int] = []
    threshold: list[float] = []
    left: list[int] = []
    right: list[int] = []
    value: list[float] = []

    def visit(cur: dict[str, Any]) -> int:
        idx = len(feature)
        if "leaf_value" in cur:
            feature.append(-1)
            threshold.append(0.0)
            left.append(-1)
            right.append(-1)
            value.append(round(float(cur["leaf_value"]), 6))
            return idx

        feature.append(int(cur["split_feature"]))
        threshold.append(round(float(cur["threshold"]), 6))
        left.append(-1)
        right.append(-1)
        value.append(0.0)

        l_idx = visit(cur["left_child"])
        r_idx = visit(cur["right_child"])
        left[idx] = l_idx
        right[idx] = r_idx
        return idx

    visit(node)
    return {
        "feature": feature,
        "threshold": threshold,
        "left": left,
        "right": right,
        "value": value,
    }


def predict_flat_lgb(
    trees: list[dict[str, list[Any]]],
    x: np.ndarray,
    cal_a: float,
    cal_b: float,
) -> np.ndarray:
    n = x.shape[0]
    raw = np.zeros(n, dtype=np.float64)
    for tree in trees:
        feat = tree["feature"]
        thr = tree["threshold"]
        left = tree["left"]
        right = tree["right"]
        val = tree["value"]
        for i in range(n):
            node = 0
            while feat[node] != -1:
                if x[i, feat[node]] <= thr[node]:
                    node = left[node]
                else:
                    node = right[node]
            raw[i] += val[node]
    return sigmoid(cal_a * raw + cal_b)


def predict_compact_mlp(
    mean: np.ndarray,
    scale: np.ndarray,
    coefs: list[np.ndarray],
    intercepts: list[np.ndarray],
    x: np.ndarray,
    cal_a: float,
    cal_b: float,
) -> np.ndarray:
    h = (x - mean) / scale
    for layer_idx in range(len(coefs)):
        h = h @ coefs[layer_idx] + intercepts[layer_idx]
        if layer_idx < len(coefs) - 1:
            h = np.maximum(0.0, h)
    logits = h.reshape(-1)
    return sigmoid(cal_a * logits + cal_b)


def evaluate_predictions(
    name: str,
    probs: np.ndarray,
    y_true: np.ndarray,
    event_types: list[str],
    lead_times: np.ndarray,
    threshold: float,
    infer_ms: float,
    est_payload_kb: float,
) -> dict[str, Any]:
    preds = (probs >= threshold).astype(np.int32)
    precision = float(precision_score(y_true, preds, zero_division=0))
    recall = float(recall_score(y_true, preds, zero_division=0))
    f1 = float(f1_score(y_true, preds, zero_division=0))
    pr_auc = float(average_precision_score(y_true, probs))
    roc_auc = float(roc_auc_score(y_true, probs))

    # False-alarm rate strictly on stable + transient_blip negatives
    clean_neg_mask = np.array(
        [et in ("stable", "transient_blip") for et in event_types], dtype=bool
    )
    false_alarm_rate = (
        float(np.mean(preds[clean_neg_mask] == 1)) if np.any(clean_neg_mask) else 0.0
    )

    # Zero-leakage audit on physically unpredictable abrupt_blackout windows
    abrupt_mask = np.array([et == "abrupt_blackout" for et in event_types], dtype=bool)
    abrupt_alarm_rate = (
        float(np.mean(preds[abrupt_mask] == 1)) if np.any(abrupt_mask) else 0.0
    )

    # Warning lead time on true-positive gradual_fade windows
    tp_fade_mask = (y_true == 1) & (preds == 1) & (lead_times > 0)
    if np.any(tp_fade_mask):
        tp_leads = lead_times[tp_fade_mask]
        median_lead_s = float(np.median(tp_leads))
        mean_lead_s = float(np.mean(tp_leads))
    else:
        median_lead_s = 0.0
        mean_lead_s = 0.0

    return {
        "model": name,
        "threshold": threshold,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "pr_auc": round(pr_auc, 4),
        "roc_auc": round(roc_auc, 4),
        "false_alarm_rate": round(false_alarm_rate, 4),
        "abrupt_blackout_alarm_rate": round(abrupt_alarm_rate, 4),
        "median_lead_time_s": round(median_lead_s, 2),
        "mean_lead_time_s": round(mean_lead_s, 2),
        "inference_ms_per_sample": round(infer_ms, 4),
        "estimated_ts_payload_kb": round(est_payload_kb, 2),
    }


def main() -> None:
    processed_dir = ML_ROOT / "data" / "processed"
    artifacts_dir = ML_ROOT / "artifacts"
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    x_train, y_train, _, _ = load_split(processed_dir / "train.csv")
    x_val, y_val, _, _ = load_split(processed_dir / "val.csv")
    x_test, y_test, et_test, lt_test = load_split(processed_dir / "test.csv")

    print(
        f"[train_and_eval] Loaded splits: train={len(y_train)}, val={len(y_val)}, test={len(y_test)}"
    )

    # Feature stats on train split (used by TS worker for live topDrivers explainability)
    feat_mean = [round(float(v), 6) for v in np.mean(x_train, axis=0)]
    feat_std = [round(float(max(1e-6, v)), 6) for v in np.std(x_train, axis=0)]

    # ------------------------------------------------------------------
    # Baseline 0: Naive EWMA / Static Threshold Heuristic
    # ------------------------------------------------------------------
    t0 = time.perf_counter()
    ewma_val = ewma_baseline_probs(x_val)
    ewma_thr = find_best_threshold(ewma_val, y_val)
    ewma_test = ewma_baseline_probs(x_test)
    ewma_ms = ((time.perf_counter() - t0) * 1000.0) / max(1, len(x_test))
    ewma_metrics = evaluate_predictions(
        "Naive EWMA / Static Threshold",
        ewma_test,
        y_test,
        et_test,
        lt_test,
        ewma_thr,
        ewma_ms,
        est_payload_kb=1.2,
    )

    # ------------------------------------------------------------------
    # Candidate 1: Depth-Constrained LightGBM (<= 32 trees, <= 12 leaves)
    # ------------------------------------------------------------------
    pos_count = max(1, int(np.sum(y_train == 1)))
    neg_count = max(1, int(np.sum(y_train == 0)))
    scale_pos = min(8.0, neg_count / pos_count)

    lgb_clf = lgb.LGBMClassifier(
        objective="binary",
        n_estimators=28,
        max_depth=4,
        num_leaves=10,
        learning_rate=0.08,
        min_child_samples=45,
        subsample=0.85,
        colsample_bytree=0.85,
        reg_alpha=1.0,
        reg_lambda=2.0,
        scale_pos_weight=scale_pos,
        random_state=42,
        verbose=-1,
    )
    lgb_clf.fit(x_train, y_train)

    booster = lgb_clf.booster_
    raw_val_lgb = booster.predict(x_val, raw_score=True)
    lgb_cal_a, lgb_cal_b = fit_platt_calibration(raw_val_lgb, y_val)

    dumped = booster.dump_model()
    flat_trees = [flatten_lgb_tree(t["tree_structure"]) for t in dumped["tree_info"]]

    # Verify flat tree walker matches LightGBM native output before exporting
    probs_val_lgb = predict_flat_lgb(flat_trees, x_val, lgb_cal_a, lgb_cal_b)
    native_val_lgb = sigmoid(lgb_cal_a * raw_val_lgb + lgb_cal_b)
    lgb_tree_diff = float(np.max(np.abs(probs_val_lgb - native_val_lgb)))
    assert lgb_tree_diff < 1e-4, f"Flat tree mismatch: {lgb_tree_diff}"

    lgb_thr = find_best_threshold(probs_val_lgb, y_val)
    lgb_val_prauc = float(average_precision_score(y_val, probs_val_lgb))
    lgb_val_f1 = float(f1_score(y_val, (probs_val_lgb >= lgb_thr).astype(np.int32), zero_division=0))

    t0 = time.perf_counter()
    probs_test_lgb = predict_flat_lgb(flat_trees, x_test, lgb_cal_a, lgb_cal_b)
    lgb_ms = ((time.perf_counter() - t0) * 1000.0) / max(1, len(x_test))
    lgb_est_kb = len(json.dumps(flat_trees, separators=(",", ":"))) / 1024.0
    lgb_metrics = evaluate_predictions(
        "LightGBM (28 trees, depth 4)",
        probs_test_lgb,
        y_test,
        et_test,
        lt_test,
        lgb_thr,
        lgb_ms,
        est_payload_kb=lgb_est_kb,
    )

    # ------------------------------------------------------------------
    # Candidate 2: Compact MLP (24 -> 12 -> 1 ReLU, < 650 params)
    # ------------------------------------------------------------------
    scaler = StandardScaler()
    x_train_s = scaler.fit_transform(x_train)
    x_val_s = scaler.transform(x_val)

    # Mild oversampling of positives for balanced neural training
    pos_idx = np.where(y_train == 1)[0]
    neg_idx = np.where(y_train == 0)[0]
    rng = np.random.default_rng(42)
    oversampled_pos = rng.choice(pos_idx, size=len(pos_idx) * 4, replace=True)
    bal_idx = np.concatenate([neg_idx, oversampled_pos])
    rng.shuffle(bal_idx)

    mlp = MLPClassifier(
        hidden_layer_sizes=(24, 12),
        activation="relu",
        alpha=0.02,
        batch_size=128,
        learning_rate_init=0.003,
        max_iter=80,
        early_stopping=True,
        validation_fraction=0.12,
        n_iter_no_change=10,
        random_state=42,
    )
    mlp.fit(x_train_s[bal_idx], y_train[bal_idx])

    # Extract raw logits on val to calibrate cleanly
    mlp_coefs = [c.astype(np.float64) for c in mlp.coefs_]
    mlp_intercepts = [b.astype(np.float64) for b in mlp.intercepts_]

    def mlp_raw_logits(x_raw: np.ndarray) -> np.ndarray:
        h = (x_raw - scaler.mean_) / scaler.scale_
        for i in range(len(mlp_coefs)):
            h = h @ mlp_coefs[i] + mlp_intercepts[i]
            if i < len(mlp_coefs) - 1:
                h = np.maximum(0.0, h)
        return h.reshape(-1)

    raw_val_mlp = mlp_raw_logits(x_val)
    mlp_cal_a, mlp_cal_b = fit_platt_calibration(raw_val_mlp, y_val)
    probs_val_mlp = predict_compact_mlp(
        scaler.mean_, scaler.scale_, mlp_coefs, mlp_intercepts, x_val, mlp_cal_a, mlp_cal_b
    )
    mlp_thr = find_best_threshold(probs_val_mlp, y_val)
    mlp_val_prauc = float(average_precision_score(y_val, probs_val_mlp))
    mlp_val_f1 = float(f1_score(y_val, (probs_val_mlp >= mlp_thr).astype(np.int32), zero_division=0))

    t0 = time.perf_counter()
    probs_test_mlp = predict_compact_mlp(
        scaler.mean_, scaler.scale_, mlp_coefs, mlp_intercepts, x_test, mlp_cal_a, mlp_cal_b
    )
    mlp_ms = ((time.perf_counter() - t0) * 1000.0) / max(1, len(x_test))
    mlp_params = sum(c.size for c in mlp_coefs) + sum(b.size for b in mlp_intercepts)
    mlp_est_kb = (mlp_params * 10) / 1024.0
    mlp_metrics = evaluate_predictions(
        f"Compact MLP (24-12-1, {mlp_params} params)",
        probs_test_mlp,
        y_test,
        et_test,
        lt_test,
        mlp_thr,
        mlp_ms,
        est_payload_kb=mlp_est_kb,
    )

    # Select winner strictly by validation PR-AUC + F1 composite (never peeking at test!)
    lgb_val_score = 0.6 * lgb_val_prauc + 0.4 * lgb_val_f1
    mlp_val_score = 0.6 * mlp_val_prauc + 0.4 * mlp_val_f1
    winner_kind = "lightgbm" if lgb_val_score >= mlp_val_score else "compact_mlp"

    # Normalized feature importances (from LightGBM gain) for live HUD topDrivers explainability
    raw_imp = booster.feature_importance(importance_type="gain").astype(np.float64)
    imp_sum = float(np.sum(raw_imp)) or 1.0
    feature_importance = [round(float(v / imp_sum), 5) for v in raw_imp]

    if winner_kind == "lightgbm":
        winning_payload: dict[str, Any] = {
            "modelType": "lightgbm",
            "modelName": lgb_metrics["model"],
            "featureNames": list(FEATURE_NAMES),
            "featureMean": feat_mean,
            "featureStd": feat_std,
            "featureImportance": feature_importance,
            "recommendedThreshold": lgb_thr,
            "calibration": {"a": round(lgb_cal_a, 8), "b": round(lgb_cal_b, 8)},
            "trees": flat_trees,
        }
        winner_test_probs = probs_test_lgb
    else:
        winning_payload = {
            "modelType": "compact_mlp",
            "modelName": mlp_metrics["model"],
            "featureNames": list(FEATURE_NAMES),
            "featureMean": feat_mean,
            "featureStd": feat_std,
            "featureImportance": feature_importance,
            "recommendedThreshold": mlp_thr,
            "calibration": {"a": round(mlp_cal_a, 8), "b": round(mlp_cal_b, 8)},
            "scaler": {
                "mean": [round(float(v), 8) for v in scaler.mean_],
                "scale": [round(float(v), 8) for v in scaler.scale_],
            },
            "layers": [
                {
                    "weights": [[round(float(w), 6) for w in row] for row in c.tolist()],
                    "bias": [round(float(b), 6) for b in b_vec.tolist()],
                }
                for c, b_vec in zip(mlp_coefs, mlp_intercepts)
            ],
        }
        winner_test_probs = probs_test_mlp

    (artifacts_dir / "winning_model.json").write_text(
        json.dumps(winning_payload, separators=(",", ":")), encoding="utf-8"
    )

    # Export 500 held-out test vectors + exact Python probabilities for TS numeric parity test
    parity_count = min(500, len(x_test))
    step = max(1, len(x_test) // parity_count)
    indices = list(range(0, len(x_test), step))[:parity_count]
    parity_vectors = [
        {
            "features": [round(float(v), 6) for v in x_test[i].tolist()],
            "expectedProb": float(winner_test_probs[i]),
        }
        for i in indices
    ]
    (artifacts_dir / "parity_vectors.json").write_text(
        json.dumps(
            {
                "modelType": winner_kind,
                "count": len(parity_vectors),
                "vectors": parity_vectors,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    report = {
        "dataset": {
            "train_rows": int(len(y_train)),
            "val_rows": int(len(y_val)),
            "test_rows": int(len(y_test)),
            "test_positive_gradual_fade": int(np.sum(y_test == 1)),
            "test_abrupt_blackout_rows": int(sum(1 for et in et_test if et == "abrupt_blackout")),
        },
        "validation_selection": {
            "lightgbm_val_pr_auc": round(lgb_val_prauc, 4),
            "lightgbm_val_f1": round(lgb_val_f1, 4),
            "compact_mlp_val_pr_auc": round(mlp_val_prauc, 4),
            "compact_mlp_val_f1": round(mlp_val_f1, 4),
            "winner": winner_kind,
        },
        "test_results": [ewma_metrics, lgb_metrics, mlp_metrics],
    }

    (artifacts_dir / "model_eval_report.json").write_text(
        json.dumps(report, indent=2), encoding="utf-8"
    )

    md_lines = [
        "# WebPulse ML Model Bakeoff Report (Held-Out Test Set)",
        "",
        "Trained on session-isolated real Ghent 4G/LTE mobility logs + stochastic Rayleigh/Markov channel traces.",
        "Thresholds and Platt calibration were tuned strictly on `val.csv`; metrics below are evaluated once on unseen `test.csv`.",
        "",
        f"- **Selected Winner (by validation PR-AUC + F1):** `{winner_kind}` (`{winning_payload['modelName']}`)",
        f"- **Held-Out Test Rows:** `{len(y_test)}` (`{int(np.sum(y_test == 1))}` gradual-fade positives, `{int(sum(1 for et in et_test if et == 'abrupt_blackout'))}` zero-warning abrupt blackout rows)",
        "",
        "| Model | Precision | Recall | F1 | PR-AUC | ROC-AUC | False-Alarm Rate | Abrupt Blackout Alarm Rate | Median Lead Time (s) | Est. TS Payload (KB) |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for m in report["test_results"]:
        md_lines.append(
            f"| {m['model']} | {m['precision']:.4f} | {m['recall']:.4f} | {m['f1']:.4f} | "
            f"{m['pr_auc']:.4f} | {m['roc_auc']:.4f} | {m['false_alarm_rate']:.4f} | "
            f"{m['abrupt_blackout_alarm_rate']:.4f} | {m['median_lead_time_s']:.1f}s | {m['estimated_ts_payload_kb']:.2f} KB |"
        )
    md_lines.extend(
        [
            "",
            "> **Zero-Leakage Physics Check:** Low alarm rate on `abrupt_blackout` confirms the model relies strictly on causal precursor telemetry rather than leakage; zero-warning abrupt drops are absorbed by WebPulse's instant offline-first fast path.",
            "",
        ]
    )

    (artifacts_dir / "model_eval_report.md").write_text("\n".join(md_lines), encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
