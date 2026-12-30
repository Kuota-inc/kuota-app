"""Seguridad del canal servicio-a-servicio, idempotencia en RAM y decodificación segura.

- Firma HMAC-SHA256 sobre `{timestamp}.{canonical_json(body)}` con ventana ±300 s.
- Comparación en tiempo constante (`hmac.compare_digest`).
- Idempotencia en memoria (TTL 15 min, acotada): mismo key + mismo payload -> replay 200;
  mismo key / request_id + distinto payload -> 409 IDEMPOTENCY_CONFLICT.
- Validación de tamaño (<= 2.6 MB por imagen) y magic bytes reales (JPEG/PNG/WebP).
- Cero escritura a disco, cero imágenes en caché ni en logs.
"""

from __future__ import annotations

import base64
import hashlib
import hmac as hmac_mod
import json
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np

MAX_IMAGE_BYTES = 2_600_000  # Alineado con backend/src/services/dniOcr.service.ts
MIN_IMAGE_BYTES = 32
TIMESTAMP_TOLERANCE_SEC = 300
IDEMPOTENCY_TTL_SEC = 900
IDEMPOTENCY_MAX_ENTRIES = 2000

_DATA_URL_PREFIX = re.compile(r"^data:image/[a-z0-9+.-]+;base64,", re.IGNORECASE)
_BASE64_CLEAN = re.compile(r"^[A-Za-z0-9+/=]+$")


class ServiceHttpError(Exception):
    """Error HTTP con código estable (sin exponer detalles sensibles ni imágenes)."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def canonical_json(value: Any) -> str:
    """JSON compacto con claves ordenadas, interoperable byte a byte con Node (`crypto.ts`) y Rust (`kuota-crypto`)."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items(), key=lambda kv: str(kv[0]))
        return "{" + ",".join(
            f"{json.dumps(str(k), ensure_ascii=False)}:{canonical_json(v)}" for k, v in items
        ) + "}"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def sign_canonical_payload(secret: str, timestamp: int | str, payload: Any) -> str:
    """Genera firma HMAC-SHA256 hex sobre `{timestamp}.{canonical_json(payload)}`."""
    message = f"{timestamp}.{canonical_json(payload)}".encode("utf-8")
    return hmac_mod.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def verify_request_hmac(
    *,
    secret: str,
    timestamp_header: str | None,
    signature_header: str | None,
    parsed_body: Any,
    now_epoch: float | None = None,
) -> None:
    """Valida firma HMAC-SHA256 y ventana temporal ±300 s; lanza 401 si falla."""
    if not secret or len(secret) < 16:
        raise ServiceHttpError(503, "SERVICE_MISCONFIGURED", "Secreto HMAC del servicio no configurado.")
    if not timestamp_header or not signature_header:
        raise ServiceHttpError(401, "INVALID_SIGNATURE", "Falta firma HMAC o marca de tiempo.")
    try:
        ts = int(timestamp_header.strip())
    except ValueError as err:
        raise ServiceHttpError(401, "INVALID_TIMESTAMP", "Marca de tiempo inválida.") from err

    now = time.time() if now_epoch is None else now_epoch
    if abs(now - ts) > TIMESTAMP_TOLERANCE_SEC:
        raise ServiceHttpError(401, "TIMESTAMP_OUT_OF_WINDOW", "Solicitud fuera de la ventana temporal (±300 s).")

    expected = sign_canonical_payload(secret, ts, parsed_body)
    provided = signature_header.strip().lower()
    if not hmac_mod.compare_digest(provided, expected):
        raise ServiceHttpError(401, "INVALID_SIGNATURE", "Firma HMAC inválida.")


