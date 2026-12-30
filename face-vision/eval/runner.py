"""Motor de evaluación offline en memoria para DeepFace (ONNX Runtime CPU).

Garantías de ingeniería y privacidad:
- Procesamiento 100 % en RAM (cero escritura de imágenes a disco, logs ni reportes).
- Validación estricta de tamaño (máx. 2.6 MB, alineado a dniOcr.service.ts) y magic bytes reales.
- Exigencia estricta de exactamente 1 rostro por imagen (0 -> NO_FACE, >=2 -> MULTIPLE_FACES).
- Nunca expone ni decide con el campo `confidence` de DeepFace.
- Bloqueo por defecto de modelos/detectores con pesos no comerciales.
"""

from __future__ import annotations

import hashlib
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np

# Forzar ONNX Runtime antes de importar deepface.
os.environ.setdefault("DEEPFACE_BACKEND_ENGINE", "onnx")

from deepface import DeepFace  # noqa: E402
from deepface.modules import modeling  # noqa: E402

from eval.metrics import (  # noqa: E402
    COMMERCIAL_ALLOWED_DETECTORS,
    COMMERCIAL_ALLOWED_MODELS,
    DEEPFACE_DEFAULT_COSINE_THRESHOLDS,
    MODEL_EMBEDDING_DIMS,
    NON_COMMERCIAL_OR_GREY_DETECTORS,
    NON_COMMERCIAL_OR_GREY_MODELS,
    classify_three_band,
    cosine_distance,
)

# Alineado con backend/src/services/dniOcr.service.ts (MAX_DNI_IMAGE_BYTES = 2_600_000).
MAX_IMAGE_BYTES = 2_600_000
MIN_IMAGE_BYTES = 32
EVAL_RUNNER_VERSION = "1.0.0-offline"

# Hashes SHA-256 verificados (2026-12-29) de pesos ONNX aptos comercialmente (docs/LICENCIAS_MODELOS.md).
VERIFIED_ONNX_WEIGHT_SHA256: dict[str, str] = {
    "facenet512_weights.onnx": "a7a4fbcc6af3175f5c4e91de0b92b4fa387e0e9f141efd59616337220363da33",
    "ghostfacenet_v1.onnx": "77a2c233c29bf2cc99048c50ee8fab018c8dd9db2d0d1331a595a72668bf623d",
    "face_recognition_sface_2021dec.onnx": "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    "face_detection_yunet_2023mar.onnx": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    "mtcnn_pnet.onnx": "42a5c55d6c2e68eb8ed985a1bea22eb792eaa70b0d7d4ee52e6d86c6a829142c",
    "mtcnn_rnet.onnx": "d2061ff57a3316c1d7e3aa62b8830960842c7580467b72feed0001cec7224e26",
    "mtcnn_onet.onnx": "68016fb0efd83db25080981d57c08dad50f8d451f8c2273a11307069a1721b50",
    "2.7_80x80_MiniFASNetV2.onnx": "2e0b0bdcdaf2ed0e8ceae7a8588a8b029c0f1bf2b15876eee942b68ce51bbb29",
    "4_0_0_80x80_MiniFASNetV1SE.onnx": "1e2645be6e42759714f19ee23641366cf3d86cba5f169964880894a1fc188275",
}


