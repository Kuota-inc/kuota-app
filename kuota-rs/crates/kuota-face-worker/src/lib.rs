#![forbid(unsafe_code)]
//! `kuota-face-worker` — Microservicio aislado en Rust para cotejo facial 1:1 (Opción B).
//! - Sin acceso a PostgreSQL ni escritura a disco.
//! - Decodifica imágenes en RAM, ejecuta YuNet (MIT) + Umeyama 5-pt + AuraFace-v1/SFace (Apache 2.0)
//!   y libera los buffers y embeddings antes de responder HTTP (Ley N.° 29733).
//! - Autenticación inter-servicio obligatoria HMAC-SHA256 (`X-Kuota-Timestamp` ±120 s + `X-Kuota-Signature`).

pub mod align;
pub mod detector;
pub mod embedder;
pub mod metrics;

use align::{estimate_yaw_proxy_deg, evaluate_image_quality, warp_face_112x112};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use chrono::Utc;
use detector::{FaceDetection, YuNetDetector};
use embedder::{classify_score, cosine_similarity, EmbedderKind, FaceEmbedder};
use image::ImageReader;
use kuota_core::domain::FaceMatchBand;
use kuota_crypto::{hmac_sha256_hex, safe_equal};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::Cursor;
use std::path::Path;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Instant;
use tokio::sync::Semaphore;
use tower_http::limit::RequestBodyLimitLayer;

pub const MAX_IMAGE_BYTES: usize = 2_600_000;
pub const MIN_DET_SCORE: f32 = 0.70;
pub const MIN_DNI_FACE_PX: f32 = 56.0;
pub const MIN_SELFIE_FACE_PX: f32 = 112.0;
pub const MAX_YAW_DEG: f32 = 30.0;

#[derive(Debug, Clone, Deserialize)]
pub struct CompareRequest {
    pub dni_front: String,
    pub selfie: String,
    pub threshold_low: Option<f32>,
    pub threshold_high: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompareResponse {
    pub ok: bool,
    pub decision_band: FaceMatchBand,
    pub cosine_score: Option<f32>,
    pub model_id: String,
    pub detector_id: String,
    pub threshold_low: f32,
    pub threshold_high: f32,
    pub dni_faces_count: usize,
    pub selfie_faces_count: usize,
    pub dni_det_score: Option<f32>,
    pub selfie_det_score: Option<f32>,
    pub quality_code: String,
    pub quality_issues: Vec<String>,
    pub guidance: String,
    pub dni_front_hmac_sha256: String,
    pub selfie_hmac_sha256: String,
    pub latency_ms: u32,
}

#[derive(Debug, Clone)]
pub struct EngineCompareResult {
    pub decision_band: FaceMatchBand,
    pub cosine_score: Option<f32>,
    pub dni_faces_count: usize,
    pub selfie_faces_count: usize,
    pub dni_det_score: Option<f32>,
    pub selfie_det_score: Option<f32>,
    pub quality_code: String,
    pub quality_issues: Vec<String>,
    pub guidance: String,
}

pub trait FaceCompareEngine: Send + Sync {
    fn model_id(&self) -> &str;
    fn detector_id(&self) -> &str;
    fn is_ready(&self) -> bool;
    fn compare_raw(
        &self,
        dni_bytes: &[u8],
        selfie_bytes: &[u8],
        threshold_low: f32,
        threshold_high: f32,
    ) -> Result<EngineCompareResult, String>;
}

pub struct OrtFaceEngine {
    _env: ort::environment::Environment,
    detector: YuNetDetector,
    embedder: FaceEmbedder,
}

impl OrtFaceEngine {
    pub fn load(
        ort_dylib_path: Option<&Path>,
        yunet_path: &Path,
        embedder_path: &Path,
        embedder_kind: EmbedderKind,
        intra_threads: usize,
    ) -> Result<Self, String> {
        let env = if let Some(dylib) = ort_dylib_path {
            ort::init_from(dylib)
                .map_err(|e| format!("Error cargando ONNX Runtime {}: {e}", dylib.display()))?
                .with_name("kuota-face-worker")
                .build()
                .map_err(|e| format!("Error inicializando OrtEnv: {e}"))?
        } else {
            ort::init()
                .with_name("kuota-face-worker")
                .build()
                .map_err(|e| format!("Error inicializando OrtEnv: {e}"))?
        };
        let detector = YuNetDetector::from_file(&env, yunet_path, intra_threads)?;
        let embedder = FaceEmbedder::from_file(&env, embedder_path, embedder_kind, intra_threads)?;
        Ok(Self {
            _env: env,
            detector,
            embedder,
        })
    }
}

fn decode_rgb_image(bytes: &[u8]) -> Result<image::RgbImage, String> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("Formato de imagen no reconocido: {e}"))?;
    let dyn_img = reader
        .decode()
        .map_err(|e| format!("No se pudo decodificar imagen: {e}"))?;
    Ok(dyn_img.to_rgb8())
}

