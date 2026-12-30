#![forbid(unsafe_code)]

use kuota_server::{build_app, config::AppConfig, state::AppState};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "kuota_server=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let cfg = AppConfig::from_env();
    let addr: SocketAddr = format!("{}:{}", cfg.host, cfg.port)
        .parse()
        .expect("HOST:PORT inválido");

    let state = Arc::new(AppState::initialize(cfg).await);
    let app = build_app(state.clone());

    if state.pg_pool.is_none() && (state.config.is_prod || !state.config.sandbox) {
        tracing::error!(
            is_prod = state.config.is_prod,
            storage = %state.storage_mode,
            sandbox = state.config.sandbox,
            "[CRITICAL] Kuota Rust Server arrancó SIN base de datos PostgreSQL. /api/v1/health y /api/v1/health/deep responderán 503."
        );
    }

    tracing::info!(
        version = kuota_core::KUOTA_API_VERSION,
        is_prod = state.config.is_prod,
        storage = %state.storage_mode,
        database_connected = state.pg_pool.is_some(),
        sandbox = state.config.sandbox,
        sandbox_blocked = state.config.sandbox_blocked,
        web_dist = %state.config.web_dist_dir.display(),
        "Kuota Rust Server escuchando en http://{addr}"
    );

    let listener = TcpListener::bind(addr)
        .await
        .expect("No se pudo enlazar el puerto HTTP");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("Error ejecutando servidor Axum");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut sig) = signal(SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("Apagado limpio completado.");
}