class ImageValidationError(ValueError):
    """Error estable de validación de imagen antes de tocar modelos."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class LicensePolicyError(ValueError):
    """Se intenta ejecutar un modelo o detector no autorizado comercialmente sin flag explícito."""


def detect_image_magic(raw: bytes) -> str | None:
    """Detecta tipo MIME real por magic bytes (ignora extensión y Content-Type)."""
    if len(raw) < 16:
        return None
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def decode_image_bytes(raw: bytes) -> tuple[np.ndarray, str, str]:
    """Valida tamaño, magic bytes y decodifica en memoria a array BGR uint8 + sha256."""
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < MIN_IMAGE_BYTES:
        raise ImageValidationError("UNSUPPORTED_FORMAT", "Imagen vacía o demasiado pequeña.")
    if len(raw) > MAX_IMAGE_BYTES:
        raise ImageValidationError(
            "IMAGE_TOO_LARGE",
            f"Imagen excede el tope de {MAX_IMAGE_BYTES} bytes ({len(raw)} bytes).",
        )
    mime = detect_image_magic(bytes(raw))
    if mime is None:
        raise ImageValidationError(
            "UNSUPPORTED_FORMAT",
            "Formato de imagen no permitido (solo JPEG, PNG o WebP verificados por magic bytes).",
        )
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.ndim != 3 or img.shape[0] < 16 or img.shape[1] < 16:
        raise ImageValidationError("CORRUPT_IMAGE", "No se pudo decodificar la imagen.")
    digest = hashlib.sha256(raw).hexdigest()
    return img, mime, digest


def assert_license_allowed(
    model_name: str,
    detector_backend: str,
    allow_non_commercial_reference: bool = False,
) -> list[str]:
    """Aplica política de licencias comerciales. Devuelve avisos si se usa referencia no comercial."""
    warnings: list[str] = []
    if model_name in NON_COMMERCIAL_OR_GREY_MODELS:
        reason = NON_COMMERCIAL_OR_GREY_MODELS[model_name]
        if not allow_non_commercial_reference:
            raise LicensePolicyError(
                f"Modelo '{model_name}' bloqueado por licencia ({reason}). "
                "Usa Facenet512, GhostFaceNet o SFace (o pasa --allow-non-commercial-reference solo para referencia offline)."
            )
        warnings.append(f"REFERENCIA NO COMERCIAL (modelo {model_name}): {reason}")
    elif model_name not in COMMERCIAL_ALLOWED_MODELS:
        raise LicensePolicyError(f"Modelo '{model_name}' no está en la lista auditada de Kuota.")

    if detector_backend in NON_COMMERCIAL_OR_GREY_DETECTORS:
        reason = NON_COMMERCIAL_OR_GREY_DETECTORS[detector_backend]
        if not allow_non_commercial_reference:
            raise LicensePolicyError(
                f"Detector '{detector_backend}' bloqueado por licencia de pesos ({reason}). "
                "Usa yunet o mtcnn (o pasa --allow-non-commercial-reference solo para referencia offline)."
            )
        warnings.append(f"REFERENCIA NO COMERCIAL (detector {detector_backend}): {reason}")
    elif detector_backend not in COMMERCIAL_ALLOWED_DETECTORS:
        raise LicensePolicyError(f"Detector '{detector_backend}' no está en la lista auditada de Kuota.")

    return warnings


def verify_cached_weights_sha256(weights_dir: Path | None = None) -> dict[str, Any]:
    """Verifica SHA-256 de todos los archivos ONNX presentes en la caché de DeepFace."""
    if weights_dir is None:
        home = Path(os.environ.get("DEEPFACE_HOME", str(Path.home())))
        weights_dir = home / ".deepface" / "weights"
    report: dict[str, Any] = {
        "weights_dir": str(weights_dir),
        "verified": [],
        "mismatched": [],
        "missing": [],
    }
    for filename, expected in sorted(VERIFIED_ONNX_WEIGHT_SHA256.items()):
        fp = weights_dir / filename
        if not fp.is_file():
            report["missing"].append(filename)
            continue
        h = hashlib.sha256()
        with fp.open("rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        actual = h.hexdigest()
        if actual == expected:
            report["verified"].append({"file": filename, "bytes": fp.stat().st_size, "sha256": actual})
        else:
            report["mismatched"].append(
                {"file": filename, "expected_sha256": expected, "actual_sha256": actual}
            )
    report["ok"] = len(report["mismatched"]) == 0
    return report


@dataclass
class FaceExtractionResult:
    status: str  # OK | NO_FACE | MULTIPLE_FACES
    face_count: int
    aligned_bgr: np.ndarray | None
    facial_area: dict[str, int] | None
    anti_spoof: dict[str, Any] | None


def extract_strict_single_face(
    img_bgr: np.ndarray,
    *,
    detector_backend: str,
    align: bool = True,
    run_anti_spoof: bool = False,
) -> FaceExtractionResult:
    """Extrae exactamente 1 rostro; rechaza 0 (NO_FACE) o >=2 (MULTIPLE_FACES) sin fallback silencioso."""
    try:
        faces = DeepFace.extract_faces(
            img_path=img_bgr,
            detector_backend=detector_backend,
            enforce_detection=True,
            align=align,
            color_face="bgr",
            normalize_face=False,
            anti_spoofing=run_anti_spoof,
        )
    except ValueError as err:
        msg = str(err).lower()
        if "face could not be detected" in msg or "extracting faces" in msg:
            return FaceExtractionResult(
                status="NO_FACE",
                face_count=0,
                aligned_bgr=None,
                facial_area=None,
                anti_spoof=None,
            )
        raise

    if not faces:
        return FaceExtractionResult(
            status="NO_FACE", face_count=0, aligned_bgr=None, facial_area=None, anti_spoof=None
        )
    if len(faces) > 1:
        return FaceExtractionResult(
            status="MULTIPLE_FACES",
            face_count=len(faces),
            aligned_bgr=None,
            facial_area=None,
            anti_spoof=None,
        )

    f0 = faces[0]
    raw_area = f0.get("facial_area") or {}
    area = {
        "x": int(raw_area.get("x", 0)),
        "y": int(raw_area.get("y", 0)),
        "w": int(raw_area.get("w", 0)),
        "h": int(raw_area.get("h", 0)),
    }
    anti_spoof = None
    if run_anti_spoof and "is_real" in f0:
        anti_spoof = {
            "is_real": bool(f0["is_real"]),
            "score": round(float(f0.get("antispoof_score", 0.0)), 6),
        }
    aligned = f0["face"]
    if aligned.dtype != np.uint8:
        aligned = np.clip(aligned * 255.0 if aligned.max() <= 1.0 else aligned, 0, 255).astype(np.uint8)
    return FaceExtractionResult(
        status="OK",
        face_count=1,
        aligned_bgr=aligned,
        facial_area=area,
        anti_spoof=anti_spoof,
    )


def embed_aligned_face(aligned_bgr: np.ndarray, *, model_name: str, normalization: str = "base") -> list[float]:
    """Obtiene el vector embedding de un rostro ya alineado y verifica su dimensión esperada."""
    reps = DeepFace.represent(
        img_path=aligned_bgr,
        model_name=model_name,
        detector_backend="skip",
        enforce_detection=False,
        align=False,
        normalization=normalization,
        anti_spoofing=False,
    )
    if not reps or "embedding" not in reps[0]:
        raise RuntimeError(f"DeepFace.represent no devolvió embedding para {model_name}.")
    emb = [float(x) for x in reps[0]["embedding"]]
    expected_dim = MODEL_EMBEDDING_DIMS.get(model_name)
    if expected_dim is not None and len(emb) != expected_dim:
        raise ValueError(
            f"Dimensión inesperada para {model_name}: esperada {expected_dim}, obtenida {len(emb)}."
        )
    return emb


def preload_models(models: list[str], detectors: list[str], include_fasnet: bool = False) -> dict[str, float]:
    """Precarga modelos ONNX y devuelve tiempos de arranque en milisegundos."""
    timings: dict[str, float] = {}
    for det in detectors:
        t0 = time.perf_counter()
        modeling.build_model(task="face_detector", model_name=det)
        timings[f"detector:{det}"] = round((time.perf_counter() - t0) * 1000.0, 2)
    for m in models:
        t0 = time.perf_counter()
        modeling.build_model(task="facial_recognition", model_name=m)
        timings[f"model:{m}"] = round((time.perf_counter() - t0) * 1000.0, 2)
    if include_fasnet:
        t0 = time.perf_counter()
        modeling.build_model(task="spoofing", model_name="Fasnet")
        timings["spoofing:Fasnet"] = round((time.perf_counter() - t0) * 1000.0, 2)
    return timings


def evaluate_pair_bytes(
    doc_bytes: bytes,
    selfie_bytes: bytes,
    *,
    model_name: str = "Facenet512",
    detector_backend: str = "yunet",
    threshold_auto: float | None = None,
    threshold_reject: float | None = None,
    run_anti_spoof: bool = False,
    allow_non_commercial_reference: bool = False,
) -> dict[str, Any]:
    """Evalúa un par (documento, selfie) en memoria y devuelve la decisión técnica reproducible."""
    t0 = time.perf_counter()
    assert_license_allowed(
        model_name, detector_backend, allow_non_commercial_reference=allow_non_commercial_reference
    )
    default_auto = DEEPFACE_DEFAULT_COSINE_THRESHOLDS.get(model_name, 0.30)
    th_auto = default_auto if threshold_auto is None else float(threshold_auto)
    th_reject = round(th_auto + 0.15, 4) if threshold_reject is None else float(threshold_reject)

    doc_img, _, doc_sha = decode_image_bytes(doc_bytes)
    selfie_img, _, selfie_sha = decode_image_bytes(selfie_bytes)

    doc_face = extract_strict_single_face(
        doc_img, detector_backend=detector_backend, align=True, run_anti_spoof=run_anti_spoof
    )
    selfie_face = extract_strict_single_face(
        selfie_img, detector_backend=detector_backend, align=True, run_anti_spoof=run_anti_spoof
    )

    anti_spoof_block = None
    if run_anti_spoof:
        anti_spoof_block = {
            "document_is_real": doc_face.anti_spoof["is_real"] if doc_face.anti_spoof else None,
            "selfie_is_real": selfie_face.anti_spoof["is_real"] if selfie_face.anti_spoof else None,
            "score": selfie_face.anti_spoof["score"] if selfie_face.anti_spoof else None,
        }

    faces_block = {
        "document": doc_face.facial_area,
        "selfie": selfie_face.facial_area,
    }

    if doc_face.status != "OK" or selfie_face.status != "OK":
        status = (
            "MULTIPLE_FACES"
            if "MULTIPLE_FACES" in (doc_face.status, selfie_face.status)
            else "NO_FACE"
        )
        return {
            "decision": status,
            "face_status": status,
            "distance": None,
            "threshold_auto": th_auto,
            "threshold_reject": th_reject,
            "model": model_name,
            "detector": detector_backend,
            "metric": "cosine",
            "service_version": EVAL_RUNNER_VERSION,
            "anti_spoof": anti_spoof_block,
            "faces": faces_block,
            "doc_image_sha256": doc_sha,
            "selfie_image_sha256": selfie_sha,
            "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 2),
        }

    assert doc_face.aligned_bgr is not None and selfie_face.aligned_bgr is not None
    emb_doc = embed_aligned_face(doc_face.aligned_bgr, model_name=model_name, normalization="base")
    emb_selfie = embed_aligned_face(selfie_face.aligned_bgr, model_name=model_name, normalization="base")
    dist = cosine_distance(emb_doc, emb_selfie)
    decision = classify_three_band(dist, th_auto, th_reject, face_status="OK")

    # Liberar referencias explícitamente (las imágenes nunca se guardan).
    del doc_img, selfie_img, doc_face, selfie_face, emb_doc, emb_selfie

    return {
        "decision": decision,
        "face_status": "OK",
        "distance": round(dist, 6),
        "threshold_auto": th_auto,
        "threshold_reject": th_reject,
        "model": model_name,
        "detector": detector_backend,
        "metric": "cosine",
        "service_version": EVAL_RUNNER_VERSION,
        "anti_spoof": anti_spoof_block,
        "faces": faces_block,
        "doc_image_sha256": doc_sha,
        "selfie_image_sha256": selfie_sha,
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 2),
    }


def evaluate_spoof_image_bytes(
    image_bytes: bytes,
    *,
    detector_backend: str = "yunet",
) -> dict[str, Any]:
    """Evalúa FasNet (MiniFASNet) sobre una imagen individual para métricas APCER/BPCER indicativas."""
    t0 = time.perf_counter()
    img, _, sha = decode_image_bytes(image_bytes)
    res = extract_strict_single_face(
        img, detector_backend=detector_backend, align=True, run_anti_spoof=True
    )
    del img
    return {
        "face_status": res.status,
        "predicted_is_real": res.anti_spoof["is_real"] if res.anti_spoof else None,
        "antispoof_score": res.anti_spoof["score"] if res.anti_spoof else None,
        "image_sha256": sha,
        "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 2),
    }
