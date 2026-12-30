"""Pruebas unitarias, de seguridad y de contrato del servicio HTTP Kuota Face Vision.

Cubre todos los requisitos de la sección 15:
- Sin firma HMAC -> 401
- Timestamp viejo (> ±300 s) -> 401
- request_id / Idempotency-Key repetido mismo payload -> 200 idempotente (sin reprocesar)
- request_id repetido con distinto payload -> 409 IDEMPOTENCY_CONFLICT
- Imagen sin rostro -> NO_FACE
- Dos rostros -> MULTIPLE_FACES
- Imagen corrupta -> 422 CORRUPT_IMAGE
- Imagen sobredimensionada (> 2.6 MB) -> 413 IMAGE_TOO_LARGE
- Formato falso (magic bytes inválidos) -> 422 UNSUPPORTED_FORMAT
- Timeout interno del motor -> 200 INCONCLUSIVE (nunca APPROVED)
- Bloqueo de modelos/detectores no comerciales (VGG-Face, Buffalo_L, retinaface) -> 422
- /healthz, /readyz (503 antes de cargar, 200 cargado), /version, /metrics sin PII
"""

from __future__ import annotations

import base64
import os
import sys
import time
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

FACE_VISION_DIR = Path(__file__).resolve().parents[1]
if str(FACE_VISION_DIR) not in sys.path:
    sys.path.insert(0, str(FACE_VISION_DIR))

os.environ.setdefault("DEEPFACE_BACKEND_ENGINE", "onnx")

from app.main import create_app  # noqa: E402
from app.security import MAX_IMAGE_BYTES, sign_canonical_payload  # noqa: E402
from app.vision import FaceVisionEngine, VisionConfig  # noqa: E402

TEST_SECRET = "test-face-vision-hmac-secret-32chars-minimum!"


def make_jpeg_b64(w: int = 240, h: int = 240, seed: int = 1) -> str:
    rng = np.random.default_rng(seed)
    img = rng.integers(30, 225, size=(h, w, 3), dtype=np.uint8)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    return base64.b64encode(buf.tobytes()).decode("ascii")


def make_test_cfg(timeout_ms: int = 8000, preload: bool = False) -> VisionConfig:
    return VisionConfig(
        model="Facenet512",
        detector="yunet",
        threshold_auto=0.30,
        threshold_reject=0.45,
        internal_timeout_ms=timeout_ms,
        run_anti_spoof=False,
        service_version="1.0.0-test",
        image_sha="sha-test-001",
        hmac_secret=TEST_SECRET,
        preload_on_startup=preload,
        max_workers=1,
    )


def signed_headers(body: dict, *, ts: int | None = None, idem_key: str | None = None) -> dict[str, str]:
    now = int(time.time()) if ts is None else ts
    sig = sign_canonical_payload(TEST_SECRET, now, body)
    headers = {
        "X-Timestamp": str(now),
        "X-Signature-V2": sig,
    }
    if idem_key:
        headers["Idempotency-Key"] = idem_key
    return headers


def test_health_ready_version_and_metrics_endpoints() -> None:
    cfg = make_test_cfg(preload=False)
    engine = FaceVisionEngine(cfg)
    app = create_app(cfg=cfg, engine=engine)
    client = TestClient(app)

    assert client.get("/healthz").status_code == 200
    # Antes de precargar modelos, /readyz debe devolver 503
    assert client.get("/readyz").status_code == 503
    assert client.get("/version").json()["model"] == "Facenet512"

    engine.ready = True
    r_ready = client.get("/readyz")
    assert r_ready.status_code == 200
    assert r_ready.json()["ready"] is True

    m = client.get("/metrics")
    assert m.status_code == 200
    assert "kuota_face_vision_decisions_total" in m.text


