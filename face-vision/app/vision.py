"""Motor de visión facial ONNX para el servicio HTTP Kuota Face Vision.

- Cero escritura en disco, cero salida a internet en runtime, cero persistencia.
- Política de licencias estricta: solo modelos/detectores comercialmente aptos.
- Exige exactamente 1 rostro por imagen (`NO_FACE` / `MULTIPLE_FACES`).
- Separa distancia coseno cruda de la política de 3 bandas (`MATCH`, `GRAY_ZONE`, `NO_MATCH`).
- Nunca devuelve imágenes, recortes, embeddings ni el campo `confidence`.
"""

from __future__ import annotations

import asyncio
import hashlib
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

os.environ.setdefault("DEEPFACE_BACKEND_ENGINE", "onnx")

import deepface  # noqa: E402
import onnxruntime as ort  # noqa: E402
from deepface import DeepFace  # noqa: E402
from deepface.modules import modeling  # noqa: E402

from app.security import ServiceHttpError, decode_base64_image_in_memory  # noqa: E402

# Únicos modelos y detectores autorizados comercialmente en producción (docs/LICENCIAS_MODELOS.md).
ALLOWED_MODELS: dict[str, int] = {
    "Facenet512": 512,
    "Facenet": 128,
    "GhostFaceNet": 512,
    "SFace": 128,
}
ALLOWED_DETECTORS: frozenset[str] = frozenset({"yunet", "mtcnn", "centerface", "ssd", "opencv"})
DEFAULT_COSINE_THRESHOLDS: dict[str, float] = {
    "Facenet512": 0.30,
    "Facenet": 0.40,
    "GhostFaceNet": 0.65,
    "SFace": 0.593,
}

# Hashes SHA-256 verificados (docs/LICENCIAS_MODELOS.md) para validar pesos horneados en build.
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


