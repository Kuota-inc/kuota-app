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
    if state.config.sandbox_blocked {
        tracing::error!(
            sandbox_blocked = true,
            "CRITICO: KUOTA_SANDBOX=1 está prohibido en producción. El servidor arranca en modo degradado (pagos simulados bloqueados con 503)."
        );
    }
    let app = build_app(state.clone());

    tracing::info!(
        version = kuota_core::KUOTA_API_VERSION,
        storage = %state.storage_mode,
        sandbox = state.config.sandbox,
        sandbox_blocked = state.config.sandbox_blocked,
        payments_live = state.config.payments_live(),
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