def test_security_hmac_and_timestamp_window() -> None:
    cfg = make_test_cfg(preload=False)
    engine = FaceVisionEngine(cfg)
    engine.ready = True
    client = TestClient(create_app(cfg=cfg, engine=engine))

    payload = {
        "request_id": "req_sec_001",
        "reference": "DNI_CARD",
        "document_image": make_jpeg_b64(seed=1),
        "selfie_image": make_jpeg_b64(seed=2),
    }

    # Sin firma -> 401
    r_nosig = client.post("/v1/face/verify", json=payload)
    assert r_nosig.status_code == 401
    assert r_nosig.json()["error"]["code"] == "INVALID_SIGNATURE"

    # Firma alterada -> 401
    bad_hdr = signed_headers(payload)
    bad_hdr["X-Signature-V2"] = "0" * 64
    r_badsig = client.post("/v1/face/verify", json=payload, headers=bad_hdr)
    assert r_badsig.status_code == 401

    # Timestamp viejo (> 300 s) -> 401
    old_ts = int(time.time()) - 400
    r_old = client.post("/v1/face/verify", json=payload, headers=signed_headers(payload, ts=old_ts))
    assert r_old.status_code == 401
    assert r_old.json()["error"]["code"] == "TIMESTAMP_OUT_OF_WINDOW"


def test_image_validation_corrupt_oversized_and_fake_magic_bytes() -> None:
    cfg = make_test_cfg(preload=False)
    engine = FaceVisionEngine(cfg)
    engine.ready = True
    client = TestClient(create_app(cfg=cfg, engine=engine))

    # Formato falso (texto HTML en base64) -> 422 UNSUPPORTED_FORMAT
    fake_b64 = base64.b64encode(b"<html>fake jpeg image payload</html>").decode("ascii")
    p_fake = {
        "request_id": "req_fake_001",
        "reference": "DNI_CARD",
        "document_image": fake_b64,
        "selfie_image": make_jpeg_b64(seed=3),
    }
    r_fake = client.post("/v1/face/verify", json=p_fake, headers=signed_headers(p_fake))
    assert r_fake.status_code == 422
    assert r_fake.json()["error"]["code"] == "UNSUPPORTED_FORMAT"

    # Cabecera JPEG con cuerpo corrupto -> 422 CORRUPT_IMAGE
    corrupt_b64 = base64.b64encode(b"\xff\xd8\xff" + b"\x01\x02\x03" * 20).decode("ascii")
    p_corrupt = {
        "request_id": "req_corrupt_001",
        "reference": "DNI_CARD",
        "document_image": corrupt_b64,
        "selfie_image": make_jpeg_b64(seed=4),
    }
    r_corrupt = client.post("/v1/face/verify", json=p_corrupt, headers=signed_headers(p_corrupt))
    assert r_corrupt.status_code == 422
    assert r_corrupt.json()["error"]["code"] == "CORRUPT_IMAGE"

    # Imagen sobredimensionada (> 2.6 MB) -> 413 IMAGE_TOO_LARGE
    huge_b64 = base64.b64encode(b"\xff\xd8\xff" + b"\x00" * (MAX_IMAGE_BYTES + 128)).decode("ascii")
    p_huge = {
        "request_id": "req_huge_001",
        "reference": "DNI_CARD",
        "document_image": huge_b64,
        "selfie_image": make_jpeg_b64(seed=5),
    }
    r_huge = client.post("/v1/face/verify", json=p_huge, headers=signed_headers(p_huge))
    assert r_huge.status_code == 413
    assert r_huge.json()["error"]["code"] == "IMAGE_TOO_LARGE"


