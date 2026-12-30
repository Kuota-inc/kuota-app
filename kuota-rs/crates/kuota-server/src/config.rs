use std::env;
use std::path::PathBuf;

fn opt_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub public_origin: String,
    pub database_url: Option<String>,
    pub migrate_database_url: Option<String>,
    pub migrations_dir: PathBuf,
    pub sandbox: bool,
    pub session_secret: String,
    pub pin_pepper: String,
    pub audit_secret: String,
    pub admin_token: String,
    pub max_sse_connections: usize,
    pub web_dist_dir: PathBuf,
    // Integraciones externas Fase 2 (opcionales; si faltan, opera en modo sandbox determinista)
    pub reniec_api_token: Option<String>,
    pub reniec_provider: String,
    pub didit_api_key: Option<String>,
    pub didit_workflow_id: Option<String>,
    pub didit_webhook_secret: Option<String>,
    pub didit_callback_url: Option<String>,
    pub didit_per_merchant_daily_cap: usize,
    pub didit_global_daily_cap: usize,
    // Segunda opinión facial KYC (DeepFace ONNX en contenedor aparte, apagada por defecto)
    pub face_vision_url: Option<String>,
    pub face_vision_hmac_secret: Option<String>,
    pub face_match_enabled: bool,
    pub face_match_mode: String,
    pub face_match_model: String,
    pub face_match_detector: String,
    pub face_auto_threshold: f64,
    pub face_reject_threshold: f64,
    pub face_per_merchant_daily_cap: usize,
    pub face_global_daily_cap: usize,
    pub whatsapp_verify_token: String,
    pub whatsapp_app_secret: Option<String>,
    pub whatsapp_phone_number_id: Option<String>,
    pub whatsapp_access_token: Option<String>,
    pub gemini_api_key: Option<String>,
    pub pay360_api_key: Option<String>,
    // Kuota CX (LiveKit WebRTC / VoIP)
    pub livekit_url: String,
    pub livekit_api_key: Option<String>,
    pub livekit_api_secret: Option<String>,
    // Android App Links (Digital Asset Links) & Sentry Telemetry
    pub android_package: String,
    pub android_sha256_fingerprints: Vec<String>,
    pub sentry_dsn: Option<String>,
}

fn normalize_sha256_fingerprint(raw: &str) -> Option<String> {
    let hex_only: String = raw
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if hex_only.len() != 64 {
        return None;
    }
    let pairs: Vec<&str> = (0..64).step_by(2).map(|i| &hex_only[i..i + 2]).collect();
    Some(pairs.join(":"))
}

