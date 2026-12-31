use std::env;
use std::path::PathBuf;

fn opt_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Producción si `NODE_ENV` o `KUOTA_ENV` valen `production`, o si Railway reporta el entorno
/// `production` (`RAILWAY_ENVIRONMENT_NAME`). El servicio Rust en Railway no define `NODE_ENV`,
/// así que sin la señal de Railway el modo lanzamiento quedaría inactivo en producción.
pub fn detect_production(node_env: Option<&str>, kuota_env: Option<&str>, railway_env: Option<&str>) -> bool {
    [node_env, kuota_env, railway_env]
        .into_iter()
        .flatten()
        .any(|v| v.trim().eq_ignore_ascii_case("production"))
}

fn feature_flag_env(key: &str, default_on: bool) -> bool {
    match opt_env(key).map(|v| v.to_lowercase()).as_deref() {
        Some("1" | "true" | "on") => true,
        Some("0" | "false" | "off") => false,
        _ => default_on,
    }
}

#[derive(Debug, Clone)]
pub struct LaunchFeatures {
    pub cx_voice: bool,
    pub openpay: bool,
    pub openwa: bool,
    pub face_match: bool,
    pub tiktok: bool,
    pub office: bool,
    pub archify: bool,
    pub credit: bool,
}

impl LaunchFeatures {
    pub fn from_env(is_prod: bool) -> Self {
        let default_on = !is_prod;
        Self {
            cx_voice: feature_flag_env("KUOTA_FEATURE_CX_VOICE", default_on),
            openpay: feature_flag_env("KUOTA_FEATURE_OPENPAY", default_on),
            openwa: feature_flag_env("KUOTA_FEATURE_OPENWA", default_on),
            face_match: feature_flag_env("KUOTA_FEATURE_FACE_MATCH", default_on),
            tiktok: feature_flag_env("KUOTA_FEATURE_TIKTOK", default_on),
            office: feature_flag_env("KUOTA_FEATURE_OFFICE", default_on),
            archify: feature_flag_env("KUOTA_FEATURE_ARCHIFY", default_on),
            credit: feature_flag_env("KUOTA_FEATURE_CREDIT", default_on),
        }
    }

    pub fn all_enabled() -> Self {
        Self {
            cx_voice: true,
            openpay: true,
            openwa: true,
            face_match: true,
            tiktok: true,
            office: true,
            archify: true,
            credit: true,
        }
    }