def test_no_face_multiple_faces_idempotency_and_409_conflict() -> None:
    cfg = make_test_cfg(preload=False)
    engine = FaceVisionEngine(cfg)
    engine.preload()
    client = TestClient(create_app(cfg=cfg, engine=engine))

    # 1) Imagen sintética real sin rostro -> NO_FACE + idempotencia 200 replay + 409 en payload distinto
    p_noface = {
        "request_id": "req_idem_001",
        "reference": "DNI_CARD",
        "document_image": make_jpeg_b64(seed=10),
        "selfie_image": make_jpeg_b64(seed=11),
    }
    hdr = signed_headers(p_noface, idem_key="idem_key_001")
    r1 = client.post("/v1/face/verify", json=p_noface, headers=hdr)
    assert r1.status_code == 200
    body1 = r1.json()
    assert body1["decision"] == "NO_FACE"
    assert body1["distance"] is None
    assert body1["model"] == "Facenet512"
    assert body1["detector"] == "yunet"
    assert body1["metric"] == "cosine"
    assert "confidence" not in body1
    assert "document_image" not in body1 and "embedding" not in body1

    # Reintento idempotente: no reprocesa y marca Idempotent-Replayed: true
    r2 = client.post("/v1/face/verify", json=p_noface, headers=hdr)
    assert r2.status_code == 200
    assert r2.headers.get("idempotent-replayed") == "true"
    assert r2.json() == body1

    # Mismo request_id con distinto payload -> 409 IDEMPOTENCY_CONFLICT
    p_conflict = {**p_noface, "selfie_image": make_jpeg_b64(seed=12)}
    r_conflict = client.post("/v1/face/verify", json=p_conflict, headers=signed_headers(p_conflict))
    assert r_conflict.status_code == 409
    assert r_conflict.json()["error"]["code"] == "IDEMPOTENCY_CONFLICT"

    # 2) Dos rostros en una imagen -> MULTIPLE_FACES (nunca elegir el más grande en silencio)
    two_faces = [
        {"face": np.zeros((160, 160, 3), dtype=np.uint8), "facial_area": {"x": 10, "y": 10, "w": 50, "h": 50}},
        {"face": np.zeros((160, 160, 3), dtype=np.uint8), "facial_area": {"x": 80, "y": 10, "w": 40, "h": 40}},
    ]
    p_multi = {
        "request_id": "req_multi_001",
        "reference": "DNI_CARD",
        "document_image": make_jpeg_b64(seed=20),
        "selfie_image": make_jpeg_b64(seed=21),
    }
    with patch("app.vision.DeepFace.extract_faces", return_value=two_faces):
        r_multi = client.post("/v1/face/verify", json=p_multi, headers=signed_headers(p_multi))
    assert r_multi.status_code == 200
    assert r_multi.json()["decision"] == "MULTIPLE_FACES"
    assert r_multi.json()["distance"] is None


def test_internal_timeout_returns_inconclusive_never_match() -> None:
    cfg = make_test_cfg(timeout_ms=500, preload=False)
    engine = FaceVisionEngine(cfg)
    engine.ready = True
    client = TestClient(create_app(cfg=cfg, engine=engine))

    def slow_sync(**_kwargs):
        time.sleep(0.8)
        return {"decision": "MATCH"}

    payload = {
        "request_id": "req_timeout_001",
        "reference": "RENIEC_PHOTO",
        "document_image": make_jpeg_b64(seed=30),
        "selfie_image": make_jpeg_b64(seed=31),
    }
    with patch.object(engine, "_verify_sync", side_effect=slow_sync):
        r = client.post("/v1/face/verify", json=payload, headers=signed_headers(payload))
    assert r.status_code == 200
    body = r.json()
    assert body["decision"] == "INCONCLUSIVE"
    assert body["error_code"] == "TIMEOUT"
    assert body["distance"] is None


def test_blocks_non_commercial_model_or_detector_in_request() -> None:
    cfg = make_test_cfg(preload=False)
    engine = FaceVisionEngine(cfg)
    engine.ready = True
    client = TestClient(create_app(cfg=cfg, engine=engine))

    for override, expected_code in [
        ({"model": "VGG-Face"}, "UNSUPPORTED_MODEL"),
        ({"model": "Buffalo_L"}, "UNSUPPORTED_MODEL"),
        ({"detector": "retinaface"}, "UNSUPPORTED_DETECTOR"),
    ]:
        payload = {
            "request_id": f"req_lic_{expected_code}_{list(override.values())[0]}",
            "reference": "DNI_CARD",
            "document_image": make_jpeg_b64(seed=40),
            "selfie_image": make_jpeg_b64(seed=41),
            **override,
        }
        r = client.post("/v1/face/verify", json=payload, headers=signed_headers(payload))
        assert r.status_code == 422
        assert r.json()["error"]["code"] == expected_code


def test_canonical_hmac_interop_vector_and_baked_weights_check() -> None:
    """Verifica vector exacto interoperable Python <-> Rust <-> Node y SHA-256 de pesos."""
    import hashlib
    import hmac as hmac_mod
    from app.vision import verify_baked_weights_sha256

    payload = {"b": "hello", "a": 1}
    sig = sign_canonical_payload("test-secret-key", 1700000000, payload)
    expected = hmac_mod.new(b"test-secret-key", b'1700000000.{"a":1,"b":"hello"}', hashlib.sha256).hexdigest()
    assert sig == expected

    rep = verify_baked_weights_sha256()
    assert rep["ok"] is True
    assert len(rep["mismatched"]) == 0

