# syntax=docker/dockerfile:1.7
# Multi-stage production image para Kuota Full-Stack Rust (Axum + Tokio + Leptos WASM)
FROM rust:1-bookworm AS builder

WORKDIR /app

# Target WASM + wasm-bindgen-cli exactamente sincronizado con Cargo.toml (=0.2.130)
RUN rustup target add wasm32-unknown-unknown \
    && cargo install --locked wasm-bindgen-cli --version 0.2.130

COPY Cargo.toml ./
COPY crates ./crates
COPY migrations ./migrations

# 1. Compilar frontend Leptos a WebAssembly + bindings JS
RUN cargo build -p kuota-web --target wasm32-unknown-unknown --release \
    && wasm-bindgen --target web --no-typescript \
       --out-dir crates/kuota-web/dist/pkg \
       target/wasm32-unknown-unknown/release/kuota_web.wasm

# 2. Compilar servidor Axum en modo release optimizado
RUN cargo build -p kuota-server --release

# ----------------------------------------------------------------------------
# Runtime mínimo, no-root y listo para Cloud Run / Fly.io / Railway / VPS
# ----------------------------------------------------------------------------
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m kuota

WORKDIR /app
COPY --from=builder /app/target/release/kuota-server /usr/local/bin/kuota-server
COPY --from=builder /app/crates/kuota-web/dist /app/web
COPY --from=builder /app/migrations /app/migrations

ENV HOST=0.0.0.0 \
    PORT=8080 \
    KUOTA_WEB_DIST_DIR=/app/web \
    KUOTA_MIGRATIONS_DIR=/app/migrations \
    RUST_LOG=kuota_server=info,tower_http=info

USER kuota
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/api/v1/health || exit 1

ENTRYPOINT ["/usr/local/bin/kuota-server"]