impl AppConfig {
    pub fn from_env() -> Self {
        let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".into());
        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(8080);
        let public_origin = env::var("KUOTA_PUBLIC_ORIGIN")
            .unwrap_or_else(|_| format!("http://127.0.0.1:{port}"));
        let database_url = opt_env("DATABASE_URL");
        let migrate_database_url = opt_env("MIGRATE_DATABASE_URL");
        let migrations_dir = env::var("KUOTA_MIGRATIONS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("../backend/migrations"));
        let sandbox = env::var("KUOTA_SANDBOX")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or(true);
        let session_secret = env::var("KUOTA_SESSION_SECRET")
            .unwrap_or_else(|_| "kuota-rust-dev-session-secret-change-in-prod".into());
        let pin_pepper = env::var("KUOTA_PIN_PEPPER")
            .unwrap_or_else(|_| "kuota-rust-dev-pin-pepper-change-in-prod".into());
        let audit_secret = env::var("KUOTA_AUDIT_SECRET")
            .unwrap_or_else(|_| "kuota-rust-dev-audit-secret-change-in-prod".into());
        let admin_token = env::var("KUOTA_ADMIN_TOKEN")
            .unwrap_or_else(|_| "kuota-rust-dev-admin-token-0123456789abcdef".into());
        let max_sse_connections = env::var("KUOTA_MAX_SSE_CONNECTIONS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10_000);
        let web_dist_dir = env::var("KUOTA_WEB_DIST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("crates/kuota-web/dist"));

        Self {
            host,
            port,
            public_origin,
            database_url,
            migrate_database_url,
            migrations_dir,
            sandbox,
            session_secret,
            pin_pepper,
            audit_secret,
            admin_token,
            max_sse_connections,
            web_dist_dir,
            reniec_api_token: opt_env("KUOTA_RENIEC_API_TOKEN"),
            reniec_provider: env::var("KUOTA_RENIEC_PROVIDER")
                .ok()
                .map(|s| s.trim().to_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "DECOLECTA".into()),
            didit_api_key: opt_env("DIDIT_API_KEY"),
            didit_workflow_id: opt_env("DIDIT_WORKFLOW_ID"),
            didit_webhook_secret: opt_env("DIDIT_WEBHOOK_SECRET"),
            didit_callback_url: opt_env("DIDIT_CALLBACK_URL"),
            didit_per_merchant_daily_cap: env::var("DIDIT_PER_MERCHANT_DAILY_CAP")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&n| n >= 1)
                .unwrap_or(3),
            didit_global_daily_cap: env::var("DIDIT_GLOBAL_DAILY_CAP")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&n| n >= 1)
                .unwrap_or(100),
            face_vision_url: opt_env("FACE_VISION_URL"),
            face_vision_hmac_secret: opt_env("FACE_VISION_HMAC_SECRET"),
            face_match_enabled: env::var("FACE_MATCH_ENABLED")
                .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
                .unwrap_or(false),
            face_match_mode: {
                let enabled = env::var("FACE_MATCH_ENABLED")
                    .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
                    .unwrap_or(false);
                if !enabled {
                    "off".into()
                } else {
                    match env::var("FACE_MATCH_MODE")
                        .unwrap_or_else(|_| "shadow".into())
                        .trim()
                        .to_ascii_lowercase()
                        .as_str()
                    {
                        "enforce" => "enforce".into(),
                        "off" => "off".into(),
                        _ => "shadow".into(),
                    }
                }
            },
            face_match_model: opt_env("FACE_MATCH_MODEL").unwrap_or_else(|| "Facenet512".into()),
            face_match_detector: opt_env("FACE_MATCH_DETECTOR")
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| "yunet".into()),
            face_auto_threshold: env::var("FACE_AUTO_THRESHOLD")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&x: &f64| x.is_finite() && x > 0.0 && x < 2.0)
                .unwrap_or(0.30),
            face_reject_threshold: env::var("FACE_REJECT_THRESHOLD")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&x: &f64| x.is_finite() && x > 0.0 && x <= 2.0)
                .unwrap_or(0.45),
            face_per_merchant_daily_cap: env::var("FACE_PER_MERCHANT_DAILY_CAP")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&n| n >= 1)
                .unwrap_or(3),
            face_global_daily_cap: env::var("FACE_GLOBAL_DAILY_CAP")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&n| n >= 1)
                .unwrap_or(100),
            whatsapp_verify_token: opt_env("WHATSAPP_VERIFY_TOKEN")
                .unwrap_or_else(|| "kuota_verify_token_2026".into()),
            whatsapp_app_secret: opt_env("WHATSAPP_APP_SECRET").or_else(|| opt_env("META_APP_SECRET")),
            whatsapp_phone_number_id: opt_env("WHATSAPP_PHONE_NUMBER_ID"),
            whatsapp_access_token: opt_env("WHATSAPP_ACCESS_TOKEN"),
            gemini_api_key: opt_env("GEMINI_API_KEY"),
            pay360_api_key: opt_env("KUOTA_360PAY_API_KEY"),
            livekit_url: opt_env("LIVEKIT_URL").unwrap_or_else(|| "wss://cx.kuota.pro".into()),
            livekit_api_key: opt_env("LIVEKIT_API_KEY"),
            livekit_api_secret: opt_env("LIVEKIT_API_SECRET"),
            android_package: opt_env("KUOTA_ANDROID_PACKAGE")
                .unwrap_or_else(|| "pe.kuota.app".into()),
            android_sha256_fingerprints: {
                let raw = opt_env("KUOTA_ANDROID_SHA256_CERT_FINGERPRINTS").unwrap_or_else(|| {
                    "a6ac9d5ded5acd7879eb0821a868ff175eefe19148c39bd415a3bae9c8645f32".into()
                });
                raw.split([',', ';', ' '])
                    .filter_map(normalize_sha256_fingerprint)
                    .collect()
            },
            sentry_dsn: opt_env("SENTRY_DSN"),
        }
    }

    pub fn didit_live(&self) -> bool {
        self.didit_api_key.is_some() && self.didit_workflow_id.is_some()
    }

    pub fn whatsapp_live(&self) -> bool {
        self.whatsapp_phone_number_id.is_some() && self.whatsapp_access_token.is_some()
    }

    pub fn livekit_live(&self) -> bool {
        self.livekit_api_key.is_some() && self.livekit_api_secret.is_some()
    }
}
