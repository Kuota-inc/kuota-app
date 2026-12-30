# syntax=docker/dockerfile:1.7
# Imagen multi-stage sin privilegios para Kuota Face Vision (ONNX Runtime CPU).
# - Pesos ONNX horneados en build y verificados por SHA-256 (cero descargas ni salida a internet en runtime).
# - Sin TensorFlow ni PyTorch; usuario sin privilegios; solo puerto 8090 expuesto.

FROM python:3.12-slim-bookworm AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    DEEPFACE_BACKEND_ENGINE=onnx \
    DEEPFACE_HOME=/opt/deepface-home

WORKDIR /build

RUN apt-get update \
    && apt-get install -y --no-install-recommends libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

COPY app ./app

# Precargar y hornear pesos ONNX comerciales (Facenet512 + GhostFaceNet + YuNet + FasNet)
# y validar integridad SHA-256 durante el build (sin depender de scipy ni CDNs en runtime).
RUN mkdir -p /opt/deepface-home \
    && /opt/venv/bin/python -c "\
import sys; sys.path.insert(0, '/build'); \
from deepface.modules import modeling; \
from app.vision import verify_baked_weights_sha256; \
modeling.build_model(task='face_detector', model_name='yunet'); \
modeling.build_model(task='facial_recognition', model_name='Facenet512'); \
modeling.build_model(task='facial_recognition', model_name='GhostFaceNet'); \
modeling.build_model(task='spoofing', model_name='Fasnet'); \
rep = verify_baked_weights_sha256(); \
print('Weights verified:', rep['verified'], 'mismatched:', rep['mismatched']); \
assert rep['ok'] and len(rep['verified']) >= 5, f'SHA-256 weight check failed: {rep}'"

FROM python:3.12-slim-bookworm AS runtime

ARG FACE_IMAGE_SHA=unknown

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DEEPFACE_BACKEND_ENGINE=onnx \
    DEEPFACE_HOME=/opt/deepface-home \
    DEEPFACE_FACE_RECOGNITION_MODELS=Facenet512 \
    DEEPFACE_FACE_DETECTION_MODELS=yunet \
    FACE_MATCH_MODEL=Facenet512 \
    FACE_MATCH_DETECTOR=yunet \
    FACE_AUTO_THRESHOLD=0.30 \
    FACE_REJECT_THRESHOLD=0.45 \
    FACE_INTERNAL_TIMEOUT_MS=8000 \
    FACE_RUN_ANTI_SPOOF=1 \
    FACE_SERVICE_VERSION=1.0.0 \
    FACE_IMAGE_SHA=${FACE_IMAGE_SHA} \
    PORT=8090

RUN apt-get update \
    && apt-get install -y --no-install-recommends libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -s /usr/sbin/nologin facevision

WORKDIR /app

COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/deepface-home /opt/deepface-home
COPY app ./app
COPY NOTICE ./NOTICE

RUN chown -R facevision:facevision /app /opt/deepface-home

USER facevision
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/readyz', timeout=3)" || exit 1

ENTRYPOINT ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1", "--no-access-log"]
