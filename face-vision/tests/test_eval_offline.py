"""Pruebas unitarias e integración ONNX para el banco de pruebas offline (Fases 1 y 2).

Usa exclusivamente imágenes sintéticas generadas en memoria. Cero fotos reales.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import pytest

FACE_VISION_DIR = Path(__file__).resolve().parents[1]
if str(FACE_VISION_DIR) not in sys.path:
    sys.path.insert(0, str(FACE_VISION_DIR))

os.environ.setdefault("DEEPFACE_BACKEND_ENGINE", "onnx")

from eval.metrics import (  # noqa: E402
    MIN_IMPOSTORS_FOR_0_1_PCT_FAR_CI95,
    classify_three_band,
    clopper_pearson_ci,
    compare_against_didit,
    compute_economic_cost_table,
    compute_roc_auc,
    compute_spoof_metrics,
    compute_stratified_metrics,
    cosine_distance,
    select_three_band_thresholds_from_calibration,
    split_pairs_by_subject,
    subject_cluster_bootstrap_ci,
    sweep_thresholds,
)
from eval.runner import (  # noqa: E402
    MAX_IMAGE_BYTES,
    ImageValidationError,
    LicensePolicyError,
    assert_license_allowed,
    decode_image_bytes,
    detect_image_magic,
    embed_aligned_face,
    evaluate_pair_bytes,
    extract_strict_single_face,
    verify_cached_weights_sha256,
)


def make_synthetic_jpeg(width: int = 160, height: int = 160, seed: int = 1) -> bytes:
    rng = np.random.default_rng(seed)
    img = rng.integers(40, 215, size=(height, width, 3), dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    return buf.tobytes()


def make_synthetic_png(width: int = 160, height: int = 160) -> bytes:
    img = np.full((height, width, 3), 120, dtype=np.uint8)
    ok, buf = cv2.imencode(".png", img)
    assert ok
    return buf.tobytes()


# ---------------------------------------------------------------------------
# 1. Validación de entrada (magic bytes, tamaño, corrupción)
# ---------------------------------------------------------------------------


def test_magic_bytes_and_decode_valid_formats() -> None:
    jpg = make_synthetic_jpeg()
    png = make_synthetic_png()
    assert detect_image_magic(jpg) == "image/jpeg"
    assert detect_image_magic(png) == "image/png"
    assert detect_image_magic(b"RIFF1234WEBPxxxxpayload") == "image/webp"

    img, mime, sha = decode_image_bytes(jpg)
    assert mime == "image/jpeg"
    assert img.shape == (160, 160, 3)
    assert len(sha) == 64


def test_rejects_spoofed_format_oversized_and_corrupt() -> None:
    # Texto plano disfrazado de imagen
    with pytest.raises(ImageValidationError) as e1:
        decode_image_bytes(b"<html>not a jpeg image at all, sorry</html>")
    assert e1.value.code == "UNSUPPORTED_FORMAT"

    # Imagen sobredimensionada (> 2.6 MB)
    huge = b"\xff\xd8\xff" + b"\x00" * (MAX_IMAGE_BYTES + 10)
    with pytest.raises(ImageValidationError) as e2:
        decode_image_bytes(huge)
    assert e2.value.code == "IMAGE_TOO_LARGE"

    # Cabecera JPEG válida pero payload corrupto
    with pytest.raises(ImageValidationError) as e3:
        decode_image_bytes(b"\xff\xd8\xff" + b"\x01\x02\x03" * 20)
    assert e3.value.code == "CORRUPT_IMAGE"


# ---------------------------------------------------------------------------
# 2. Licencias comerciales y política de tres bandas
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_model", ["VGG-Face", "Buffalo_L", "ArcFace"])
def test_blocks_non_commercial_models_by_default(bad_model: str) -> None:
    with pytest.raises(LicensePolicyError):
        assert_license_allowed(bad_model, "yunet", allow_non_commercial_reference=False)


@pytest.mark.parametrize("bad_detector", ["retinaface", "scrfd"])
def test_blocks_insightface_detectors_by_default(bad_detector: str) -> None:
    with pytest.raises(LicensePolicyError):
        assert_license_allowed("Facenet512", bad_detector, allow_non_commercial_reference=False)
    # Con flag explícito de referencia offline, emite advertencia explícita
    warns = assert_license_allowed("Facenet512", bad_detector, allow_non_commercial_reference=True)
    assert len(warns) == 1 and "NO COMERCIAL" in warns[0]


def test_allows_commercial_models_and_detectors() -> None:
    for m in ("Facenet512", "GhostFaceNet", "SFace"):
        for d in ("yunet", "mtcnn"):
            assert assert_license_allowed(m, d) == []


def test_three_band_policy_and_embedding_dimension_guard() -> None:
    assert classify_three_band(0.25, 0.30, 0.45) == "MATCH"
    assert classify_three_band(0.30, 0.30, 0.45) == "MATCH"
    assert classify_three_band(0.37, 0.30, 0.45) == "GRAY_ZONE"
    assert classify_three_band(0.45, 0.30, 0.45) == "NO_MATCH"
    assert classify_three_band(0.80, 0.30, 0.45) == "NO_MATCH"
    assert classify_three_band(None, 0.30, 0.45, face_status="NO_FACE") == "NO_FACE"
    assert classify_three_band(None, 0.30, 0.45, face_status="MULTIPLE_FACES") == "MULTIPLE_FACES"

    with pytest.raises(ValueError):
        classify_three_band(0.30, 0.45, 0.30)

    # Prohibido comparar embeddings de dimensiones distintas (ej. Facenet512 vs SFace 128)
    with pytest.raises(ValueError):
        cosine_distance([1.0] * 512, [1.0] * 128)
    assert pytest.approx(cosine_distance([1.0, 0.0], [1.0, 0.0]), abs=1e-9) == 0.0
    assert pytest.approx(cosine_distance([1.0, 0.0], [0.0, 1.0]), abs=1e-9) == 1.0


# ---------------------------------------------------------------------------
# 3. Rigor estadístico (Clopper-Pearson, split sin fuga, economía, Didit Fase 2)
# ---------------------------------------------------------------------------


def test_clopper_pearson_and_honesty_warning_at_1000_impostors() -> None:
    # 0 falsas aceptaciones en 1,000 impostores -> cota superior IC 95 % ~ 0.368 % (no 0.1 %)
    r = clopper_pearson_ci(0, 1000)
    assert r.rate == 0.0
    assert r.ci95_low == 0.0
    assert r.ci95_high is not None and 0.0036 < r.ci95_high < 0.0038

    rng = np.random.default_rng(7)
    gen = rng.normal(0.20, 0.04, size=300).clip(0.01, 0.99)
    imp = rng.normal(0.65, 0.08, size=1000).clip(0.01, 0.99)
    sweep = sweep_thresholds(gen, imp, thresholds=[0.25, 0.30, 0.35, 0.40])
    assert sweep["roc_auc"] is not None and sweep["roc_auc"] > 0.99
    assert any(str(MIN_IMPOSTORS_FOR_0_1_PCT_FAR_CI95) in w for w in sweep["statistical_warnings"])

    econ = compute_economic_cost_table(sweep["rows"])
    assert len(econ) == 4
    assert all(row["total_expected_cost_pen"] >= 0 for row in econ)


def test_subject_disjoint_split_zero_leakage() -> None:
    pairs = []
    # 10 sujetos: 10 pares genuinos y 45 pares impostores
    for i in range(10):
        pairs.append({"pair_id": f"g_{i}", "subject_id_doc": f"S{i}", "subject_id_selfie": f"S{i}", "is_same_person": True})
        for j in range(i + 1, 10):
            pairs.append({"pair_id": f"imp_{i}_{j}", "subject_id_doc": f"S{i}", "subject_id_selfie": f"S{j}", "is_same_person": False})

    split = split_pairs_by_subject(pairs, calibration_fraction=0.5, seed=123)
    cal_subj = set(split["calibration_subjects"])
    eval_subj = set(split["evaluation_subjects"])
    assert cal_subj.isdisjoint(eval_subj)
    assert len(cal_subj) == 5 and len(eval_subj) == 5
    for p in split["calibration"]:
        assert p["subject_id_doc"] in cal_subj and p["subject_id_selfie"] in cal_subj
    for p in split["evaluation"]:
        assert p["subject_id_doc"] in eval_subj and p["subject_id_selfie"] in eval_subj
    # 5 * 5 = 25 pares impostores cruzan entre ambos grupos y deben quedar excluidos
    assert split["excluded_cross_split"] == 25


def test_calibration_cluster_bootstrap_strata_and_spoof_metrics() -> None:
    cal = select_three_band_thresholds_from_calibration([0.18, 0.22, 0.25, 0.28], [0.55, 0.62, 0.70, 0.75])
    assert cal["threshold_auto"] < cal["threshold_reject"]

    records = [
        {"subject_id_doc": f"S{i}", "is_same_person": True, "face_status": "OK", "distance": 0.22 + (i % 2) * 0.12, "document_type": "DNI_AZUL"}
        for i in range(20)
    ] + [
        {"subject_id_doc": f"I{i}", "is_same_person": False, "face_status": "OK", "distance": 0.60, "document_type": "DNI_ELECTRONICO"}
        for i in range(20)
    ]
    boot = subject_cluster_bootstrap_ci(
        records[:20],
        lambda recs: float(np.mean([r["distance"] > 0.30 for r in recs])),
        lambda r: r["subject_id_doc"],
        n_boot=200,
    )
    assert boot["n_clusters"] == 20 and boot["ci95_low"] is not None

    strata = compute_stratified_metrics(records, 0.30, 0.45)
    assert "DNI_AZUL" in strata["document_type"]
    assert "DNI_ELECTRONICO" in strata["document_type"]

    spoof = compute_spoof_metrics(
        [
            {"is_attack": True, "attack_type": "PRINT", "predicted_is_real": True},
            {"is_attack": True, "attack_type": "SCREEN", "predicted_is_real": False},
            {"is_attack": False, "attack_type": "BONAFIDE", "predicted_is_real": True},
            {"is_attack": False, "attack_type": "BONAFIDE", "predicted_is_real": False},
        ]
    )
    assert spoof["certification_status"] == "INDICATIVE_ONLY_NOT_ISO_IEC_30107_3"
    assert spoof["apcer"]["rate"] == 0.5
    assert spoof["bpcer"]["rate"] == 0.5


def test_phase2_didit_comparison_gates() -> None:
    # 1) Muestra pequeña -> INSUFFICIENT_SAMPLE
    small = [
        {"is_same_person": True, "face_status": "OK", "distance": 0.20, "didit_face_match_score": 0.95, "didit_face_match_status": "Approved"},
        {"is_same_person": False, "face_status": "OK", "distance": 0.70, "didit_face_match_score": 0.30, "didit_face_match_status": "Declined"},
    ]
    assert compare_against_didit(small, 0.30, 0.45)["gate_verdict"] == "INSUFFICIENT_SAMPLE"

    # 2) Muestra completa donde Didit ya es perfecto -> NO_GO_NO_UPLIFT
    gen_perf = [
        {"is_same_person": True, "face_status": "OK", "distance": 0.20, "didit_face_match_score": 0.95, "didit_face_match_status": "Approved"}
        for _ in range(300)
    ]
    imp_perf = [
        {"is_same_person": False, "face_status": "OK", "distance": 0.70, "didit_face_match_score": 0.25, "didit_face_match_status": "Declined"}
        for _ in range(1000)
    ]
    res_no_go = compare_against_didit(gen_perf + imp_perf, 0.30, 0.45)
    assert res_no_go["gate_verdict"] == "NO_GO_NO_UPLIFT"

    # 3) Didit aprueba 5 impostores que DeepFace atrapa como NO_MATCH con baja fricción -> GO_SECOND_OPINION
    imp_with_didit_fp = imp_perf[:995] + [
        {"is_same_person": False, "face_status": "OK", "distance": 0.62, "didit_face_match_score": 0.88, "didit_face_match_status": "Approved"}
        for _ in range(5)
    ]
    res_go = compare_against_didit(gen_perf + imp_with_didit_fp, 0.30, 0.45)
    assert res_go["gate_verdict"] == "GO_SECOND_OPINION"
    assert res_go["deepface_caught_as_no_match"] == 5


# ---------------------------------------------------------------------------
# 4. Política estricta de 1 rostro (0 -> NO_FACE, 2 -> MULTIPLE_FACES) y ONNX real
# ---------------------------------------------------------------------------


def test_strict_single_face_rejects_multiple_faces_without_silent_fallback() -> None:
    dummy_img = np.zeros((160, 160, 3), dtype=np.uint8)
    two_faces = [
        {"face": np.zeros((160, 160, 3), dtype=np.uint8), "facial_area": {"x": 10, "y": 10, "w": 50, "h": 50}},
        {"face": np.zeros((160, 160, 3), dtype=np.uint8), "facial_area": {"x": 80, "y": 10, "w": 40, "h": 40}},
    ]
    with patch("eval.runner.DeepFace.extract_faces", return_value=two_faces):
        res = extract_strict_single_face(dummy_img, detector_backend="yunet")
    assert res.status == "MULTIPLE_FACES"
    assert res.face_count == 2
    assert res.aligned_bgr is None


def test_live_onnx_no_face_embeddings_and_weight_checksums() -> None:
    """Prueba real con ONNX Runtime (sin fotos reales): imagen sintética sin rostro y dimensiones de embeddings."""
    blank_jpg = make_synthetic_jpeg(320, 240, seed=99)
    res = evaluate_pair_bytes(
        blank_jpg,
        blank_jpg,
        model_name="Facenet512",
        detector_backend="yunet",
        run_anti_spoof=False,
    )
    assert res["decision"] == "NO_FACE"
    assert res["distance"] is None
    assert res["model"] == "Facenet512"
    assert res["detector"] == "yunet"
    assert "confidence" not in res  # Nunca exponer el campo confidence de DeepFace

    # Embeddings reales ONNX CPU para los 3 modelos comercialmente aptos
    crop = np.full((160, 160, 3), 128, dtype=np.uint8)
    e_fn512 = embed_aligned_face(crop, model_name="Facenet512")
    e_ghost = embed_aligned_face(crop, model_name="GhostFaceNet")
    e_sface = embed_aligned_face(crop, model_name="SFace")
    assert len(e_fn512) == 512
    assert len(e_ghost) == 512
    assert len(e_sface) == 128
    assert cosine_distance(e_fn512, e_fn512) == pytest.approx(0.0, abs=1e-6)

    # Integridad SHA-256 de todos los pesos ONNX presentes en DEEPFACE_HOME
    check = verify_cached_weights_sha256()
    assert check["ok"] is True
    assert len(check["mismatched"]) == 0


def test_cli_runtime_profile_and_markdown_render(tmp_path: Path) -> None:
    """Verifica el CLI end-to-end en modo --runtime-profile (1 iteración, sin fotos reales)."""
    from eval.benchmark_kyc import main

    out_json = tmp_path / "profile.json"
    out_md = tmp_path / "report.md"
    rc = main(
        [
            "--runtime-profile",
            "--profile-iterations",
            "1",
            "--models",
            "GhostFaceNet",
            "--detectors",
            "yunet",
            "--output-json",
            str(out_json),
            "--output-md",
            str(out_md),
        ]
    )
    assert rc == 0
    assert out_json.is_file() and out_md.is_file()
    md_text = out_md.read_text(encoding="utf-8")
    assert "GhostFaceNet" in md_text
    assert "yunet" in md_text
    assert "PENDIENTE_MUESTRA_PERUANA_CONSENTIDA" in md_text


def test_capture_toolkit_blocks_git_repo_and_builds_manifest(tmp_path: Path) -> None:
    """Verifica que capture_toolkit bloquea rutas dentro de Git y construye manifiesto estratificado fuera de Git."""
    import csv as _csv
    from eval.benchmark_kyc import load_manifest
    from eval.capture_toolkit import build_consented_manifest, is_inside_git_repo

    # 1) Debe detectar correctamente que el repo actual está bajo Git y bloquearlo
    repo_file = Path(__file__).resolve()
    assert is_inside_git_repo(repo_file) is True
    with pytest.raises(ValueError, match="Git"):
        build_consented_manifest(repo_file, tmp_path / "blocked.csv")

    # 2) Fuera de Git (tmp_path): crea 3 sujetos sintéticos con consent_id y construye manifiesto
    assert is_inside_git_repo(tmp_path) is False
    subjects_csv = tmp_path / "subjects.csv"
    with subjects_csv.open("w", encoding="utf-8", newline="") as f:
        w = _csv.DictWriter(
            f,
            fieldnames=[
                "subject_id",
                "consent_id",
                "doc_image_path",
                "selfie_image_path",
                "document_type",
                "glasses",
                "age_band",
                "sex",
                "skin_tone",
                "quality_bucket",
                "didit_face_match_score",
                "didit_face_match_status",
            ],
        )
        w.writeheader()
        for idx in range(1, 4):
            doc_p = tmp_path / f"s{idx}_doc.jpg"
            self_p = tmp_path / f"s{idx}_self.jpg"
            doc_p.write_bytes(make_synthetic_jpeg(160, 160, seed=idx * 10))
            self_p.write_bytes(make_synthetic_jpeg(160, 160, seed=idx * 10 + 1))
            w.writerow(
                {
                    "subject_id": f"subj_{idx:03d}",
                    "consent_id": f"cns_eval_{idx:03d}",
                    "doc_image_path": str(doc_p),
                    "selfie_image_path": str(self_p),
                    "document_type": "DNI_AZUL" if idx % 2 else "DNI_ELECTRONICO",
                    "glasses": "NO",
                    "age_band": "25_39",
                    "sex": "F",
                    "skin_tone": "MEDIUM",
                    "quality_bucket": "GOOD",
                    "didit_face_match_score": "0.92",
                    "didit_face_match_status": "Approved",
                }
            )

    out_manifest = tmp_path / "manifest.csv"
    audit = build_consented_manifest(subjects_csv, out_manifest, impostors_per_subject=2)
    assert audit["file_errors"] == 0
    assert audit["genuine_pairs"] == 3
    assert audit["impostor_pairs"] == 6
    assert audit["didit_scored_pairs"] == 3
    assert audit["meets_phase1_minimum"] is False  # Honestidad: 3 < 300 genuinos
    assert any("3689" in w for w in audit["warnings"])

    loaded = load_manifest(out_manifest)
    assert len(loaded) == 9