    pub fn launch_defaults() -> Self {
        Self {
            cx_voice: false,
            openpay: false,
            openwa: false,
            face_match: false,
            tiktok: false,
            office: false,
            archify: false,
            credit: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub public_origin: String,
    pub database_url: Option<String>,
    pub migrate_database_url: Option<String>,
    pub migrations_dir: PathBuf,
    pub is_prod: bool,
    pub sandbox: bool,
    pub sandbox_blocked: bool,
    pub features: LaunchFeatures,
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
    pub didit_per_merchant_daily_cap: u32,
    pub didit_global_daily_cap: u32,
    pub local_face_match_mode: String,
    pub face_worker_url: Option<String>,
    pub face_worker_secret: Option<String>,
    pub face_threshold_low: f32,
    pub face_threshold_high: f32,
    pub face_worker_timeout_ms: u64,
    pub whatsapp_verify_token: String,
    pub whatsapp_app_secret: Option<String>,
    pub whatsapp_phone_number_id: Option<String>,
    pub whatsapp_access_token: Option<String>,
    pub gemini_api_key: Option<String>,
    pub pay360_api_key: Option<String>,
    pub pay360_base_url: String,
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
        let is_prod = detect_production(
            opt_env("NODE_ENV").as_deref(),
            opt_env("KUOTA_ENV").as_deref(),
            opt_env("RAILWAY_ENVIRONMENT_NAME")
                .or_else(|| opt_env("RAILWAY_ENVIRONMENT"))
                .as_deref(),
        );
        // Cualquier valor de KUOTA_SANDBOX distinto de 0/false cuenta como "sandbox pedido".
        let sandbox_env_explicit_on = opt_env("KUOTA_SANDBOX")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or(false);
        let sandbox_blocked = is_prod && sandbox_env_explicit_on;
        let sandbox = if is_prod {
            false
        } else {
            env::var("KUOTA_SANDBOX")
                .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
                .unwrap_or(true)
        };
        let features = LaunchFeatures::from_env(is_prod);
        let pay360_base_url = opt_env("KUOTA_360PAY_BASE_URL")
            .unwrap_or_else(|| "https://sandbox.api.360pay.pe/v1".into());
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
            is_prod,
            sandbox,
            sandbox_blocked,
            features,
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
                .filter(|&n: &u32| n > 0)
                .unwrap_or(3),
            didit_global_daily_cap: env::var("DIDIT_GLOBAL_DAILY_CAP")
                .ok()
                .and_then(|v| v.parse().ok())
                .filter(|&n: &u32| n > 0)
                .unwrap_or(100),
            local_face_match_mode: opt_env("KUOTA_LOCAL_FACE_MATCH_MODE")
                .map(|s| s.to_uppercase())
                .filter(|s| matches!(s.as_str(), "OFF" | "SHADOW" | "PREFILTER"))
                .unwrap_or_else(|| "OFF".into()),
            face_worker_url: opt_env("KUOTA_FACE_WORKER_URL"),
            face_worker_secret: opt_env("KUOTA_FACE_WORKER_SECRET"),
            face_threshold_low: env::var("KUOTA_FACE_THRESHOLD_LOW")
                .ok()
                .and_then(|v| v.parse::<f32>().ok())
                .filter(|v| *v > 0.05 && *v < 0.90)
                .unwrap_or(0.30),
            face_threshold_high: env::var("KUOTA_FACE_THRESHOLD_HIGH")
                .ok()
                .and_then(|v| v.parse::<f32>().ok())
                .filter(|v| *v > 0.10 && *v < 0.95)
                .unwrap_or(0.45),
            face_worker_timeout_ms: env::var("KUOTA_FACE_WORKER_TIMEOUT_MS")
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .filter(|v| *v >= 500 && *v <= 30_000)
                .unwrap_or(5_000),
            whatsapp_verify_token: opt_env("WHATSAPP_VERIFY_TOKEN")
                .unwrap_or_else(|| "kuota_verify_token_2026".into()),
            whatsapp_app_secret: opt_env("WHATSAPP_APP_SECRET").or_else(|| opt_env("META_APP_SECRET")),
            whatsapp_phone_number_id: opt_env("WHATSAPP_PHONE_NUMBER_ID"),
            whatsapp_access_token: opt_env("WHATSAPP_ACCESS_TOKEN"),
            gemini_api_key: opt_env("GEMINI_API_KEY"),
            pay360_api_key: opt_env("KUOTA_360PAY_API_KEY"),
            pay360_base_url,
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

    pub fn payments_live(&self) -> bool {
        if self.pay360_api_key.is_none() {
            return false;
        }
        let lower = self.pay360_base_url.to_lowercase();
        !lower.contains("sandbox") && !lower.contains("localhost") && !lower.contains("127.0.0.1")
    }
}

#[cfg(test)]
mod tests {
    use super::detect_production;

    #[test]
    fn detects_production_from_node_kuota_or_railway() {
        assert!(detect_production(Some("production"), None, None));
        assert!(detect_production(None, Some("PRODUCTION"), None));
        // Railway en producción no define NODE_ENV: basta con RAILWAY_ENVIRONMENT_NAME.
        assert!(detect_production(None, None, Some("production")));
        assert!(!detect_production(None, None, None));
        assert!(!detect_production(Some("development"), Some("test"), Some("staging")));
    }
}
