"""Aplicación FastAPI del servicio independiente Kuota Face Vision.

Endpoints:
- POST /v1/face/verify : verificación facial 1:1 firmada con HMAC-SHA256 + Idempotency-Key.
- GET  /healthz        : liveness del proceso.
- GET  /readyz         : readiness real (200 solo con modelos ONNX cargados).
- GET  /version        : modelo, detector, versión del servicio y hash de imagen.
- GET  /metrics        : métricas Prometheus sin PII ni imágenes.
"""

from __future__ import annotations

import json
import logging
import threading
from collections import Counter
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse

from app.security import (
    IdempotencyStore,
    ServiceHttpError,
    verify_request_hmac,
)
from app.vision import (
    FaceVisionEngine,
    VisionConfig,
    payload_digest_for_idempotency,
)

# Log técnico estricto: jamás registrar cuerpos HTTP, imágenes ni base64.
logger = logging.getLogger("kuota.face_vision")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

MAX_HTTP_BODY_BYTES = 7_500_000  # 2 imágenes de hasta 2.6 MB en base64 + sobre JSON


class MetricsCollector:
    """Métricas técnicas en memoria sin datos personales."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.decisions: Counter[str] = Counter()
        self.errors: Counter[str] = Counter()
        self.latencies_ms: list[int] = []

    def record_decision(self, decision: str, elapsed_ms: int) -> None:
        with self._lock:
            self.decisions[decision] += 1
            self.latencies_ms.append(elapsed_ms)
            if len(self.latencies_ms) > 5000:
                self.latencies_ms = self.latencies_ms[-2500:]

    def record_error(self, code: str) -> None:
        with self._lock:
            self.errors[code] += 1

    def render_prometheus(self) -> str:
        with self._lock:
            lines = [
                "# HELP kuota_face_vision_decisions_total Total de verificaciones por decisión",
                "# TYPE kuota_face_vision_decisions_total counter",
            ]
            for dec, cnt in sorted(self.decisions.items()):
                lines.append(f'kuota_face_vision_decisions_total{{decision="{dec}"}} {cnt}')
            lines.extend(
                [
                    "# HELP kuota_face_vision_errors_total Total de errores por código estable",
                    "# TYPE kuota_face_vision_errors_total counter",
                ]
            )
            for code, cnt in sorted(self.errors.items()):
                lines.append(f'kuota_face_vision_errors_total{{code="{code}"}} {cnt}')
            if self.latencies_ms:
                s = sorted(self.latencies_ms)
                p50 = s[int(0.50 * (len(s) - 1))]
                p95 = s[int(0.95 * (len(s) - 1))]
                lines.extend(
                    [
                        "# HELP kuota_face_vision_latency_ms Percentiles de latencia en ms",
                        "# TYPE kuota_face_vision_latency_ms gauge",
                        f'kuota_face_vision_latency_ms{{quantile="0.50"}} {p50}',
                        f'kuota_face_vision_latency_ms{{quantile="0.95"}} {p95}',
                    ]
                )
            return "\n".join(lines) + "\n"


def create_app(cfg: VisionConfig | None = None, engine: FaceVisionEngine | None = None) -> FastAPI:
    active_cfg = cfg or VisionConfig.from_env()
    active_engine = engine or FaceVisionEngine(active_cfg)
    idem_store = IdempotencyStore()
    metrics = MetricsCollector()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if active_cfg.preload_on_startup and not active_engine.ready:
            logger.info(
                "Precargando modelos ONNX model=%s detector=%s anti_spoof=%s",
                active_cfg.model,
                active_cfg.detector,
                active_cfg.run_anti_spoof,
            )
            active_engine.preload()
        yield
        active_engine.shutdown()

    app = FastAPI(
        title="Kuota Face Vision",
        version=active_cfg.service_version,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    app.state.engine = active_engine
    app.state.idem_store = idem_store
    app.state.metrics = metrics

    @app.exception_handler(ServiceHttpError)
    async def handle_service_error(_req: Request, exc: ServiceHttpError) -> JSONResponse:
        metrics.record_error(exc.code)
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": {"code": exc.code, "message": exc.message}},
        )

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"ok": True, "service": "kuota-face-vision"}

    @app.get("/readyz")
    async def readyz() -> JSONResponse:
        if not active_engine.ready:
            return JSONResponse(
                status_code=503,
                content={"ready": False, "error": {"code": "MODELS_NOT_LOADED", "message": "Modelos cargando."}},
            )
        return JSONResponse(status_code=200, content={"ready": True, "model": active_cfg.model, "detector": active_cfg.detector})

    @app.get("/version")
    async def version() -> dict[str, Any]:
        return active_engine.version_info()

    @app.get("/metrics")
    async def prometheus_metrics() -> PlainTextResponse:
        return PlainTextResponse(metrics.render_prometheus(), media_type="text/plain; version=0.0.4")

    @app.post("/v1/face/verify")
    async def verify_face(request: Request) -> JSONResponse:
        if not active_engine.ready:
            raise ServiceHttpError(503, "MODELS_NOT_LOADED", "El motor de visión aún no termina de cargar.")

        raw_body = await request.body()
        if len(raw_body) > MAX_HTTP_BODY_BYTES:
            raise ServiceHttpError(413, "IMAGE_TOO_LARGE", "El cuerpo de la solicitud excede el límite permitido.")
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except Exception as err:
            raise ServiceHttpError(400, "INVALID_JSON", "El cuerpo debe ser JSON UTF-8 válido.") from err
        if not isinstance(body, dict):
            raise ServiceHttpError(400, "INVALID_JSON", "Se esperaba un objeto JSON.")

        # 1. Autenticación obligatoria HMAC-SHA256 sobre JSON canónico + timestamp (±300 s).
        verify_request_hmac(
            secret=active_cfg.hmac_secret,
            timestamp_header=request.headers.get("x-timestamp"),
            signature_header=request.headers.get("x-signature-v2") or request.headers.get("x-signature"),
            parsed_body=body,
        )

        # 2. Validación de contrato mínimo (sin PII: request_id opaco, 2 imágenes, reference).
        request_id = body.get("request_id")
        if not isinstance(request_id, str) or not (4 <= len(request_id.strip()) <= 128):
            raise ServiceHttpError(422, "REQUEST_ID_INVALID", "request_id opaco obligatorio (4..128 caracteres).")
        request_id = request_id.strip()

        reference = body.get("reference")
        if reference not in ("DNI_CARD", "RENIEC_PHOTO"):
            raise ServiceHttpError(422, "REFERENCE_INVALID", "reference debe ser DNI_CARD o RENIEC_PHOTO.")

        doc_b64 = body.get("document_image")
        selfie_b64 = body.get("selfie_image")
        if not isinstance(doc_b64, str) or not isinstance(selfie_b64, str):
            raise ServiceHttpError(422, "UNSUPPORTED_FORMAT", "document_image y selfie_image son obligatorios.")

        # 3. Idempotencia: verifica tanto Idempotency-Key (si viene) como request_id (409 si cambia el payload).
        idem_header = (request.headers.get("idempotency-key") or "").strip()
        idem_keys = list(dict.fromkeys([k for k in (idem_header, f"req:{request_id}") if k]))
        payload_hash = payload_digest_for_idempotency(body)

        for key in idem_keys:
            cached = idem_store.lookup(key, payload_hash)
            if cached is not None:
                return JSONResponse(status_code=200, content=cached, headers={"Idempotent-Replayed": "true"})

        # 4. Inferencia en memoria con timeout interno acotado.
        result = await active_engine.verify(
            document_b64=doc_b64,
            selfie_b64=selfie_b64,
            model=body.get("model"),
            detector=body.get("detector"),
        )
        metrics.record_decision(result["decision"], int(result.get("elapsed_ms", 0)))
        logger.info(
            "verify request_id=%s ref=%s decision=%s model=%s detector=%s elapsed_ms=%s",
            request_id,
            reference,
            result["decision"],
            result["model"],
            result["detector"],
            result["elapsed_ms"],
        )

        for key in idem_keys:
            idem_store.save(key, payload_hash, result)

        return JSONResponse(status_code=200, content=result)

    return app


app = create_app()