def verify_baked_weights_sha256(weights_dir: Path | None = None) -> dict[str, Any]:
    """Verifica SHA-256 de los archivos ONNX horneados en DEEPFACE_HOME."""
    if weights_dir is None:
        home = Path(os.environ.get("DEEPFACE_HOME", str(Path.home())))
        weights_dir = home / ".deepface" / "weights"
    verified: list[str] = []
    mismatched: list[dict[str, str]] = []
    for filename, expected in sorted(VERIFIED_ONNX_WEIGHT_SHA256.items()):
        fp = weights_dir / filename
        if not fp.is_file():
            continue
        h = hashlib.sha256()
        with fp.open("rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        actual = h.hexdigest()
        if actual == expected:
            verified.append(filename)
        else:
            mismatched.append({"file": filename, "expected": expected, "actual": actual})
    return {"ok": len(mismatched) == 0, "verified": verified, "mismatched": mismatched}


@dataclass(frozen=True)
class VisionConfig:
    model: str
    detector: str
    threshold_auto: float
    threshold_reject: float
    internal_timeout_ms: int
    run_anti_spoof: bool
    service_version: str
    image_sha: str
    hmac_secret: str
    preload_on_startup: bool
    max_workers: int

    @classmethod
    def from_env(cls) -> "VisionConfig":
        model = os.environ.get("FACE_MATCH_MODEL", "Facenet512").strip() or "Facenet512"
        detector = os.environ.get("FACE_MATCH_DETECTOR", "yunet").strip().lower() or "yunet"
        if model not in ALLOWED_MODELS:
            raise ValueError(f"FACE_MATCH_MODEL no permitido comercialmente: {model}")
        if detector not in ALLOWED_DETECTORS:
            raise ValueError(f"FACE_MATCH_DETECTOR no permitido comercialmente: {detector}")

        default_auto = DEFAULT_COSINE_THRESHOLDS[model]
        th_auto = float(os.environ.get("FACE_AUTO_THRESHOLD", str(default_auto)))
        th_reject = float(os.environ.get("FACE_REJECT_THRESHOLD", str(round(default_auto + 0.15, 4))))
        if th_auto >= th_reject:
            raise ValueError(f"FACE_AUTO_THRESHOLD ({th_auto}) debe ser menor que FACE_REJECT_THRESHOLD ({th_reject}).")

        timeout_ms = max(500, min(15_000, int(os.environ.get("FACE_INTERNAL_TIMEOUT_MS", "8000"))))
        run_anti_spoof = os.environ.get("FACE_RUN_ANTI_SPOOF", "1").strip() not in ("0", "false", "False")
        service_version = os.environ.get("FACE_SERVICE_VERSION", "1.0.0").strip() or "1.0.0"
        image_sha = os.environ.get("FACE_IMAGE_SHA", "local").strip() or "local"
        hmac_secret = os.environ.get("FACE_VISION_HMAC_SECRET", "").strip()
        preload = os.environ.get("FACE_PRELOAD_MODELS", "1").strip() not in ("0", "false", "False")
        max_workers = max(1, min(4, int(os.environ.get("FACE_WORKERS", "2"))))

        return cls(
            model=model,
            detector=detector,
            threshold_auto=th_auto,
            threshold_reject=th_reject,
            internal_timeout_ms=timeout_ms,
            run_anti_spoof=run_anti_spoof,
            service_version=service_version,
            image_sha=image_sha,
            hmac_secret=hmac_secret,
            preload_on_startup=preload,
            max_workers=max_workers,
        )


def _cosine_distance(a: list[float], b: list[float]) -> float:
    va = np.asarray(a, dtype=np.float64)
    vb = np.asarray(b, dtype=np.float64)
    if va.shape != vb.shape or va.ndim != 1:
        raise ValueError("Dimensiones de embedding incompatibles.")
    na = float(np.linalg.norm(va))
    nb = float(np.linalg.norm(vb))
    if na == 0.0 or nb == 0.0:
        raise ValueError("Embedding con norma cero.")
    sim = max(-1.0, min(1.0, float(np.dot(va, vb) / (na * nb))))
    return 1.0 - sim


def _policy_decision(distance: float, th_auto: float, th_reject: float) -> str:
    if not math.isfinite(distance) or distance < 0.0:
        return "INCONCLUSIVE"
    if distance <= th_auto:
        return "MATCH"
    if distance >= th_reject:
        return "NO_MATCH"
    return "GRAY_ZONE"


def _extract_one_face(img_bgr: np.ndarray, detector: str, run_anti_spoof: bool) -> dict[str, Any]:
    try:
        faces = DeepFace.extract_faces(
            img_path=img_bgr,
            detector_backend=detector,
            enforce_detection=True,
            align=True,
            color_face="bgr",
            normalize_face=False,
            anti_spoofing=run_anti_spoof,
        )
    except ValueError as err:
        msg = str(err).lower()
        if "face could not be detected" in msg or "extracting faces" in msg:
            return {"status": "NO_FACE", "face": None, "area": None, "anti_spoof": None}
        raise

    if not faces:
        return {"status": "NO_FACE", "face": None, "area": None, "anti_spoof": None}
    if len(faces) > 1:
        return {"status": "MULTIPLE_FACES", "face": None, "area": None, "anti_spoof": None}

    f0 = faces[0]
    raw_area = f0.get("facial_area") or {}
    area = {
        "x": int(raw_area.get("x", 0)),
        "y": int(raw_area.get("y", 0)),
        "w": int(raw_area.get("w", 0)),
        "h": int(raw_area.get("h", 0)),
    }
    spoof = None
    if run_anti_spoof and "is_real" in f0:
        spoof = {
            "is_real": bool(f0["is_real"]),
            "score": round(float(f0.get("antispoof_score", 0.0)), 4),
        }
    aligned = f0["face"]
    if aligned.dtype != np.uint8:
        aligned = np.clip(aligned * 255.0 if aligned.max() <= 1.0 else aligned, 0, 255).astype(np.uint8)
    return {"status": "OK", "face": aligned, "area": area, "anti_spoof": spoof}


def _represent_face(aligned_bgr: np.ndarray, model: str) -> list[float]:
    reps = DeepFace.represent(
        img_path=aligned_bgr,
        model_name=model,
        detector_backend="skip",
        enforce_detection=False,
        align=False,
        normalization="base",
        anti_spoofing=False,
    )
    emb = [float(x) for x in reps[0]["embedding"]]
    expected = ALLOWED_MODELS[model]
    if len(emb) != expected:
        raise ValueError(f"Dimensión inesperada para {model}: {len(emb)} != {expected}")
    return emb


class FaceVisionEngine:
    """Motor sin estado con precarga de modelos y ejecución acotada con timeout interno."""

    def __init__(self, cfg: VisionConfig) -> None:
        self.cfg = cfg
        self.ready = False
        self._executor = ThreadPoolExecutor(max_workers=cfg.max_workers, thread_name_prefix="face-onnx")

    def preload(self) -> None:
        modeling.build_model(task="face_detector", model_name=self.cfg.detector)
        modeling.build_model(task="facial_recognition", model_name=self.cfg.model)
        if self.cfg.run_anti_spoof:
            modeling.build_model(task="spoofing", model_name="Fasnet")
        self.ready = True

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)

    def _verify_sync(
        self,
        *,
        document_b64: str,
        selfie_b64: str,
        model: str,
        detector: str,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        doc_img, _, doc_sha = decode_base64_image_in_memory(document_b64, "document_image")
        selfie_img, _, selfie_sha = decode_base64_image_in_memory(selfie_b64, "selfie_image")

        doc_res = _extract_one_face(doc_img, detector, self.cfg.run_anti_spoof)
        selfie_res = _extract_one_face(selfie_img, detector, self.cfg.run_anti_spoof)

        anti_spoof = None
        if self.cfg.run_anti_spoof:
            anti_spoof = {
                "document_is_real": doc_res["anti_spoof"]["is_real"] if doc_res["anti_spoof"] else None,
                "selfie_is_real": selfie_res["anti_spoof"]["is_real"] if selfie_res["anti_spoof"] else None,
                "score": selfie_res["anti_spoof"]["score"] if selfie_res["anti_spoof"] else None,
            }
        faces = {
            "document": doc_res["area"],
            "selfie": selfie_res["area"],
        }

        if doc_res["status"] != "OK" or selfie_res["status"] != "OK":
            decision = (
                "MULTIPLE_FACES"
                if "MULTIPLE_FACES" in (doc_res["status"], selfie_res["status"])
                else "NO_FACE"
            )
            error_code = "MULTIPLE_FACES" if decision == "MULTIPLE_FACES" else "FACE_NO_DETECTED"
            del doc_img, selfie_img
            return {
                "decision": decision,
                "distance": None,
                "threshold_auto": self.cfg.threshold_auto,
                "threshold_reject": self.cfg.threshold_reject,
                "model": model,
                "detector": detector,
                "metric": "cosine",
                "service_version": self.cfg.service_version,
                "anti_spoof": anti_spoof,
                "faces": faces,
                "doc_image_sha256": doc_sha,
                "selfie_image_sha256": selfie_sha,
                "error_code": error_code,
                "elapsed_ms": int(round((time.perf_counter() - t0) * 1000)),
            }

        emb_doc = _represent_face(doc_res["face"], model)
        emb_selfie = _represent_face(selfie_res["face"], model)
        dist = _cosine_distance(emb_doc, emb_selfie)
        decision = _policy_decision(dist, self.cfg.threshold_auto, self.cfg.threshold_reject)

        # Liberar explícitamente imágenes y embeddings en RAM.
        del doc_img, selfie_img, doc_res, selfie_res, emb_doc, emb_selfie

        return {
            "decision": decision,
            "distance": round(dist, 6),
            "threshold_auto": self.cfg.threshold_auto,
            "threshold_reject": self.cfg.threshold_reject,
            "model": model,
            "detector": detector,
            "metric": "cosine",
            "service_version": self.cfg.service_version,
            "anti_spoof": anti_spoof,
            "faces": faces,
            "doc_image_sha256": doc_sha,
            "selfie_image_sha256": selfie_sha,
            "elapsed_ms": int(round((time.perf_counter() - t0) * 1000)),
        }

    async def verify(
        self,
        *,
        document_b64: str,
        selfie_b64: str,
        model: str | None = None,
        detector: str | None = None,
    ) -> dict[str, Any]:
        chosen_model = (model or self.cfg.model).strip()
        chosen_detector = (detector or self.cfg.detector).strip().lower()
        if chosen_model not in ALLOWED_MODELS:
            raise ServiceHttpError(
                422,
                "UNSUPPORTED_MODEL",
                f"Modelo '{chosen_model}' no autorizado comercialmente.",
            )
        if chosen_detector not in ALLOWED_DETECTORS:
            raise ServiceHttpError(
                422,
                "UNSUPPORTED_DETECTOR",
                f"Detector '{chosen_detector}' no autorizado comercialmente.",
            )

        t0 = time.perf_counter()
        loop = asyncio.get_running_loop()
        try:
            return await asyncio.wait_for(
                loop.run_in_executor(
                    self._executor,
                    lambda: self._verify_sync(
                        document_b64=document_b64,
                        selfie_b64=selfie_b64,
                        model=chosen_model,
                        detector=chosen_detector,
                    ),
                ),
                timeout=self.cfg.internal_timeout_ms / 1000.0,
            )
        except asyncio.TimeoutError:
            return {
                "decision": "INCONCLUSIVE",
                "distance": None,
                "threshold_auto": self.cfg.threshold_auto,
                "threshold_reject": self.cfg.threshold_reject,
                "model": chosen_model,
                "detector": chosen_detector,
                "metric": "cosine",
                "service_version": self.cfg.service_version,
                "anti_spoof": None,
                "faces": {"document": None, "selfie": None},
                "error_code": "TIMEOUT",
                "elapsed_ms": int(round((time.perf_counter() - t0) * 1000)),
            }

    def version_info(self) -> dict[str, Any]:
        return {
            "service_version": self.cfg.service_version,
            "image_sha": self.cfg.image_sha,
            "deepface_version": deepface.__version__,
            "onnxruntime_version": ort.__version__,
            "model": self.cfg.model,
            "detector": self.cfg.detector,
            "metric": "cosine",
            "ready": self.ready,
        }


def payload_digest_for_idempotency(parsed_body: dict[str, Any]) -> str:
    """Hash SHA-256 estable del payload de verificación (nunca guarda imágenes)."""
    h = hashlib.sha256()
    for k in ("request_id", "reference", "model", "detector", "document_image", "selfie_image"):
        v = parsed_body.get(k)
        h.update(f"{k}:{'' if v is None else v}\n".encode("utf-8"))
    return h.hexdigest()