fn pick_best_face(dets: &[FaceDetection]) -> Option<&FaceDetection> {
    dets.iter()
        .max_by(|a, b| (a.area() * a.score).total_cmp(&(b.area() * b.score)))
}

impl FaceCompareEngine for OrtFaceEngine {
    fn model_id(&self) -> &str {
        &self.embedder.model_id
    }

    fn detector_id(&self) -> &str {
        &self.detector.model_id
    }

    fn is_ready(&self) -> bool {
        true
    }

    fn compare_raw(
        &self,
        dni_bytes: &[u8],
        selfie_bytes: &[u8],
        threshold_low: f32,
        threshold_high: f32,
    ) -> Result<EngineCompareResult, String> {
        let dni_img = decode_rgb_image(dni_bytes)?;
        let selfie_img = decode_rgb_image(selfie_bytes)?;

        // 1. Pre-compuertas ópticas (brillo, reflejo, nitidez)
        let mut issues = Vec::new();
        let dni_q = evaluate_image_quality(&dni_img, false);
        if !dni_q.ok {
            issues.push(format!("DNI_{}", dni_q.code));
        }
        let selfie_q = evaluate_image_quality(&selfie_img, true);
        if !selfie_q.ok {
            issues.push(format!("SELFIE_{}", selfie_q.code));
        }

        // 2. Detección facial YuNet + 5 landmarks
        let dni_faces = self.detector.detect(&dni_img)?;
        let selfie_faces = self.detector.detect(&selfie_img)?;

        if selfie_faces.is_empty() {
            issues.push("SELFIE_NO_FACE".into());
            return Ok(EngineCompareResult {
                decision_band: FaceMatchBand::RetryCapture,
                cosine_score: None,
                dni_faces_count: dni_faces.len(),
                selfie_faces_count: 0,
                dni_det_score: pick_best_face(&dni_faces).map(|f| f.score),
                selfie_det_score: None,
                quality_code: "RETRY_NO_FACE".into(),
                quality_issues: issues,
                guidance: "No detectamos tu rostro en la selfie. Centra tu cara con buena iluminación y vuelve a intentarlo.".into(),
            });
        }
        if selfie_faces.len() > 1 {
            issues.push("SELFIE_MULTI_FACE".into());
            return Ok(EngineCompareResult {
                decision_band: FaceMatchBand::RetryCapture,
                cosine_score: None,
                dni_faces_count: dni_faces.len(),
                selfie_faces_count: selfie_faces.len(),
                dni_det_score: pick_best_face(&dni_faces).map(|f| f.score),
                selfie_det_score: pick_best_face(&selfie_faces).map(|f| f.score),
                quality_code: "RETRY_MULTI_FACE".into(),
                quality_issues: issues,
                guidance: "Detectamos más de un rostro en la selfie. Toma la foto solo tú frente a la cámara.".into(),
            });
        }
        if dni_faces.is_empty() {
            issues.push("DNI_NO_FACE".into());
            return Ok(EngineCompareResult {
                decision_band: FaceMatchBand::RetryCapture,
                cosine_score: None,
                dni_faces_count: 0,
                selfie_faces_count: 1,
                dni_det_score: None,
                selfie_det_score: Some(selfie_faces[0].score),
                quality_code: "RETRY_DNI_NO_FACE".into(),
                quality_issues: issues,
                guidance: "No detectamos la fotografía en tu DNI. Acércate un poco, evita reflejos y vuelve a escanear el frente.".into(),
            });
        }

        let dni_face = pick_best_face(&dni_faces).expect("dni_faces no vacío");
        let selfie_face = &selfie_faces[0];

        // 3. Pre-compuertas geométricas (confianza, tamaño mínimo y pose frontal)
        if dni_face.score < MIN_DET_SCORE || selfie_face.score < MIN_DET_SCORE {
            issues.push("LOW_DET_CONFIDENCE".into());
        }
        if dni_face.min_side() < MIN_DNI_FACE_PX {
            issues.push("DNI_FACE_TOO_SMALL".into());
        }
        if selfie_face.min_side() < MIN_SELFIE_FACE_PX {
            issues.push("SELFIE_FACE_TOO_SMALL".into());
        }
        if estimate_yaw_proxy_deg(&selfie_face.landmarks) > MAX_YAW_DEG {
            issues.push("SELFIE_EXTREME_POSE".into());
        }

        if !issues.is_empty() {
            let code = issues[0].clone();
            let guidance = if !dni_q.ok {
                dni_q.guidance
            } else if !selfie_q.ok {
                selfie_q.guidance
            } else if code.contains("POSE") {
                "Mira de frente a la cámara sin girar la cabeza y repite tu selfie."
            } else {
                "Acerca un poco más el DNI o tu rostro para mejorar la nitidez y repite la captura."
            };
            return Ok(EngineCompareResult {
                decision_band: FaceMatchBand::RetryCapture,
                cosine_score: None,
                dni_faces_count: dni_faces.len(),
                selfie_faces_count: selfie_faces.len(),
                dni_det_score: Some(dni_face.score),
                selfie_det_score: Some(selfie_face.score),
                quality_code: code,
                quality_issues: issues,
                guidance: guidance.into(),
            });
        }

        // 4. Alineamiento afín 5-point (Umeyama) -> 112×112 RGB
        let aligned_dni = warp_face_112x112(&dni_img, &dni_face.landmarks)
            .ok_or_else(|| "No se pudo alinear rostro del DNI".to_string())?;
        let aligned_selfie = warp_face_112x112(&selfie_img, &selfie_face.landmarks)
            .ok_or_else(|| "No se pudo alinear rostro de la selfie".to_string())?;

        // 5. Extracción de embeddings L2-normalizados en RAM y similitud coseno
        let emb_dni = self.embedder.extract_normalized(&aligned_dni)?;
        let emb_selfie = self.embedder.extract_normalized(&aligned_selfie)?;
        let score = cosine_similarity(&emb_dni, &emb_selfie);
        // Liberación explícita en RAM (Ley 29733: cero persistencia de plantillas biométricas)
        drop(emb_dni);
        drop(emb_selfie);
        drop(aligned_dni);
        drop(aligned_selfie);

        let band = classify_score(score, threshold_low, threshold_high);
        let guidance = match band {
            FaceMatchBand::PassMatch => {
                "Coincidencia facial preliminar superada. Continúa con Didit 3D para completar tu verificación."
            }
            FaceMatchBand::GrayZone => {
                "Verificación preliminar en zona intermedia. Continúa con la prueba de vida 3D en Didit para desempatar."
            }
            FaceMatchBand::FailMismatch => {
                "El rostro no coincide con la foto del DNI. Asegúrate de escanear tu propio DNI con buena luz."
            }
            FaceMatchBand::RetryCapture | FaceMatchBand::WorkerError => {
                "Vuelve a intentar la captura con buena iluminación."
            }
        };

        Ok(EngineCompareResult {
            decision_band: band,
            cosine_score: Some(score),
            dni_faces_count: dni_faces.len(),
            selfie_faces_count: selfie_faces.len(),
            dni_det_score: Some(dni_face.score),
            selfie_det_score: Some(selfie_face.score),
            quality_code: "OK".into(),
            quality_issues: vec![],
            guidance: guidance.into(),
        })
    }
}

