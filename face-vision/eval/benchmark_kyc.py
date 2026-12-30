"""CLI de evaluación offline Fases 1 y 2 para verificación facial KYC con DeepFace (Kuota).

Modos de uso:
1) Perfil de runtime ONNX CPU + integridad SHA-256 (sin fotos reales):
   python face-vision/eval/benchmark_kyc.py --runtime-profile --output-json ... --output-md docs/EVALUACION_DEEPFACE_KYC_v1.md

2) Evaluación Fase 1 + Fase 2 sobre manifiesto externo consentido (FUERA DE GIT):
   python face-vision/eval/benchmark_kyc.py \
       --manifest C:/ruta/privada/pares_kyc_consentidos.csv \
       --models Facenet512 GhostFaceNet SFace \
       --detectors yunet mtcnn \
       --run-anti-spoof \
       --output-md docs/EVALUACION_DEEPFACE_KYC_v1.md

Formato esperado del manifiesto CSV/JSONL (cada fila = 1 par evaluado, cero PII en el informe):
  pair_id, subject_id_doc, subject_id_selfie, doc_image_path, selfie_image_path,
  is_same_person (1/0 o true/false), reference_type (DNI_CARD|RENIEC_PHOTO),
  [opcionales Fase 2 Didit] didit_face_match_score, didit_face_match_status,
  [opcionales estratificación] document_type, glasses, age_band, sex, skin_tone, quality_bucket
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import platform
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import psutil

# Permitir ejecutar directamente `python face-vision/eval/benchmark_kyc.py`.
ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

os.environ.setdefault("DEEPFACE_BACKEND_ENGINE", "onnx")

import deepface  # noqa: E402
from deepface.modules import modeling  # noqa: E402
import onnxruntime as ort  # noqa: E402

from eval.metrics import (  # noqa: E402
    DEEPFACE_DEFAULT_COSINE_THRESHOLDS,
    compare_against_didit,
    compute_economic_cost_table,
    compute_spoof_metrics,
    compute_stratified_metrics,
    select_three_band_thresholds_from_calibration,
    split_pairs_by_subject,
    subject_cluster_bootstrap_ci,
    sweep_thresholds,
)
from eval.runner import (  # noqa: E402
    EVAL_RUNNER_VERSION,
    assert_license_allowed,
    embed_aligned_face,
    evaluate_pair_bytes,
    evaluate_spoof_image_bytes,
    preload_models,
    verify_cached_weights_sha256,
)


def parse_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    s = str(val).strip().lower()
    if s in ("1", "true", "yes", "si", "sí", "genuine"):
        return True
    if s in ("0", "false", "no", "impostor"):
        return False
    raise ValueError(f"Valor booleano inválido: {val!r}")


def load_manifest(path: Path) -> list[dict[str, Any]]:
    """Carga manifiesto CSV o JSONL ubicado fuera del repositorio."""
    if not path.is_file():
        raise FileNotFoundError(f"Manifiesto no encontrado: {path}")
    rows: list[dict[str, Any]] = []
    if path.suffix.lower() == ".jsonl":
        with path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    rows.append(json.loads(line))
    else:
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                rows.append(dict(row))

    normalized: list[dict[str, Any]] = []
    for idx, r in enumerate(rows):
        score_raw = r.get("didit_face_match_score")
        didit_score = (
            float(score_raw)
            if score_raw is not None and str(score_raw).strip() != ""
            else None
        )
        normalized.append(
            {
                "pair_id": str(r.get("pair_id") or f"pair_{idx + 1}"),
                "subject_id_doc": str(r["subject_id_doc"]),
                "subject_id_selfie": str(r["subject_id_selfie"]),
                "doc_image_path": str(r["doc_image_path"]),
                "selfie_image_path": str(r["selfie_image_path"]),
                "is_same_person": parse_bool(r["is_same_person"]),
                "reference_type": str(r.get("reference_type") or "DNI_CARD").upper(),
                "didit_face_match_score": didit_score,
                "didit_face_match_status": r.get("didit_face_match_status") or None,
                "document_type": r.get("document_type") or None,
                "glasses": r.get("glasses") or None,
                "age_band": r.get("age_band") or None,
                "sex": r.get("sex") or None,
                "skin_tone": r.get("skin_tone") or None,
                "quality_bucket": r.get("quality_bucket") or None,
            }
        )
    return normalized


def load_spoof_manifest(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        raise FileNotFoundError(f"Manifiesto anti-spoofing no encontrado: {path}")
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        for idx, r in enumerate(csv.DictReader(f)):
            rows.append(
                {
                    "sample_id": str(r.get("sample_id") or f"spoof_{idx + 1}"),
                    "image_path": str(r["image_path"]),
                    "is_attack": parse_bool(r["is_attack"]),
                    "attack_type": str(r.get("attack_type") or ("BONAFIDE" if not parse_bool(r["is_attack"]) else "UNKNOWN")),
                }
            )
    return rows


def run_runtime_profile(
    models: list[str],
    detectors: list[str],
    *,
    iterations: int = 10,
    include_fasnet: bool = True,
    allow_non_commercial_reference: bool = False,
) -> dict[str, Any]:
    """Mide huella real de RAM, tiempos de precarga y latencia CPU por inferencia ONNX sin fotos reales."""
    for m in models:
        for d in detectors:
            assert_license_allowed(m, d, allow_non_commercial_reference=allow_non_commercial_reference)

    proc = psutil.Process(os.getpid())
    rss_start_mb = round(proc.memory_info().rss / (1024 * 1024), 1)
    preload_ms = preload_models(models, detectors, include_fasnet=include_fasnet)
    rss_after_load_mb = round(proc.memory_info().rss / (1024 * 1024), 1)

    # Imágenes sintéticas deterministas (640x480 para detector, 160x160 para embedding/FasNet):
    # miden exclusivamente cómputo ONNX CPU, JAMÁS precisión biométrica.
    rng = np.random.default_rng(2026)
    synth_frame_640 = rng.integers(30, 225, size=(480, 640, 3), dtype=np.uint8)
    synth_crop_160 = rng.integers(30, 225, size=(160, 160, 3), dtype=np.uint8)

    detector_latencies: dict[str, dict[str, float]] = {}
    for det in detectors:
        det_model = modeling.build_model(task="face_detector", model_name=det)
        # Warmup
        det_model.detect_faces(synth_frame_640)
        times: list[float] = []
        for _ in range(iterations):
            t0 = time.perf_counter()
            det_model.detect_faces(synth_frame_640)
            times.append((time.perf_counter() - t0) * 1000.0)
        detector_latencies[det] = {
            "p50_ms": round(float(np.percentile(times, 50)), 2),
            "p95_ms": round(float(np.percentile(times, 95)), 2),
            "mean_ms": round(float(np.mean(times)), 2),
        }

    model_latencies: dict[str, dict[str, float]] = {}
    for m in models:
        embed_aligned_face(synth_crop_160, model_name=m)
        times = []
        for _ in range(iterations):
            t0 = time.perf_counter()
            embed_aligned_face(synth_crop_160, model_name=m)
            times.append((time.perf_counter() - t0) * 1000.0)
        model_latencies[m] = {
            "p50_ms": round(float(np.percentile(times, 50)), 2),
            "p95_ms": round(float(np.percentile(times, 95)), 2),
            "mean_ms": round(float(np.mean(times)), 2),
        }

    fasnet_latency: dict[str, float] | None = None
    if include_fasnet:
        fasnet = modeling.build_model(task="spoofing", model_name="Fasnet")
        fasnet.analyze(img=synth_frame_640, facial_area=(160, 80, 240, 240))
        times = []
        for _ in range(iterations):
            t0 = time.perf_counter()
            fasnet.analyze(img=synth_frame_640, facial_area=(160, 80, 240, 240))
            times.append((time.perf_counter() - t0) * 1000.0)
        fasnet_latency = {
            "p50_ms": round(float(np.percentile(times, 50)), 2),
            "p95_ms": round(float(np.percentile(times, 95)), 2),
            "mean_ms": round(float(np.mean(times)), 2),
        }

    # Estimar latencia de un par completo (2 detecciones + 2 embeddings + 2 FasNet opcionales).
    pair_estimates: list[dict[str, Any]] = []
    for m in models:
        for d in detectors:
            est_p50 = 2.0 * detector_latencies[d]["p50_ms"] + 2.0 * model_latencies[m]["p50_ms"]
            est_p95 = 2.0 * detector_latencies[d]["p95_ms"] + 2.0 * model_latencies[m]["p95_ms"]
            if fasnet_latency:
                est_p50_spoof = est_p50 + 2.0 * fasnet_latency["p50_ms"]
                est_p95_spoof = est_p95 + 2.0 * fasnet_latency["p95_ms"]
            else:
                est_p50_spoof = est_p50
                est_p95_spoof = est_p95
            pair_estimates.append(
                {
                    "model": m,
                    "detector": d,
                    "est_pair_p50_ms": round(est_p50, 2),
                    "est_pair_p95_ms": round(est_p95, 2),
                    "est_pair_with_fasnet_p50_ms": round(est_p50_spoof, 2),
                    "est_pair_with_fasnet_p95_ms": round(est_p95_spoof, 2),
                }
            )

    rss_peak_mb = round(proc.memory_info().rss / (1024 * 1024), 1)
    weights_check = verify_cached_weights_sha256()

    return {
        "runner_version": EVAL_RUNNER_VERSION,
        "deepface_version": deepface.__version__,
        "onnxruntime_version": ort.__version__,
        "onnx_providers": ort.get_available_providers(),
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "iterations": iterations,
        "rss_start_mb": rss_start_mb,
        "rss_after_load_mb": rss_after_load_mb,
        "rss_peak_mb": rss_peak_mb,
        "preload_ms": preload_ms,
        "detector_latencies": detector_latencies,
        "model_latencies": model_latencies,
        "fasnet_latency": fasnet_latency,
        "estimated_pair_latencies": pair_estimates,
        "weights_integrity": weights_check,
    }


def evaluate_manifest(
    manifest_rows: list[dict[str, Any]],
    *,
    models: list[str],
    detectors: list[str],
    run_anti_spoof: bool = False,
    calibration_fraction: float = 0.5,
    target_far_auto: float = 0.01,
    target_frr_reject: float = 0.01,
    cost_fa_pen: float = 1400.0,
    cost_fr_pen: float = 35.0,
    cost_gray_pen: float = 8.0,
    impostor_prevalence: float = 0.02,
    seed: int = 42,
    allow_non_commercial_reference: bool = False,
) -> dict[str, Any]:
    """Ejecuta el banco completo Fase 1 + Fase 2 sobre pares consentidos externos."""
    license_warnings: list[str] = []
    for m in models:
        for d in detectors:
            license_warnings.extend(
                assert_license_allowed(m, d, allow_non_commercial_reference=allow_non_commercial_reference)
            )

    preload_models(models, detectors, include_fasnet=run_anti_spoof)
    split = split_pairs_by_subject(manifest_rows, calibration_fraction=calibration_fraction, seed=seed)

    combos: list[dict[str, Any]] = []
    for model_name in models:
        for detector_backend in detectors:
            default_auto = DEEPFACE_DEFAULT_COSINE_THRESHOLDS.get(model_name, 0.30)

            def score_subset(subset: list[dict[str, Any]]) -> list[dict[str, Any]]:
                scored: list[dict[str, Any]] = []
                for row in subset:
                    doc_bytes = Path(row["doc_image_path"]).read_bytes()
                    selfie_bytes = Path(row["selfie_image_path"]).read_bytes()
                    res = evaluate_pair_bytes(
                        doc_bytes,
                        selfie_bytes,
                        model_name=model_name,
                        detector_backend=detector_backend,
                        threshold_auto=default_auto,
                        threshold_reject=round(default_auto + 0.15, 4),
                        run_anti_spoof=run_anti_spoof,
                        allow_non_commercial_reference=allow_non_commercial_reference,
                    )
                    scored.append({**row, **res})
                return scored

            cal_scored = score_subset(split["calibration"])
            eval_scored = score_subset(split["evaluation"])

            cal_g = [float(x["distance"]) for x in cal_scored if x["face_status"] == "OK" and x["is_same_person"]]
            cal_imp = [float(x["distance"]) for x in cal_scored if x["face_status"] == "OK" and not x["is_same_person"]]
            calibrated = select_three_band_thresholds_from_calibration(
                cal_g,
                cal_imp,
                target_far_auto=target_far_auto,
                target_frr_reject=target_frr_reject,
                default_auto=default_auto,
            )
            th_auto = calibrated["threshold_auto"]
            th_reject = calibrated["threshold_reject"]

            eval_g = [float(x["distance"]) for x in eval_scored if x["face_status"] == "OK" and x["is_same_person"]]
            eval_imp = [float(x["distance"]) for x in eval_scored if x["face_status"] == "OK" and not x["is_same_person"]]
            sweep = sweep_thresholds(
                eval_g,
                eval_imp,
                gray_band_width=round(th_reject - th_auto, 4),
            )
            economics = compute_economic_cost_table(
                sweep["rows"],
                cost_false_accept_pen=cost_fa_pen,
                cost_false_reject_pen=cost_fr_pen,
                cost_gray_review_pen=cost_gray_pen,
                impostor_prevalence=impostor_prevalence,
            )
            eval_valid_g = [x for x in eval_scored if x["face_status"] == "OK" and x["is_same_person"]]
            eval_valid_imp = [x for x in eval_scored if x["face_status"] == "OK" and not x["is_same_person"]]
            cluster_frr = subject_cluster_bootstrap_ci(
                eval_valid_g,
                lambda recs: float(np.mean([float(r["distance"]) > th_auto for r in recs])) if recs else None,
                lambda r: str(r["subject_id_doc"]),
                n_boot=500,
                seed=seed,
            )
            cluster_far = subject_cluster_bootstrap_ci(
                eval_valid_imp,
                lambda recs: float(np.mean([float(r["distance"]) <= th_auto for r in recs])) if recs else None,
                lambda r: str(r["subject_id_doc"]),
                n_boot=500,
                seed=seed,
            )
            strata = compute_stratified_metrics(eval_scored, th_auto, th_reject)
            didit_cmp = compare_against_didit(eval_scored, th_auto, th_reject)
            latencies = [float(x["elapsed_ms"]) for x in eval_scored]
            face_errors = sum(1 for x in eval_scored if x["face_status"] != "OK")

            combos.append(
                {
                    "model": model_name,
                    "detector": detector_backend,
                    "calibrated_policy": calibrated,
                    "eval_summary": {
                        "total_eval_pairs": len(eval_scored),
                        "face_error_count": face_errors,
                        "roc_auc": sweep["roc_auc"],
                        "eer": sweep["eer"],
                        "eer_threshold": sweep["eer_threshold"],
                        "latency_p50_ms": round(float(np.percentile(latencies, 50)), 2) if latencies else None,
                        "latency_p95_ms": round(float(np.percentile(latencies, 95)), 2) if latencies else None,
                        "cluster_bootstrap_frr_at_auto": cluster_frr,
                        "cluster_bootstrap_far_at_auto": cluster_far,
                        "statistical_warnings": sweep["statistical_warnings"],
                    },
                    "sweep": sweep,
                    "economics_per_1000_kyc": economics,
                    "stratified": strata,
                    "didit_phase2_comparison": didit_cmp,
                }
            )

    return {
        "evaluated_at_utc": datetime.now(timezone.utc).isoformat(),
        "license_warnings": sorted(set(license_warnings)),
        "split_summary": {
            "total_input_pairs": len(manifest_rows),
            "calibration_pairs": len(split["calibration"]),
            "evaluation_pairs": len(split["evaluation"]),
            "excluded_cross_split_pairs": split["excluded_cross_split"],
            "calibration_unique_subjects": len(split["calibration_subjects"]),
            "evaluation_unique_subjects": len(split["evaluation_subjects"]),
        },
        "economic_assumptions": {
            "cost_false_accept_pen": cost_fa_pen,
            "cost_false_reject_pen": cost_fr_pen,
            "cost_gray_review_pen": cost_gray_pen,
            "impostor_prevalence": impostor_prevalence,
        },
        "combinations": combos,
    }


def render_markdown_report(
    runtime_profile: dict[str, Any] | None,
    manifest_eval: dict[str, Any] | None,
    spoof_eval: dict[str, Any] | None,
) -> str:
    """Genera informe versionado en español sin imágenes, rutas privadas ni PII."""
    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    lines: list[str] = [
        "# Informe de Evaluación Offline · DeepFace KYC (Fases 1 y 2)",
        "",
        f"> **Generado:** `{now_str}` · **Runner:** `{EVAL_RUNNER_VERSION}` · **Motor:** `ONNX Runtime CPU` (sin TensorFlow ni PyTorch)",
        "> **Privacidad:** Este informe contiene exclusivamente agregados técnicos y estadísticos. Cero imágenes, cero embeddings, cero PII.",
        "",
    ]

    if runtime_profile:
        lines.extend(
            [
                "## 1. Perfil de ejecución ONNX CPU (medido en entorno aislado)",
                "",
                f"- **DeepFace:** `{runtime_profile['deepface_version']}` · **ONNX Runtime:** `{runtime_profile['onnxruntime_version']}` · **Proveedores:** `{', '.join(runtime_profile['onnx_providers'])}`",
                f"- **CPU / SO:** `{runtime_profile['cpu_count']} hilos` · `{runtime_profile['platform']}`",
                f"- **Consumo de memoria RSS (todos los modelos comerciales cargados a la vez):** inicio `{runtime_profile['rss_start_mb']} MB` → tras precarga `{runtime_profile['rss_after_load_mb']} MB` → pico `{runtime_profile['rss_peak_mb']} MB`",
                f"- **Integridad SHA-256 de pesos ONNX:** `{'OK' if runtime_profile['weights_integrity']['ok'] else 'ERROR'}` ({len(runtime_profile['weights_integrity']['verified'])} verificados, {len(runtime_profile['weights_integrity']['mismatched'])} alterados)",
                "",
                "### Latencia estimada por par completo (2 detecciones + 2 embeddings en CPU)",
                "",
                "| Modelo | Detector | Par sin FasNet p50 (ms) | Par sin FasNet p95 (ms) | Par con FasNet p50 (ms) | Par con FasNet p95 (ms) |",
                "|---|---|---:|---:|---:|---:|",
            ]
        )
        for row in runtime_profile["estimated_pair_latencies"]:
            lines.append(
                f"| `{row['model']}` | `{row['detector']}` | {row['est_pair_p50_ms']} | {row['est_pair_p95_ms']} | {row['est_pair_with_fasnet_p50_ms']} | {row['est_pair_with_fasnet_p95_ms']} |"
            )
        lines.append("")

    if manifest_eval:
        sp = manifest_eval["split_summary"]
        lines.extend(
            [
                "## 2. Evaluación biométrica Fase 1 (calibración y evaluación separadas por sujeto)",
                "",
                f"- **Pares de entrada:** `{sp['total_input_pairs']}` · **Calibración:** `{sp['calibration_pairs']}` pares (`{sp['calibration_unique_subjects']}` sujetos) · **Evaluación ciega:** `{sp['evaluation_pairs']}` pares (`{sp['evaluation_unique_subjects']}` sujetos) · **Excluidos cruzados:** `{sp['excluded_cross_split_pairs']}`",
                "",
            ]
        )
        if manifest_eval["license_warnings"]:
            lines.append("> [!WARNING]")
            for w in manifest_eval["license_warnings"]:
                lines.append(f"> {w}")
            lines.append("")

        lines.extend(
            [
                "| Modelo | Detector | Umbral auto (cal.) | Umbral rechazo (cal.) | ROC-AUC (eval.) | EER | Latencia p50 / p95 (ms) | Puerta Fase 2 vs Didit |",
                "|---|---|---:|---:|---:|---:|---:|---|",
            ]
        )
        for c in manifest_eval["combinations"]:
            cal = c["calibrated_policy"]
            ev = c["eval_summary"]
            d2 = c["didit_phase2_comparison"]
            lines.append(
                f"| `{c['model']}` | `{c['detector']}` | `{cal['threshold_auto']}` | `{cal['threshold_reject']}` | `{ev['roc_auc']}` | `{ev['eer']}` | `{ev['latency_p50_ms']}` / `{ev['latency_p95_ms']}` | `{d2['gate_verdict']}` |"
            )
        lines.append("")

        for c in manifest_eval["combinations"]:
            lines.append(f"### Detalle `{c['model']}` + `{c['detector']}`")
            if c["eval_summary"]["statistical_warnings"]:
                for w in c["eval_summary"]["statistical_warnings"]:
                    lines.append(f"- **Aviso estadístico:** {w}")
            d2 = c["didit_phase2_comparison"]
            lines.append(f"- **Comparación Didit (Fase 2):** `{d2['gate_verdict']}` — {d2['gate_reason']}")
            lines.append("")
    else:
        lines.extend(
            [
                "## 2. Estado de las Puertas de Fase 1 (FAR/FRR) y Fase 2 (Comparación Didit)",
                "",
                "- **Estado actual:** `PENDIENTE_MUESTRA_PERUANA_CONSENTIDA` (puerta Go/No-Go **NO aprobada** para pasar a Fase 3).",
                "- **Motivo:** No existe en el repositorio ningún conjunto etiquetado de pares reales de DNI peruano + selfie (y por política de seguridad/Ley 29733 nunca se almacenan fotos reales en git ni CI).",
                "- **Muestra mínima requerida fuera de git:** ≥ 300 pares genuinos y ≥ 1,000 pares impostores (estratificados por edad, sexo, lentes, tono de piel, DNI azul vs. DNIe y calidad). Con 1,000 impostores y 0 errores, la cota superior 95 % es ≈ `0.30 %` unilateral (`0.37 %` bilateral Clopper-Pearson); certificar `FAR ≤ 0.1 %` al 95 % requiere ≥ `2,996` impostores independientes (unilateral) o ≥ `3,689` (bilateral).",
                "",
            ]
        )

    if spoof_eval:
        lines.extend(
            [
                "## 3. Evaluación anti-spoofing FasNet (APCER / BPCER indicativos)",
                "",
                f"> **Estado de certificación:** `{spoof_eval['certification_status']}` — {spoof_eval['disclaimer']}",
                "",
                f"- **APCER:** `{spoof_eval['apcer']}`",
                f"- **BPCER:** `{spoof_eval['bpcer']}`",
                "",
            ]
        )

    return "\n".join(lines).rstrip() + "\n"


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Banco de pruebas offline Fases 1 y 2 para DeepFace KYC (Kuota).")
    p.add_argument("--manifest", type=Path, default=None, help="Ruta externa (fuera de git) al CSV/JSONL de pares.")
    p.add_argument("--spoof-manifest", type=Path, default=None, help="Ruta externa al CSV de ataques/bona fide para FasNet.")
    p.add_argument("--models", nargs="+", default=["Facenet512", "GhostFaceNet", "SFace"])
    p.add_argument("--detectors", nargs="+", default=["yunet", "mtcnn"])
    p.add_argument("--runtime-profile", action="store_true", help="Mide RAM, precarga y latencia ONNX CPU.")
    p.add_argument("--profile-iterations", type=int, default=10)
    p.add_argument("--run-anti-spoof", action="store_true", help="Incluye señal FasNet en cada par.")
    p.add_argument("--allow-non-commercial-reference", action="store_true", help="Permite modelos/detectores de referencia no comercial solo offline.")
    p.add_argument("--calibration-fraction", type=float, default=0.5)
    p.add_argument("--target-far", type=float, default=0.01)
    p.add_argument("--target-frr-reject", type=float, default=0.01)
    p.add_argument("--cost-fa-pen", type=float, default=1400.0)
    p.add_argument("--cost-fr-pen", type=float, default=35.0)
    p.add_argument("--cost-gray-pen", type=float, default=8.0)
    p.add_argument("--impostor-prevalence", type=float, default=0.02)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--output-json", type=Path, default=None)
    p.add_argument("--output-md", type=Path, default=None)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    if not args.runtime_profile and args.manifest is None and args.spoof_manifest is None:
        print("Especifica --runtime-profile, --manifest o --spoof-manifest.", file=sys.stderr)
        return 2

    runtime_res = (
        run_runtime_profile(
            args.models,
            args.detectors,
            iterations=args.profile_iterations,
            include_fasnet=True,
            allow_non_commercial_reference=args.allow_non_commercial_reference,
        )
        if args.runtime_profile
        else None
    )

    manifest_res = None
    if args.manifest is not None:
        rows = load_manifest(args.manifest)
        manifest_res = evaluate_manifest(
            rows,
            models=args.models,
            detectors=args.detectors,
            run_anti_spoof=args.run_anti_spoof,
            calibration_fraction=args.calibration_fraction,
            target_far_auto=args.target_far,
            target_frr_reject=args.target_frr_reject,
            cost_fa_pen=args.cost_fa_pen,
            cost_fr_pen=args.cost_fr_pen,
            cost_gray_pen=args.cost_gray_pen,
            impostor_prevalence=args.impostor_prevalence,
            seed=args.seed,
            allow_non_commercial_reference=args.allow_non_commercial_reference,
        )

    spoof_res = None
    if args.spoof_manifest is not None:
        srows = load_spoof_manifest(args.spoof_manifest)
        det = args.detectors[0]
        evaluated_spoof = []
        for sr in srows:
            raw = Path(sr["image_path"]).read_bytes()
            ev = evaluate_spoof_image_bytes(raw, detector_backend=det)
            evaluated_spoof.append({**sr, **ev})
        spoof_res = compute_spoof_metrics(evaluated_spoof)

    payload = {
        "runtime_profile": runtime_res,
        "manifest_evaluation": manifest_res,
        "spoof_evaluation": spoof_res,
    }

    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    md = render_markdown_report(runtime_res, manifest_res, spoof_res)
    if args.output_md:
        args.output_md.parent.mkdir(parents=True, exist_ok=True)
        args.output_md.write_text(md, encoding="utf-8")
    else:
        print(md)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
