"""Métricas estadísticas, política de tres bandas y comparador Fase 2 contra Didit.

Principios obligatorios:
- Nunca usa el campo `confidence` de DeepFace como probabilidad ni criterio comercial.
- Separa estrictamente la distancia cruda de la política de decisión (3 bandas).
- Separa estrictamente el conjunto de calibración del de evaluación por identidad
  (cero fuga de sujetos entre ambos conjuntos).
- Reporta intervalos de confianza exactos (Clopper-Pearson 95 %) y bootstrap agrupado
  por sujeto cuando existen múltiples tomas por identidad.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Sequence

import numpy as np
from scipy.stats import beta as beta_dist

# Umbrales por defecto de DeepFace (deepface==0.0.106, distancia coseno).
# SOLO son puntos de partida para el barrido; JAMÁS política de producción sin calibrar.
DEEPFACE_DEFAULT_COSINE_THRESHOLDS: dict[str, float] = {
    "Facenet512": 0.30,
    "Facenet": 0.40,
    "SFace": 0.593,
    "GhostFaceNet": 0.65,
    "ArcFace": 0.68,
    "VGG-Face": 0.68,
    "Buffalo_L": 0.55,
    "Dlib": 0.07,
}

# Dimensión esperada del embedding por modelo (validación estricta anti-mezcla de modelos).
MODEL_EMBEDDING_DIMS: dict[str, int] = {
    "Facenet512": 512,
    "Facenet": 128,
    "GhostFaceNet": 512,
    "SFace": 128,
}

# Modelos y detectores con licencia comercial clara (MIT / Apache 2.0).
COMMERCIAL_ALLOWED_MODELS: frozenset[str] = frozenset(
    {"Facenet512", "Facenet", "GhostFaceNet", "SFace"}
)
COMMERCIAL_ALLOWED_DETECTORS: frozenset[str] = frozenset(
    {"yunet", "mtcnn", "centerface", "ssd", "opencv"}
)

# Pesos con restricción no comercial o zona gris (prohibidos en producción sin licencia escrita).
NON_COMMERCIAL_OR_GREY_MODELS: dict[str, str] = {
    "VGG-Face": "Solo investigación no comercial (Oxford VGG).",
    "Buffalo_L": "Pesos InsightFace solo para investigación no comercial.",
    "ArcFace": "Pesos derivados de datos InsightFace (zona gris comercial; requiere licencia escrita).",
}
NON_COMMERCIAL_OR_GREY_DETECTORS: dict[str, str] = {
    "retinaface": "Código wrapper MIT, pero pesos ResNet50 originados en InsightFace (no comercial sin licencia escrita).",
    "scrfd": "Pesos del ecosistema InsightFace (no comercial sin licencia escrita).",
}

# Mínimo estadístico para acotar FAR <= 0.1 % al 95 % con 0 falsas aceptaciones (regla de tres: ln(0.05)/ln(1-0.001) ≈ 2995).
MIN_IMPOSTORS_FOR_0_1_PCT_FAR_CI95 = 2996
MIN_GENUINE_RECOMMENDED = 300
MIN_IMPOSTOR_RECOMMENDED = 1000


@dataclass(frozen=True)
class BinomialRate:
    count: int
    total: int
    rate: float | None
    ci95_low: float | None
    ci95_high: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "count": self.count,
            "total": self.total,
            "rate": None if self.rate is None else round(self.rate, 6),
            "ci95_low": None if self.ci95_low is None else round(self.ci95_low, 6),
            "ci95_high": None if self.ci95_high is None else round(self.ci95_high, 6),
        }


def cosine_distance(vec_a: Sequence[float], vec_b: Sequence[float]) -> float:
    """Calcula distancia coseno (1 - cos_sim) validando misma dimensión y vectores finitos."""
    a = np.asarray(vec_a, dtype=np.float64)
    b = np.asarray(vec_b, dtype=np.float64)
    if a.ndim != 1 or b.ndim != 1:
        raise ValueError("Los embeddings deben ser vectores 1D.")
    if a.shape[0] != b.shape[0]:
        raise ValueError(
            f"No se pueden comparar embeddings de distinta dimensión ({a.shape[0]} vs {b.shape[0]})."
        )
    if not (np.all(np.isfinite(a)) and np.all(np.isfinite(b))):
        raise ValueError("Los embeddings contienen valores NaN o infinitos.")
    norm_a = float(np.linalg.norm(a))
    norm_b = float(np.linalg.norm(b))
    if norm_a == 0.0 or norm_b == 0.0:
        raise ValueError("Embedding con norma cero.")
    sim = float(np.dot(a, b) / (norm_a * norm_b))
    sim = max(-1.0, min(1.0, sim))
    return 1.0 - sim


def classify_three_band(
    distance: float | None,
    threshold_auto: float,
    threshold_reject: float,
    face_status: str = "OK",
) -> str:
    """Separa estrictamente la política de decisión de la distancia numérica.

    - face_status != 'OK' devuelve su estado técnico (NO_FACE, MULTIPLE_FACES, INCONCLUSIVE).
    - distance <= threshold_auto -> MATCH
    - distance >= threshold_reject -> NO_MATCH
    - intermedio -> GRAY_ZONE
    """
    if face_status != "OK":
        return face_status
    if threshold_auto >= threshold_reject:
        raise ValueError(
            f"threshold_auto ({threshold_auto}) debe ser estrictamente menor que threshold_reject ({threshold_reject})."
        )
    if distance is None or not math.isfinite(distance) or distance < 0.0:
        return "INCONCLUSIVE"
    if distance <= threshold_auto:
        return "MATCH"
    if distance >= threshold_reject:
        return "NO_MATCH"
    return "GRAY_ZONE"


def clopper_pearson_ci(successes: int, trials: int, alpha: float = 0.05) -> BinomialRate:
    """Intervalo de confianza binomial exacto de Clopper-Pearson (por defecto 95 %)."""
    if trials < 0 or successes < 0 or successes > trials:
        raise ValueError(f"Conteos binomiales inválidos: successes={successes}, trials={trials}")
    if trials == 0:
        return BinomialRate(count=0, total=0, rate=None, ci95_low=None, ci95_high=None)
    rate = successes / trials
    low = 0.0 if successes == 0 else float(beta_dist.ppf(alpha / 2.0, successes, trials - successes + 1))
    high = 1.0 if successes == trials else float(beta_dist.ppf(1.0 - alpha / 2.0, successes + 1, trials - successes))
    return BinomialRate(count=successes, total=trials, rate=rate, ci95_low=low, ci95_high=high)


def subject_cluster_bootstrap_ci(
    records: Sequence[dict[str, Any]],
    metric_fn: Callable[[Sequence[dict[str, Any]]], float | None],
    cluster_key_fn: Callable[[dict[str, Any]], str],
    n_boot: int = 1000,
    alpha: float = 0.05,
    seed: int = 42,
) -> dict[str, Any]:
    """IC por bootstrap agrupado por sujeto para evitar subestimar varianza con múltiples tomas."""
    clusters: dict[str, list[dict[str, Any]]] = {}
    for rec in records:
        cid = cluster_key_fn(rec)
        clusters.setdefault(cid, []).append(rec)
    cluster_ids = sorted(clusters.keys())
    n_clusters = len(cluster_ids)
    point = metric_fn(records)
    if n_clusters < 2 or point is None:
        return {
            "point": None if point is None else round(point, 6),
            "ci95_low": None,
            "ci95_high": None,
            "n_clusters": n_clusters,
            "n_boot": 0,
        }
    rng = np.random.default_rng(seed)
    samples: list[float] = []
    for _ in range(n_boot):
        drawn = rng.integers(0, n_clusters, size=n_clusters)
        boot_records: list[dict[str, Any]] = []
        for idx in drawn:
            boot_records.extend(clusters[cluster_ids[int(idx)]])
        val = metric_fn(boot_records)
        if val is not None and math.isfinite(val):
            samples.append(val)
    if not samples:
        return {
            "point": round(point, 6),
            "ci95_low": None,
            "ci95_high": None,
            "n_clusters": n_clusters,
            "n_boot": 0,
        }
    low = float(np.quantile(samples, alpha / 2.0))
    high = float(np.quantile(samples, 1.0 - alpha / 2.0))
    return {
        "point": round(point, 6),
        "ci95_low": round(low, 6),
        "ci95_high": round(high, 6),
        "n_clusters": n_clusters,
        "n_boot": len(samples),
    }


def split_pairs_by_subject(
    pairs: Sequence[dict[str, Any]],
    calibration_fraction: float = 0.5,
    seed: int = 42,
) -> dict[str, Any]:
    """Divide pares en calibración y evaluación garantizando CERO identidades compartidas.

    Cada par debe tener `subject_id_doc` y `subject_id_selfie`.
    - Pares con ambos sujetos en calibración -> `calibration`
    - Pares con ambos sujetos en evaluación -> `evaluation`
    - Pares impostores cruzados entre ambos grupos -> excluidos (`excluded_cross_split`)
      para garantizar cero fuga de identidad entre calibración y evaluación.
    """
    if not (0.1 <= calibration_fraction <= 0.9):
        raise ValueError("calibration_fraction debe estar entre 0.1 y 0.9.")
    subjects: set[str] = set()
    for p in pairs:
        subjects.add(str(p["subject_id_doc"]))
        subjects.add(str(p["subject_id_selfie"]))
    ordered = sorted(subjects)
    rng = np.random.default_rng(seed)
    perm = list(rng.permutation(ordered))
    cut = max(1, min(len(perm) - 1, int(round(len(perm) * calibration_fraction)))) if len(perm) >= 2 else len(perm)
    cal_subjects = set(perm[:cut])
    eval_subjects = set(perm[cut:])

    cal_pairs: list[dict[str, Any]] = []
    eval_pairs: list[dict[str, Any]] = []
    excluded_cross = 0
    for p in pairs:
        sd = str(p["subject_id_doc"])
        ss = str(p["subject_id_selfie"])
        if sd in cal_subjects and ss in cal_subjects:
            cal_pairs.append(p)
        elif sd in eval_subjects and ss in eval_subjects:
            eval_pairs.append(p)
        else:
            excluded_cross += 1

    assert cal_subjects.isdisjoint(eval_subjects)
    return {
        "calibration": cal_pairs,
        "evaluation": eval_pairs,
        "calibration_subjects": sorted(cal_subjects),
        "evaluation_subjects": sorted(eval_subjects),
        "excluded_cross_split": excluded_cross,
    }


def compute_roc_auc(genuine_distances: Sequence[float], impostor_distances: Sequence[float]) -> float | None:
    """Calcula ROC-AUC exacto (distancia menor indica mayor similitud genuina)."""
    g = np.asarray(genuine_distances, dtype=np.float64)
    imp = np.asarray(impostor_distances, dtype=np.float64)
    if g.size == 0 or imp.size == 0:
        return None
    # Para cada par (g_i, imp_j), gana si g_i < imp_j (+1) y empata si g_i == imp_j (+0.5).
    diff = imp[None, :] - g[:, None]
    wins = np.sum(diff > 0) + 0.5 * np.sum(diff == 0)
    return float(wins / (g.size * imp.size))


def sweep_thresholds(
    genuine_distances: Sequence[float],
    impostor_distances: Sequence[float],
    thresholds: Iterable[float] | None = None,
    gray_band_width: float = 0.15,
) -> dict[str, Any]:
    """Ejecuta barrido de umbrales con FAR/FRR, IC 95 % Clopper-Pearson, EER, ROC-AUC y avisos estadísticos."""
    g = np.asarray(genuine_distances, dtype=np.float64)
    imp = np.asarray(impostor_distances, dtype=np.float64)
    n_g = int(g.size)
    n_imp = int(imp.size)

    if thresholds is None:
        if n_g + n_imp > 0:
            lo = max(0.0, float(min(np.min(g) if n_g else 0.0, np.min(imp) if n_imp else 0.0)) - 0.02)
            hi = min(2.0, float(max(np.max(g) if n_g else 1.0, np.max(imp) if n_imp else 1.0)) + 0.02)
            grid = np.linspace(lo, hi, 41)
        else:
            grid = np.linspace(0.10, 0.90, 17)
        threshold_list = [round(float(x), 4) for x in grid]
    else:
        threshold_list = sorted({round(float(x), 4) for x in thresholds})

    rows: list[dict[str, Any]] = []
    best_eer_gap = float("inf")
    eer_estimate: float | None = None
    eer_threshold: float | None = None

    for th in threshold_list:
        fa = int(np.sum(imp <= th)) if n_imp else 0
        fr = int(np.sum(g > th)) if n_g else 0
        far = clopper_pearson_ci(fa, n_imp)
        frr = clopper_pearson_ci(fr, n_g)

        th_reject = round(th + gray_band_width, 4)
        gray_g = int(np.sum((g > th) & (g < th_reject))) if n_g else 0
        gray_imp = int(np.sum((imp > th) & (imp < th_reject))) if n_imp else 0
        gray_total = clopper_pearson_ci(gray_g + gray_imp, n_g + n_imp)

        if far.rate is not None and frr.rate is not None:
            gap = abs(far.rate - frr.rate)
            if gap < best_eer_gap:
                best_eer_gap = gap
                eer_estimate = 0.5 * (far.rate + frr.rate)
                eer_threshold = th

        rows.append(
            {
                "threshold": th,
                "threshold_reject_preview": th_reject,
                "far": far.to_dict(),
                "frr": frr.to_dict(),
                "gray_zone": gray_total.to_dict(),
            }
        )

    warnings: list[str] = []
    if n_g < MIN_GENUINE_RECOMMENDED:
        warnings.append(
            f"Muestra genuina insuficiente ({n_g} < {MIN_GENUINE_RECOMMENDED}): no usar para fijar umbral productivo."
        )
    if n_imp < MIN_IMPOSTOR_RECOMMENDED:
        warnings.append(
            f"Muestra impostora insuficiente ({n_imp} < {MIN_IMPOSTOR_RECOMMENDED}): intervalos de FAR demasiado amplios."
        )
    if n_imp < MIN_IMPOSTORS_FOR_0_1_PCT_FAR_CI95:
        zero_ci_high = clopper_pearson_ci(0, max(1, n_imp)).ci95_high if n_imp > 0 else None
        warnings.append(
            f"Con {n_imp} comparaciones de impostores no se puede certificar FAR <= 0.1 % al 95 % "
            f"(incluso con 0 falsas aceptaciones, la cota superior IC 95 % es "
            f"{'N/A' if zero_ci_high is None else f'{zero_ci_high * 100:.2f} %'}; "
            f"se requieren >= {MIN_IMPOSTORS_FOR_0_1_PCT_FAR_CI95} impostores independientes)."
        )

    roc_auc = compute_roc_auc(g, imp)
    return {
        "n_genuine": n_g,
        "n_impostor": n_imp,
        "roc_auc": None if roc_auc is None else round(roc_auc, 6),
        "eer": None if eer_estimate is None else round(eer_estimate, 6),
        "eer_threshold": eer_threshold,
        "rows": rows,
        "statistical_warnings": warnings,
    }


def select_three_band_thresholds_from_calibration(
    cal_genuine: Sequence[float],
    cal_impostor: Sequence[float],
    target_far_auto: float = 0.01,
    target_frr_reject: float = 0.01,
    default_auto: float = 0.30,
    min_gray_width: float = 0.08,
) -> dict[str, Any]:
    """Elige `threshold_auto` y `threshold_reject` únicamente sobre el split de calibración."""
    g = np.asarray(cal_genuine, dtype=np.float64)
    imp = np.asarray(cal_impostor, dtype=np.float64)
    if g.size == 0 or imp.size == 0:
        return {
            "threshold_auto": round(default_auto, 4),
            "threshold_reject": round(default_auto + max(0.15, min_gray_width), 4),
            "source": "DEFAULT_FALLBACK_EMPTY_CALIBRATION",
        }

    candidates = sorted({round(float(x), 4) for x in np.concatenate([g, imp, [default_auto]])})
    chosen_auto = candidates[0]
    for th in candidates:
        far = float(np.mean(imp <= th))
        if far <= target_far_auto:
            chosen_auto = th

    chosen_reject = max(candidates[-1], round(chosen_auto + min_gray_width, 4))
    for th in candidates:
        if th < chosen_auto + min_gray_width:
            continue
        frr_at_reject = float(np.mean(g >= th))
        if frr_at_reject <= target_frr_reject:
            chosen_reject = th
            break

    if chosen_reject <= chosen_auto:
        chosen_reject = round(chosen_auto + min_gray_width, 4)

    return {
        "threshold_auto": round(chosen_auto, 4),
        "threshold_reject": round(chosen_reject, 4),
        "target_far_auto": target_far_auto,
        "target_frr_reject": target_frr_reject,
        "source": "CALIBRATION_SPLIT",
    }


def compute_economic_cost_table(
    sweep_rows: Sequence[dict[str, Any]],
    *,
    cost_false_accept_pen: float = 1400.0,
    cost_false_reject_pen: float = 35.0,
    cost_gray_review_pen: float = 8.0,
    impostor_prevalence: float = 0.02,
    kyc_volume: int = 1000,
) -> list[dict[str, Any]]:
    """Traduce FAR, FRR y zona gris a costo esperado en soles (PEN) por cada `kyc_volume` KYCs.

    Supuestos explícitos:
    - `cost_false_accept_pen`: pérdida esperada por cuenta usurpada / riesgo de crédito Nivel 1 (S/ 1,400 por defecto).
    - `cost_false_reject_pen`: costo comercial por emprendedor genuino perdido en onboarding (CAC / fricción).
    - `cost_gray_review_pen`: costo operativo de revisión manual de un caso en zona gris.
    - `impostor_prevalence`: proporción esperada de intentos fraudulentos en el embudo real.
    """
    out: list[dict[str, Any]] = []
    for row in sweep_rows:
        far = row["far"]["rate"]
        frr = row["frr"]["rate"]
        gray = row["gray_zone"]["rate"]
        if far is None or frr is None:
            continue
        exp_impostors = kyc_volume * impostor_prevalence
        exp_genuines = kyc_volume * (1.0 - impostor_prevalence)
        fa_cases = exp_impostors * far
        fr_cases = exp_genuines * frr
        gray_cases = kyc_volume * (gray or 0.0)
        total_pen = (
            fa_cases * cost_false_accept_pen
            + fr_cases * cost_false_reject_pen
            + gray_cases * cost_gray_review_pen
        )
        out.append(
            {
                "threshold": row["threshold"],
                "expected_fa_cases": round(fa_cases, 3),
                "expected_fr_cases": round(fr_cases, 3),
                "expected_gray_cases": round(gray_cases, 2),
                "cost_fa_pen": round(fa_cases * cost_false_accept_pen, 2),
                "cost_fr_pen": round(fr_cases * cost_false_reject_pen, 2),
                "cost_gray_pen": round(gray_cases * cost_gray_review_pen, 2),
                "total_expected_cost_pen": round(total_pen, 2),
            }
        )
    return out


def compute_stratified_metrics(
    evaluated_pairs: Sequence[dict[str, Any]],
    threshold_auto: float,
    threshold_reject: float,
    strata_fields: Sequence[str] = (
        "document_type",
        "reference_type",
        "glasses",
        "age_band",
        "sex",
        "skin_tone",
        "quality_bucket",
    ),
) -> dict[str, dict[str, Any]]:
    """Calcula FAR, FRR, zona gris y tasa NO_FACE por cada estrato poblacional y técnico."""
    result: dict[str, dict[str, Any]] = {}
    for field in strata_fields:
        buckets: dict[str, list[dict[str, Any]]] = {}
        for rec in evaluated_pairs:
            val = rec.get(field)
            if val is None or str(val).strip() == "":
                continue
            buckets.setdefault(str(val), []).append(rec)
        if not buckets:
            continue
        field_summary: dict[str, Any] = {}
        for bucket_name, items in sorted(buckets.items()):
            valid = [x for x in items if x.get("face_status") == "OK" and x.get("distance") is not None]
            no_face = sum(1 for x in items if x.get("face_status") in ("NO_FACE", "MULTIPLE_FACES"))
            gen = [x for x in valid if x["is_same_person"]]
            imp = [x for x in valid if not x["is_same_person"]]
            fa = sum(1 for x in imp if float(x["distance"]) <= threshold_auto)
            fr = sum(1 for x in gen if float(x["distance"]) > threshold_auto)
            gray = sum(
                1
                for x in valid
                if threshold_auto < float(x["distance"]) < threshold_reject
            )
            field_summary[bucket_name] = {
                "total_pairs": len(items),
                "face_error_rate": clopper_pearson_ci(no_face, len(items)).to_dict(),
                "far": clopper_pearson_ci(fa, len(imp)).to_dict(),
                "frr": clopper_pearson_ci(fr, len(gen)).to_dict(),
                "gray_zone": clopper_pearson_ci(gray, len(valid)).to_dict(),
            }
        result[field] = field_summary
    return result


def compute_spoof_metrics(spoof_records: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Calcula APCER y BPCER (ISO/IEC 30107-3) para FasNet; SIEMPRE indicativo, no certificado."""
    attacks = [r for r in spoof_records if r.get("is_attack") is True]
    bonafide = [r for r in spoof_records if r.get("is_attack") is False]
    # APCER: ataques clasificados como reales (is_real == True)
    attacks_accepted = sum(1 for r in attacks if r.get("predicted_is_real") is True)
    # BPCER: bona fide clasificados como ataque (is_real == False)
    bonafide_rejected = sum(1 for r in bonafide if r.get("predicted_is_real") is False)
    by_attack_type: dict[str, Any] = {}
    for r in attacks:
        atype = str(r.get("attack_type") or "UNKNOWN")
        by_attack_type.setdefault(atype, []).append(r)
    attack_breakdown = {
        k: clopper_pearson_ci(sum(1 for x in v if x.get("predicted_is_real") is True), len(v)).to_dict()
        for k, v in sorted(by_attack_type.items())
    }
    return {
        "certification_status": "INDICATIVE_ONLY_NOT_ISO_IEC_30107_3",
        "disclaimer": (
            "FasNet (MiniFASNet) es un clasificador pasivo de un solo cuadro sin certificación "
            "ISO/IEC 30107-3 (ni iBeta L1/L2). Estas métricas son solo indicativas y no reemplazan "
            "el liveness de grado KYC de Didit."
        ),
        "apcer": clopper_pearson_ci(attacks_accepted, len(attacks)).to_dict(),
        "bpcer": clopper_pearson_ci(bonafide_rejected, len(bonafide)).to_dict(),
        "apcer_by_attack_type": attack_breakdown,
    }