/// Motor fail-closed cuando los pesos ONNX no fueron montados en el contenedor.
pub struct UnloadedEngine;

impl FaceCompareEngine for UnloadedEngine {
    fn model_id(&self) -> &str {
        "UNLOADED"
    }
    fn detector_id(&self) -> &str {
        "UNLOADED"
    }
    fn is_ready(&self) -> bool {
        false
    }
    fn compare_raw(
        &self,
        _dni_bytes: &[u8],
        _selfie_bytes: &[u8],
        _threshold_low: f32,
        _threshold_high: f32,
    ) -> Result<EngineCompareResult, String> {
        Err("ENGINE_NOT_LOADED: configura YUNET_MODEL_PATH y EMBEDDER_MODEL_PATH".into())
    }
}

pub struct WorkerState {
    pub engine: Arc<dyn FaceCompareEngine>,
    pub shared_secret: String,
    pub default_threshold_low: f32,
    pub default_threshold_high: f32,
    pub max_concurrency: usize,
    pub semaphore: Arc<Semaphore>,
    pub in_flight: AtomicUsize,
}

impl WorkerState {
    pub fn new(
        engine: Arc<dyn FaceCompareEngine>,
        shared_secret: String,
        default_threshold_low: f32,
        default_threshold_high: f32,
        max_concurrency: usize,
    ) -> Self {
        let max_c = max_concurrency.clamp(1, 8);
        Self {
            engine,
            shared_secret,
            default_threshold_low,
            default_threshold_high,
            max_concurrency: max_c,
            semaphore: Arc::new(Semaphore::new(max_c)),
            in_flight: AtomicUsize::new(0),
        }
    }
}

