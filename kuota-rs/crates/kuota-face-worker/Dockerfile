# syntax=docker/dockerfile:1.7
# Imagen dedicada para `kuota-face-worker` (Opción B — servicio privado en Railway).
# Descarga los pesos ONNX comercialmente permitidos (YuNet MIT + AuraFace-v1 Apache 2.0)
# y ONNX Runtime CPU (MIT) en build, verificando SHA-256 opcionales sin commitear pesos a Git.

FROM rust:1-bookworm AS builder
WORKDIR /app
COPY Cargo.toml ./
COPY crates ./crates
RUN cargo build -p kuota-face-worker --release --bin kuota-face-worker

FROM debian:bookworm-slim AS runtime
ARG ORT_VERSION=1.20.1
ARG YUNET_URL=https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx
ARG AURAFACE_URL=https://huggingface.co/fal/AuraFace-v1/resolve/main/glintr100.onnx
ARG YUNET_SHA256=""
ARG AURAFACE_SHA256=""

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tar \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10002 -m kuota-worker \
    && mkdir -p /app/models /usr/local/lib/ort

# 1. ONNX Runtime CPU (MIT License)
RUN curl -fsSL "https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/onnxruntime-linux-x64-${ORT_VERSION}.tgz" -o /tmp/ort.tgz \
    && tar -xzf /tmp/ort.tgz -C /tmp \
    && cp /tmp/onnxruntime-linux-x64-${ORT_VERSION}/lib/libonnxruntime.so* /usr/local/lib/ort/ \
    && rm -rf /tmp/ort.tgz /tmp/onnxruntime-linux-x64-${ORT_VERSION}

# 2. YuNet (MIT) + AuraFace-v1 (Apache 2.0) con verificación SHA-256 cuando se proveen args
RUN curl -fsSL "${YUNET_URL}" -o /app/models/face_detection_yunet_2023mar.onnx \
    && if [ -n "${YUNET_SHA256}" ]; then echo "${YUNET_SHA256}  /app/models/face_detection_yunet_2023mar.onnx" | sha256sum -c -; fi \
    && curl -fsSL "${AURAFACE_URL}" -o /app/models/glintr100.onnx \
    && if [ -n "${AURAFACE_SHA256}" ]; then echo "${AURAFACE_SHA256}  /app/models/glintr100.onnx" | sha256sum -c -; fi

WORKDIR /app
COPY --from=builder /app/target/release/kuota-face-worker /usr/local/bin/kuota-face-worker
COPY crates/kuota-face-worker/THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md
RUN chown -R kuota-worker:kuota-worker /app

ENV HOST=0.0.0.0 \
    PORT=8090 \
    ORT_DYLIB_PATH=/usr/local/lib/ort/libonnxruntime.so \
    YUNET_MODEL_PATH=/app/models/face_detection_yunet_2023mar.onnx \
    EMBEDDER_MODEL_PATH=/app/models/glintr100.onnx \
    KUOTA_FACE_EMBEDDER_KIND=AURAFACE_V1 \
    KUOTA_FACE_MAX_CONCURRENCY=2 \
    KUOTA_FACE_ORT_THREADS=2 \
    KUOTA_FACE_THRESHOLD_LOW=0.30 \
    KUOTA_FACE_THRESHOLD_HIGH=0.45 \
    RUST_LOG=kuota_face_worker=info

USER kuota-worker
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8090/health || exit 1

ENTRYPOINT ["/usr/local/bin/kuota-face-worker"]