def compare_against_didit(
    evaluated_pairs: Sequence[dict[str, Any]],
    threshold_auto: float,
    threshold_reject: float,
    *,
    didit_approve_threshold: float | None = None,
) -> dict[str, Any]:
    """Fase 2: compara DeepFace contra el score `face_match` de Didit sobre los mismos pares.

    Para Didit, un `didit_face_match_score` MÁS ALTO significa mayor similitud (0..1 o 0..100).
    Para DeepFace, una `distance` MÁS BAJA significa mayor similitud.
    """
    paired = [
        r
        for r in evaluated_pairs
        if r.get("face_status") == "OK"
        and r.get("distance") is not None
        and r.get("didit_face_match_score") is not None
    ]
    if not paired:
        return {
            "paired_count": 0,
            "gate_verdict": "INSUFFICIENT_SAMPLE",
            "gate_reason": "No hay pares con score de face_match de Didit para comparar.",
        }

    # Normalizar scores de Didit: convertir a "pseudo-distancia" (-score) para calcular ROC-AUC exacto.
    gen_df = [float(r["distance"]) for r in paired if r["is_same_person"]]
    imp_df = [float(r["distance"]) for r in paired if not r["is_same_person"]]
    gen_didit_neg = [-float(r["didit_face_match_score"]) for r in paired if r["is_same_person"]]
    imp_didit_neg = [-float(r["didit_face_match_score"]) for r in paired if not r["is_same_person"]]

    auc_df = compute_roc_auc(gen_df, imp_df)
    auc_didit = compute_roc_auc(gen_didit_neg, imp_didit_neg)

    def didit_approved(rec: dict[str, Any]) -> bool:
        status = str(rec.get("didit_face_match_status") or "").strip().upper()
        if status in ("APPROVED", "PASS", "MATCH"):
            return True
        if status in ("DECLINED", "REJECTED", "IN REVIEW", "IN_REVIEW"):
            return False
        if didit_approve_threshold is not None:
            return float(rec["didit_face_match_score"]) >= didit_approve_threshold
        # Si viene en escala 0..1, 0.80; si viene en 0..100, 80.0.
        s = float(rec["didit_face_match_score"])
        return s >= (80.0 if s > 1.0 else 0.80)

    didit_fp = 0
    didit_fp_caught_no_match = 0
    didit_fp_caught_gray = 0
    didit_tp = 0
    didit_tp_escalated_no_match = 0
    didit_tp_escalated_gray = 0

    for rec in paired:
        d_ok = didit_approved(rec)
        band = classify_three_band(float(rec["distance"]), threshold_auto, threshold_reject)
        if not rec["is_same_person"] and d_ok:
            didit_fp += 1
            if band == "NO_MATCH":
                didit_fp_caught_no_match += 1
            elif band == "GRAY_ZONE":
                didit_fp_caught_gray += 1
        elif rec["is_same_person"] and d_ok:
            didit_tp += 1
            if band == "NO_MATCH":
                didit_tp_escalated_no_match += 1
            elif band == "GRAY_ZONE":
                didit_tp_escalated_gray += 1

    enough_sample = len(gen_df) >= MIN_GENUINE_RECOMMENDED and len(imp_df) >= MIN_IMPOSTOR_RECOMMENDED
    caught_total = didit_fp_caught_no_match + didit_fp_caught_gray
    false_escalation_rate = (
        (didit_tp_escalated_no_match + didit_tp_escalated_gray) / didit_tp if didit_tp > 0 else 0.0
    )

    if not enough_sample:
        verdict = "INSUFFICIENT_SAMPLE"
        reason = (
            f"Muestra pareada con Didit insuficiente ({len(gen_df)} genuinos, {len(imp_df)} impostores; "
            f"mínimo recomendado: {MIN_GENUINE_RECOMMENDED} / {MIN_IMPOSTOR_RECOMMENDED})."
        )
    elif caught_total == 0 and (auc_df is None or auc_didit is None or auc_df <= auc_didit):
        verdict = "NO_GO_NO_UPLIFT"
        reason = (
            "DeepFace no atrapó falsos positivos adicionales sobre Didit ni superó su ROC-AUC. "
            "Según la puerta de Fase 2, el servicio no se justifica solo para segunda opinión 1:1."
        )
    elif false_escalation_rate > 0.15:
        verdict = "NO_GO_HIGH_FRICTION"
        reason = (
            f"DeepFace escaló a revisión al {false_escalation_rate * 100:.1f} % de genuinos ya aprobados por Didit "
            f"(fricción operativa > 15 %)."
        )
    else:
        verdict = "GO_SECOND_OPINION"
        reason = (
            f"DeepFace atrapó {caught_total}/{didit_fp} falsos positivos aprobados por Didit "
            f"con tasa de escalamiento falso sobre genuinos de {false_escalation_rate * 100:.2f} %."
        )

    return {
        "paired_count": len(paired),
        "n_genuine": len(gen_df),
        "n_impostor": len(imp_df),
        "deepface_roc_auc": None if auc_df is None else round(auc_df, 6),
        "didit_roc_auc": None if auc_didit is None else round(auc_didit, 6),
        "didit_approved_impostors": didit_fp,
        "deepface_caught_as_no_match": didit_fp_caught_no_match,
        "deepface_caught_as_gray_zone": didit_fp_caught_gray,
        "didit_approved_genuines": didit_tp,
        "deepface_false_escalation_no_match": didit_tp_escalated_no_match,
        "deepface_false_escalation_gray_zone": didit_tp_escalated_gray,
        "false_escalation_rate": round(false_escalation_rate, 6),
        "gate_verdict": verdict,
        "gate_reason": reason,
    }