pub fn sign_worker_request(secret: &str, ts_secs: i64, raw_body: &[u8]) -> String {
    let mut msg = format!("{ts_secs}.").into_bytes();
    msg.extend_from_slice(raw_body);
    hmac_sha256_hex(secret, &msg)
}

pub fn verify_worker_signature(headers: &HeaderMap, raw_body: &[u8], secret: &str) -> bool {
    let Some(ts_str) = headers
        .get("x-kuota-timestamp")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Ok(ts) = ts_str.trim().parse::<i64>() else {
        return false;
    };
    if (Utc::now().timestamp() - ts).abs() > 120 {
        return false;
    }
    let Some(sig) = headers
        .get("x-kuota-signature")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let expected = sign_worker_request(secret, ts, raw_body);
    safe_equal(sig.trim(), &expected)
}

fn decode_b64_image_bytes(raw: &str) -> Result<Vec<u8>, &'static str> {
    let payload = raw
        .trim()
        .split_once("base64,")
        .map(|(_, b)| b)
        .unwrap_or(raw.trim());
    let cleaned: String = payload.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|_| "INVALID_BASE64")?;
    if bytes.len() < 32 || bytes.len() > MAX_IMAGE_BYTES {
        return Err("INVALID_IMAGE_SIZE");
    }
    Ok(bytes)
}

async fn health(State(state): State<Arc<WorkerState>>) -> Json<serde_json::Value> {
    Json(json!({
        "ok": true,
        "engine_ready": state.engine.is_ready(),
        "model_id": state.engine.model_id(),
        "detector_id": state.engine.detector_id(),
        "max_concurrency": state.max_concurrency,
        "in_flight": state.in_flight.load(Ordering::Relaxed),
        "stores_biometrics": false
    }))
}

async fn compare_handler(
    State(state): State<Arc<WorkerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_worker_signature(&headers, &body, &state.shared_secret) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "WORKER_SIGNATURE_INVALID", "message": "Firma inter-servicio HMAC-SHA256 inválida o expirada." } })),
        )
            .into_response();
    }

    if !state.engine.is_ready() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": { "code": "ENGINE_NOT_LOADED", "message": "Modelos ONNX faciales no cargados en el worker." } })),
        )
            .into_response();
    }

    let req: CompareRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": { "code": "INVALID_JSON", "message": "Payload JSON inválido." } })),
            )
                .into_response();
        }
    };

    let dni_bytes = match decode_b64_image_bytes(&req.dni_front) {
        Ok(b) => b,
        Err(code) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": { "code": code, "message": "Imagen dni_front inválida o supera 2.6 MB." } })),
            )
                .into_response();
        }
    };
    let selfie_bytes = match decode_b64_image_bytes(&req.selfie) {
        Ok(b) => b,
        Err(code) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": { "code": code, "message": "Imagen selfie inválida o supera 2.6 MB." } })),
            )
                .into_response();
        }
    };

    let dni_hmac = hmac_sha256_hex(&state.shared_secret, &dni_bytes);
    let selfie_hmac = hmac_sha256_hex(&state.shared_secret, &selfie_bytes);
    let thr_low = req
        .threshold_low
        .unwrap_or(state.default_threshold_low)
        .clamp(0.05, 0.90);
    let thr_high = req
        .threshold_high
        .unwrap_or(state.default_threshold_high)
        .clamp(thr_low, 0.95);

    let Ok(_permit) = state.semaphore.clone().acquire_owned().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": { "code": "WORKER_SHUTTING_DOWN", "message": "Worker apagándose." } })),
        )
            .into_response();
    };

    let started = Instant::now();
    state.in_flight.fetch_add(1, Ordering::Relaxed);
    let engine = state.engine.clone();
    let res = tokio::task::spawn_blocking(move || {
        let out = engine.compare_raw(&dni_bytes, &selfie_bytes, thr_low, thr_high);
        // Liberar buffers explícitamente en el hilo bloqueante antes de retornar
        drop(dni_bytes);
        drop(selfie_bytes);
        out
    })
    .await;
    state.in_flight.fetch_sub(1, Ordering::Relaxed);
    let latency_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;

    match res {
        Ok(Ok(outcome)) => (
            StatusCode::OK,
            Json(CompareResponse {
                ok: true,
                decision_band: outcome.decision_band,
                cosine_score: outcome.cosine_score,
                model_id: state.engine.model_id().to_string(),
                detector_id: state.engine.detector_id().to_string(),
                threshold_low: thr_low,
                threshold_high: thr_high,
                dni_faces_count: outcome.dni_faces_count,
                selfie_faces_count: outcome.selfie_faces_count,
                dni_det_score: outcome.dni_det_score,
                selfie_det_score: outcome.selfie_det_score,
                quality_code: outcome.quality_code,
                quality_issues: outcome.quality_issues,
                guidance: outcome.guidance,
                dni_front_hmac_sha256: dni_hmac,
                selfie_hmac_sha256: selfie_hmac,
                latency_ms,
            }),
        )
            .into_response(),
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "Error ejecutando inferencia facial en kuota-face-worker");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": { "code": "INFERENCE_FAILED", "message": "No se pudo completar la evaluación facial." } })),
            )
                .into_response()
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": { "code": "WORKER_TASK_PANICKED", "message": "Error interno en el worker facial." } })),
        )
            .into_response(),
    }
}

