#![forbid(unsafe_code)]

use kuota_face_worker::{
    build_worker_router,
    embedder::EmbedderKind,
    FaceCompareEngine, OrtFaceEngine, UnloadedEngine, WorkerState,
};
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

fn opt_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "kuota_face_worker=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let host = opt_env("HOST").unwrap_or_else(|| "0.0.0.0".into());
    let port: u16 = opt_env("PORT")
        .and_then(|v| v.parse().ok())
        .unwrap_or(8090);
    let is_prod = opt_env("KUOTA_ENV")
        .or_else(|| opt_env("NODE_ENV"))
        .or_else(|| opt_env("RAILWAY_ENVIRONMENT"))
        .or_else(|| opt_env("RAILWAY_ENVIRONMENT_NAME"))
        .map(|v| {
            let low = v.to_ascii_lowercase();
            matches!(low.as_str(), "production" | "prod" | "live")
        })
        .unwrap_or(
            opt_env("RAILWAY_PROJECT_ID").is_some()
                || opt_env("RAILWAY_SERVICE_ID").is_some()
                || !cfg!(debug_assertions),
        );
    let sandbox_requested = opt_env("KUOTA_SANDBOX")
        .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    let sandbox = !is_prod && sandbox_requested;
    let secret = match opt_env("KUOTA_FACE_WORKER_SECRET") {
        Some(s) if s.len() >= 16 => s,
        _ if sandbox => "kuota-face-worker-dev-secret-change-in-prod".into(),
        _ => panic!("KUOTA_FACE_WORKER_SECRET (mín. 16 caracteres) es obligatorio fuera de sandbox."),
    };

    let embedder_kind = EmbedderKind::from_env_str(
        &opt_env("KUOTA_FACE_EMBEDDER_KIND").unwrap_or_else(|| "AURAFACE_V1".into()),
    );
    let (def_low, def_high) = embedder_kind.default_thresholds();
    let thr_low = opt_env("KUOTA_FACE_THRESHOLD_LOW")
        .and_then(|v| v.parse::<f32>().ok())
        .unwrap_or(def_low);
    let thr_high = opt_env("KUOTA_FACE_THRESHOLD_HIGH")
        .and_then(|v| v.parse::<f32>().ok())
        .unwrap_or(def_high);
    let max_concurrency = opt_env("KUOTA_FACE_MAX_CONCURRENCY")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2);
    let intra_threads = opt_env("KUOTA_FACE_ORT_THREADS")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(2);

    let ort_dylib = opt_env("ORT_DYLIB_PATH").map(PathBuf::from);
    let yunet_path = opt_env("YUNET_MODEL_PATH").map(PathBuf::from);
    let embedder_path = opt_env("EMBEDDER_MODEL_PATH").map(PathBuf::from);

    let engine: Arc<dyn FaceCompareEngine> = match (yunet_path, embedder_path) {
        (Some(yp), Some(ep)) => match OrtFaceEngine::load(
            ort_dylib.as_deref(),
            &yp,
            &ep,
            embedder_kind,
            intra_threads,
        ) {
            Ok(eng) => {
                tracing::info!(
                    detector = %eng.detector_id(),
                    model = %eng.model_id(),
                    "Motor ONNX cargado en RAM (cero persistencia biométrica)"
                );
                Arc::new(eng)
            }
            Err(err) => {
                tracing::error!(error = %err, "No se pudieron cargar los modelos ONNX; iniciando en modo fail-closed");
                Arc::new(UnloadedEngine)
            }
        },
        _ => {
            tracing::warn!("YUNET_MODEL_PATH / EMBEDDER_MODEL_PATH no definidos; iniciando en modo fail-closed");
            Arc::new(UnloadedEngine)
        }
    };

    let state = Arc::new(WorkerState::new(
        engine,
        secret,
        thr_low,
        thr_high,
        max_concurrency,
    ));
    let app = build_worker_router(state);
    let addr: SocketAddr = format!("{host}:{port}").parse().expect("HOST:PORT inválido");
    tracing::info!("kuota-face-worker escuchando en http://{addr}");

    let listener = TcpListener::bind(addr)
        .await
        .expect("No se pudo enlazar puerto HTTP del worker facial");
    axum::serve(listener, app)
        .await
        .expect("Error ejecutando kuota-face-worker");
}