def detect_image_magic(raw: bytes) -> str | None:
    """Detecta formato real de imagen por magic bytes (JPEG, PNG o WebP)."""
    if len(raw) < 16:
        return None
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def decode_base64_image_in_memory(raw_b64: Any, field_name: str) -> tuple[np.ndarray, str, str]:
    """Valida base64, tamaño (<= 2.6 MB), magic bytes y decodifica a BGR uint8 en RAM."""
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise ServiceHttpError(422, "UNSUPPORTED_FORMAT", f"Imagen requerida inválida ({field_name}).")
    cleaned = re.sub(r"\s+", "", _DATA_URL_PREFIX.sub("", raw_b64.strip()))
    if not cleaned or not _BASE64_CLEAN.match(cleaned):
        raise ServiceHttpError(422, "UNSUPPORTED_FORMAT", f"Base64 inválido ({field_name}).")
    # Cota rápida antes de decodificar (~3.47 MB base64 para 2.6 MB binarios).
    if len(cleaned) > int(MAX_IMAGE_BYTES * 4 / 3) + 16:
        raise ServiceHttpError(413, "IMAGE_TOO_LARGE", f"Imagen excede el tamaño máximo permitido ({field_name}).")
    try:
        raw = base64.b64decode(cleaned, validate=True)
    except Exception as err:
        raise ServiceHttpError(422, "UNSUPPORTED_FORMAT", f"No se pudo decodificar base64 ({field_name}).") from err

    if len(raw) < MIN_IMAGE_BYTES:
        raise ServiceHttpError(422, "UNSUPPORTED_FORMAT", f"Imagen demasiado pequeña ({field_name}).")
    if len(raw) > MAX_IMAGE_BYTES:
        raise ServiceHttpError(413, "IMAGE_TOO_LARGE", f"Imagen excede el tope de 2.6 MB ({field_name}).")

    mime = detect_image_magic(raw)
    if mime is None:
        raise ServiceHttpError(
            422,
            "UNSUPPORTED_FORMAT",
            f"Formato no permitido por magic bytes en {field_name} (solo JPEG, PNG o WebP).",
        )
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.ndim != 3 or img.shape[0] < 16 or img.shape[1] < 16:
        raise ServiceHttpError(422, "CORRUPT_IMAGE", f"Imagen corrupta o ilegible ({field_name}).")

    sha256_hex = hashlib.sha256(raw).hexdigest()
    return img, mime, sha256_hex


@dataclass
class _CacheItem:
    payload_hash: str
    response: dict[str, Any]
    expires_at: float


class IdempotencyStore:
    """Caché acotada en RAM para idempotencia (solo hash de payload + respuesta JSON, cero imágenes)."""

    def __init__(self, ttl_sec: int = IDEMPOTENCY_TTL_SEC, max_entries: int = IDEMPOTENCY_MAX_ENTRIES) -> None:
        self._ttl_sec = ttl_sec
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._items: OrderedDict[str, _CacheItem] = OrderedDict()

    def _evict_expired(self, now: float) -> None:
        stale = [k for k, v in self._items.items() if v.expires_at <= now]
        for k in stale:
            self._items.pop(k, None)

    def lookup(self, key: str, payload_hash: str) -> dict[str, Any] | None:
        """Devuelve la respuesta previa si coincide el hash, None si no existe, o lanza 409 si cambió el payload."""
        now = time.monotonic()
        with self._lock:
            self._evict_expired(now)
            item = self._items.get(key)
            if item is None:
                return None
            if not hmac_mod.compare_digest(item.payload_hash, payload_hash):
                raise ServiceHttpError(
                    409,
                    "IDEMPOTENCY_CONFLICT",
                    "La misma clave de idempotencia o request_id fue reutilizada con distinto payload.",
                )
            self._items.move_to_end(key)
            return dict(item.response)

    def save(self, key: str, payload_hash: str, response: dict[str, Any]) -> None:
        now = time.monotonic()
        with self._lock:
            self._evict_expired(now)
            while len(self._items) >= self._max_entries:
                self._items.popitem(last=False)
            self._items[key] = _CacheItem(
                payload_hash=payload_hash,
                response=dict(response),
                expires_at=now + self._ttl_sec,
            )

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