pub fn build_worker_router(state: Arc<WorkerState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/compare", post(compare_handler))
        .layer(RequestBodyLimitLayer::new(8 * 1024 * 1024))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    struct FakeEngine {
        score: f32,
    }

    impl FaceCompareEngine for FakeEngine {
        fn model_id(&self) -> &str {
            "auraface-v1-onnx-apache2"
        }
        fn detector_id(&self) -> &str {
            "yunet-2023mar-mit"
        }
        fn is_ready(&self) -> bool {
            true
        }
        fn compare_raw(
            &self,
            _dni_bytes: &[u8],
            _selfie_bytes: &[u8],
            threshold_low: f32,
            threshold_high: f32,
        ) -> Result<EngineCompareResult, String> {
            Ok(EngineCompareResult {
                decision_band: classify_score(self.score, threshold_low, threshold_high),
                cosine_score: Some(self.score),
                dni_faces_count: 1,
                selfie_faces_count: 1,
                dni_det_score: Some(0.95),
                selfie_det_score: Some(0.97),
                quality_code: "OK".into(),
                quality_issues: vec![],
                guidance: "Evaluación completada.".into(),
            })
        }
    }

    fn fake_jpeg_b64() -> String {
        let mut bytes = vec![0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x10];
        bytes.extend_from_slice(&[0x42u8; 40]);
        bytes.extend_from_slice(&[0xffu8, 0xd9]);
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[tokio::test]
    async fn worker_enforces_hmac_and_returns_band_without_biometrics() {
        let secret = "super-secret-worker-hmac-0123456789";
        let state = Arc::new(WorkerState::new(
            Arc::new(FakeEngine { score: 0.38 }),
            secret.into(),
            0.30,
            0.45,
            2,
        ));
        let app = build_worker_router(state);

        let payload = json!({
            "dni_front": fake_jpeg_b64(),
            "selfie": fake_jpeg_b64()
        })
        .to_string();

        // Sin firma -> 401
        let unauth = Request::builder()
            .method(Method::POST)
            .uri("/v1/compare")
            .header("content-type", "application/json")
            .body(Body::from(payload.clone()))
            .unwrap();
        assert_eq!(app.clone().oneshot(unauth).await.unwrap().status(), StatusCode::UNAUTHORIZED);

        // Con firma HMAC-SHA256 válida -> 200 GRAY_ZONE
        let ts = Utc::now().timestamp();
        let sig = sign_worker_request(secret, ts, payload.as_bytes());
        let signed = Request::builder()
            .method(Method::POST)
            .uri("/v1/compare")
            .header("content-type", "application/json")
            .header("x-kuota-timestamp", ts.to_string())
            .header("x-kuota-signature", sig)
            .body(Body::from(payload))
            .unwrap();
        let res = app.oneshot(signed).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: CompareResponse = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body.decision_band, FaceMatchBand::GrayZone);
        assert_eq!(body.model_id, "auraface-v1-onnx-apache2");
        assert!(!body.dni_front_hmac_sha256.is_empty());
    }
}
