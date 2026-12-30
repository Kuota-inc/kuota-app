#![forbid(unsafe_code)]
//! `kuota-server` — Backend nativo en Rust (Axum 0.8 + Tokio + SQLx + SSE 10K+ + MCP + Host WASM).

pub mod config;
pub mod db;
pub mod identity_limits;
pub mod otp;
pub mod routes;
pub mod security;
pub mod state;

use axum::Router;
use std::sync::Arc;
use tower_http::{
    compression::CompressionLayer,
    cors::{Any, CorsLayer},
    limit::RequestBodyLimitLayer,
    trace::TraceLayer,
};

use crate::state::AppState;

/// Construye el `Router` completo de Kuota Rust (API `/api/v1/*`, `/mcp`, `/t/:slug`, `/pay/order/:id`, `/` WASM SPA).
pub fn build_app(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    routes::router(state.clone())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            security::security_headers_and_rate_limit,
        ))
        .layer(RequestBodyLimitLayer::new(4 * 1024 * 1024))
        .layer(CompressionLayer::new())
        .layer(cors)
        .layer(TraceLayer::new_for_http())
}
