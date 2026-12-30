use std::env;
use std::path::PathBuf;

fn opt_lookup<F>(lookup: &F, key: &str) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    lookup(key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_truthy(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn is_explicit_prod(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "production" | "prod" | "live"
    )
}

fn is_explicit_non_prod(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "development" | "dev" | "test" | "testing" | "local" | "staging" | "preview"
    )
}

/// Detecta si el backend Rust corre en producción.
/// - `KUOTA_ENV` tiene prioridad explícita (`production`/`prod`/`live` vs `development`/`staging`/`test`/`local`).
/// - Luego `NODE_ENV`, `APP_ENV`, `RUST_ENV`.
/// - Luego variables nativas de entornos gestionados (`RAILWAY_ENVIRONMENT`, `RAILWAY_ENVIRONMENT_NAME`,
///   `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_PUBLIC_DOMAIN`, `K_SERVICE`, `FLY_APP_NAME`).
/// - Si no hay señal explícita no productiva, un binario `--release` (`is_release_build == true`)
///   se trata como producción (fail-safe para contenedores Docker/Railway).
pub fn detect_is_prod<F>(lookup: &F, is_release_build: bool) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(v) = opt_lookup(lookup, "KUOTA_ENV") {
        if is_explicit_prod(&v) {
            return true;
        }
        if is_explicit_non_prod(&v) {
            return false;
        }
    }

    for key in ["NODE_ENV", "APP_ENV", "RUST_ENV"] {
        if let Some(v) = opt_lookup(lookup, key) {
            if is_explicit_prod(&v) {
                return true;
            }
            if is_explicit_non_prod(&v) {
                return false;
            }
        }
    }

    for key in ["RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME"] {
        if let Some(v) = opt_lookup(lookup, key) {
            if is_explicit_prod(&v) {
                return true;
            }
            if is_explicit_non_prod(&v) {
                return false;
            }
        }
    }

    if opt_lookup(lookup, "RAILWAY_ENVIRONMENT_ID").is_some()
        || opt_lookup(lookup, "RAILWAY_PROJECT_ID").is_some()
        || opt_lookup(lookup, "RAILWAY_SERVICE_ID").is_some()
        || opt_lookup(lookup, "RAILWAY_PUBLIC_DOMAIN").is_some()
        || opt_lookup(lookup, "K_SERVICE").is_some()
        || opt_lookup(lookup, "FLY_APP_NAME").is_some()
    {
        return true;
    }

    is_release_build
}

#[derive(Debug, Clone)]
pub struct LaunchFeatureFlags {
    pub cx_voice: bool,
    pub openpay: bool,
    pub openwa: bool,
    pub face_match: bool,
    pub tiktok: bool,
    pub office: bool,
    pub archify: bool,
    pub credit: bool,
}

impl LaunchFeatureFlags {
    pub fn from_env(is_prod: bool) -> Self {
        Self::from_lookup(&|k| env::var(k).ok(), is_prod)
    }

    pub fn from_lookup<F>(lookup: &F, is_prod: bool) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let flag = |name: &str, default_non_prod: bool| -> bool {
            match opt_lookup(lookup, name).as_deref() {
                Some(v) if is_truthy(v) => true,
                Some("0") | Some("false") | Some("FALSE") | Some("no") | Some("off") => false,
                _ => {
                    if is_prod {
                        false
                    } else {
                        default_non_prod
                    }
                }
            }
        };
        Self {
            cx_voice: flag("KUOTA_FEATURE_CX_VOICE", true),
            openpay: flag("KUOTA_FEATURE_OPENPAY", true),
            openwa: flag("KUOTA_FEATURE_OPENWA", false),
            face_match: flag("KUOTA_FEATURE_FACE_MATCH", true),
            tiktok: flag("KUOTA_FEATURE_TIKTOK", false),
            office: flag("KUOTA_FEATURE_OFFICE", true),
            archify: flag("KUOTA_FEATURE_ARCHIFY", true),
            credit: flag("KUOTA_FEATURE_CREDIT", true),
        }
    }

    pub fn all_off_production_defaults() -> Self {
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

    pub fn all_on_for_tests() -> Self {
        Self {
            cx_voice: true,
            openpay: true,
            openwa: false,
            face_match: true,
            tiktok: false,
            office: true,
            archify: true,
            credit: true,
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
    pub features: LaunchFeatureFlags,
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
    pub whatsapp_graph_base_url: String,
    pub whatsapp_otp_template_name: String,
    pub whatsapp_otp_template_lang: String,
    pub whatsapp_otp_use_template: bool,
    pub whatsapp_otp_template_has_button: bool,
    pub whatsapp_otp_sms_fallback: bool,
    pub twilio_account_sid: Option<String>,
    pub twilio_auth_token: Option<String>,
    pub twilio_from_number: Option<String>,
    pub twilio_api_base_url: String,
    pub otp_global_daily_cap: u32,
    pub sms_daily_budget_usd_micros: i64,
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
        Self::from_lookup(|k| env::var(k).ok(), !cfg!(debug_assertions))
    }

    pub fn from_lookup<F>(lookup: F, is_release_build: bool) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let host = opt_lookup(&lookup, "HOST").unwrap_or_else(|| "0.0.0.0".into());
        let port = opt_lookup(&lookup, "PORT")
            .and_then(|v| v.parse().ok())
            .unwrap_or(8080);
        let public_origin = opt_lookup(&lookup, "KUOTA_PUBLIC_ORIGIN")
            .unwrap_or_else(|| format!("http://127.0.0.1:{port}"));
        let database_url = opt_lookup(&lookup, "DATABASE_URL");
        let migrate_database_url = opt_lookup(&lookup, "MIGRATE_DATABASE_URL");
        let migrations_dir = opt_lookup(&lookup, "KUOTA_MIGRATIONS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let local = PathBuf::from("migrations");
                if local.is_dir() {
                    local
                } else {
                    PathBuf::from("../backend/migrations")
                }
            });
        let is_prod = detect_is_prod(&lookup, is_release_build);
        let sandbox_env = opt_lookup(&lookup, "KUOTA_SANDBOX");
        let sandbox_requested = sandbox_env.as_deref().map(is_truthy).unwrap_or(false);
        let sandbox_blocked = is_prod && sandbox_requested;
        if sandbox_blocked {
            tracing::error!(
                sandbox_blocked = true,
                "[CRITICAL] KUOTA_SANDBOX habilitado en producción. El proceso arranca en modo degradado y rechazará con 503 cualquier endpoint de pagos y los endpoints de salud."
            );
        }
        // Fail-closed: sandbox apagado por defecto siempre (especialmente en producción).
        // Solo se habilita fuera de producción cuando KUOTA_SANDBOX=1/true se define explícitamente.
        let sandbox = if is_prod { false } else { sandbox_requested };
        let features = LaunchFeatureFlags::from_lookup(&lookup, is_prod);
        let session_secret = opt_lookup(&lookup, "KUOTA_SESSION_SECRET")
            .unwrap_or_else(|| "kuota-rust-dev-session-secret-change-in-prod".into());
        let pin_pepper = opt_lookup(&lookup, "KUOTA_PIN_PEPPER")
            .unwrap_or_else(|| "kuota-rust-dev-pin-pepper-change-in-prod".into());
        let audit_secret = opt_lookup(&lookup, "KUOTA_AUDIT_SECRET")
            .unwrap_or_else(|| "kuota-rust-dev-audit-secret-change-in-prod".into());
        let admin_token = opt_lookup(&lookup, "KUOTA_ADMIN_TOKEN")
            .unwrap_or_else(|| "kuota-rust-dev-admin-token-0123456789abcdef".into());
        let max_sse_connections = opt_lookup(&lookup, "KUOTA_MAX_SSE_CONNECTIONS")
            .and_then(|v| v.parse().ok())
            .unwrap_or(10_000);
        let web_dist_dir = opt_lookup(&lookup, "KUOTA_WEB_DIST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("crates/kuota-web/dist"));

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
            reniec_api_token: opt_lookup(&lookup, "KUOTA_RENIEC_API_TOKEN"),
            reniec_provider: opt_lookup(&lookup, "KUOTA_RENIEC_PROVIDER")
                .map(|s| s.to_uppercase())
                .unwrap_or_else(|| "DECOLECTA".into()),
            didit_api_key: opt_lookup(&lookup, "DIDIT_API_KEY"),
            didit_workflow_id: opt_lookup(&lookup, "DIDIT_WORKFLOW_ID"),
            didit_webhook_secret: opt_lookup(&lookup, "DIDIT_WEBHOOK_SECRET"),
            didit_callback_url: opt_lookup(&lookup, "DIDIT_CALLBACK_URL"),
            didit_per_merchant_daily_cap: opt_lookup(&lookup, "DIDIT_PER_MERCHANT_DAILY_CAP")
                .and_then(|v| v.parse().ok())
                .filter(|&n: &u32| n > 0)
                .unwrap_or(3),
            didit_global_daily_cap: opt_lookup(&lookup, "DIDIT_GLOBAL_DAILY_CAP")
                .and_then(|v| v.parse().ok())
                .filter(|&n: &u32| n > 0)
                .unwrap_or(100),
            local_face_match_mode: opt_lookup(&lookup, "KUOTA_LOCAL_FACE_MATCH_MODE")
                .map(|s| s.to_uppercase())
                .filter(|s| matches!(s.as_str(), "OFF" | "SHADOW" | "PREFILTER"))
                .unwrap_or_else(|| "OFF".into()),
            face_worker_url: opt_lookup(&lookup, "KUOTA_FACE_WORKER_URL"),
            face_worker_secret: opt_lookup(&lookup, "KUOTA_FACE_WORKER_SECRET"),
            face_threshold_low: opt_lookup(&lookup, "KUOTA_FACE_THRESHOLD_LOW")
                .and_then(|v| v.parse::<f32>().ok())
                .filter(|v| *v > 0.05 && *v < 0.90)
                .unwrap_or(0.30),
            face_threshold_high: opt_lookup(&lookup, "KUOTA_FACE_THRESHOLD_HIGH")
                .and_then(|v| v.parse::<f32>().ok())
                .filter(|v| *v > 0.10 && *v < 0.95)
                .unwrap_or(0.45),
            face_worker_timeout_ms: opt_lookup(&lookup, "KUOTA_FACE_WORKER_TIMEOUT_MS")
                .and_then(|v| v.parse::<u64>().ok())
                .filter(|v| *v >= 500 && *v <= 30_000)
                .unwrap_or(5_000),
            whatsapp_verify_token: opt_lookup(&lookup, "WHATSAPP_VERIFY_TOKEN")
                .unwrap_or_else(|| "kuota_verify_token_2026".into()),
            whatsapp_app_secret: opt_lookup(&lookup, "WHATSAPP_APP_SECRET")
                .or_else(|| opt_lookup(&lookup, "META_APP_SECRET")),
            whatsapp_phone_number_id: opt_lookup(&lookup, "WHATSAPP_PHONE_NUMBER_ID"),
            whatsapp_access_token: opt_lookup(&lookup, "WHATSAPP_ACCESS_TOKEN"),
            whatsapp_graph_base_url: opt_lookup(&lookup, "WHATSAPP_GRAPH_BASE_URL")
                .unwrap_or_else(|| "https://graph.facebook.com/v21.0".into()),
            whatsapp_otp_template_name: opt_lookup(&lookup, "WHATSAPP_OTP_TEMPLATE_NAME")
                .unwrap_or_else(|| "kuota_otp_auth".into()),
            whatsapp_otp_template_lang: opt_lookup(&lookup, "WHATSAPP_OTP_TEMPLATE_LANG")
                .unwrap_or_else(|| "es".into()),
            whatsapp_otp_use_template: opt_lookup(&lookup, "WHATSAPP_OTP_USE_TEMPLATE")
                .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
                .unwrap_or(true),
            whatsapp_otp_template_has_button: opt_lookup(&lookup, "WHATSAPP_OTP_TEMPLATE_HAS_BUTTON")
                .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
                .unwrap_or(true),
            whatsapp_otp_sms_fallback: opt_lookup(&lookup, "WHATSAPP_OTP_SMS_FALLBACK")
                .as_deref()
                .map(is_truthy)
                .unwrap_or(false),
            twilio_account_sid: opt_lookup(&lookup, "TWILIO_ACCOUNT_SID"),
            twilio_auth_token: opt_lookup(&lookup, "TWILIO_AUTH_TOKEN"),
            twilio_from_number: opt_lookup(&lookup, "TWILIO_FROM_NUMBER"),
            twilio_api_base_url: opt_lookup(&lookup, "TWILIO_API_BASE_URL")
                .unwrap_or_else(|| "https://api.twilio.com/2010-04-01".into()),
            otp_global_daily_cap: opt_lookup(&lookup, "KUOTA_OTP_GLOBAL_DAILY_CAP")
                .and_then(|v| v.parse().ok())
                .unwrap_or(2_000),
            sms_daily_budget_usd_micros: opt_lookup(&lookup, "KUOTA_SMS_DAILY_BUDGET_USD")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| (v * 1_000_000.0).round() as i64)
                .unwrap_or(5_000_000),
            gemini_api_key: opt_lookup(&lookup, "GEMINI_API_KEY"),
            pay360_api_key: opt_lookup(&lookup, "KUOTA_360PAY_API_KEY"),
            pay360_base_url: opt_lookup(&lookup, "KUOTA_360PAY_BASE_URL")
                .unwrap_or_else(|| "https://sandbox.api.360pay.pe/v1".into()),
            livekit_url: opt_lookup(&lookup, "LIVEKIT_URL")
                .unwrap_or_else(|| "wss://cx.kuota.pro".into()),
            livekit_api_key: opt_lookup(&lookup, "LIVEKIT_API_KEY"),
            livekit_api_secret: opt_lookup(&lookup, "LIVEKIT_API_SECRET"),
            android_package: opt_lookup(&lookup, "KUOTA_ANDROID_PACKAGE")
                .unwrap_or_else(|| "pe.kuota.app".into()),
            android_sha256_fingerprints: {
                let raw = opt_lookup(&lookup, "KUOTA_ANDROID_SHA256_CERT_FINGERPRINTS")
                    .unwrap_or_else(|| {
                        "a6ac9d5ded5acd7879eb0821a868ff175eefe19148c39bd415a3bae9c8645f32".into()
                    });
                raw.split([',', ';', ' '])
                    .filter_map(normalize_sha256_fingerprint)
                    .collect()
            },
            sentry_dsn: opt_lookup(&lookup, "SENTRY_DSN"),
        }
    }

    pub fn didit_live(&self) -> bool {
        self.didit_api_key.is_some() && self.didit_workflow_id.is_some()
    }

    pub fn whatsapp_live(&self) -> bool {
        self.whatsapp_phone_number_id.is_some() && self.whatsapp_access_token.is_some()
    }

    pub fn twilio_live(&self) -> bool {
        self.twilio_account_sid.is_some()
            && self.twilio_auth_token.is_some()
            && self.twilio_from_number.is_some()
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
    use super::*;
    use std::collections::HashMap;

    fn cfg_from(pairs: &[(&str, &str)], is_release_build: bool) -> AppConfig {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        AppConfig::from_lookup(|k| map.get(k).cloned(), is_release_build)
    }

    #[test]
    fn sandbox_is_off_by_default_in_production_and_when_env_missing() {
        // Railway producción sin NODE_ENV ni KUOTA_SANDBOX -> prod, sandbox apagado
        let rail = cfg_from(&[("RAILWAY_ENVIRONMENT", "production")], false);
        assert!(rail.is_prod);
        assert!(!rail.sandbox);
        assert!(!rail.sandbox_blocked);

        // Contenedor release sin variables de entorno -> prod, sandbox apagado
        let rel = cfg_from(&[], true);
        assert!(rel.is_prod);
        assert!(!rel.sandbox);
        assert!(!rel.sandbox_blocked);

        // NODE_ENV=production sin KUOTA_SANDBOX -> prod, sandbox apagado
        let prod = cfg_from(&[("NODE_ENV", "production")], false);
        assert!(prod.is_prod);
        assert!(!prod.sandbox);
        assert!(!prod.sandbox_blocked);

        // Desarrollo local sin KUOTA_SANDBOX -> fail-closed (no más unwrap_or(true))
        let dev = cfg_from(&[], false);
        assert!(!dev.is_prod);
        assert!(!dev.sandbox);
        assert!(!dev.sandbox_blocked);
    }

    #[test]
    fn sandbox_requested_in_production_sets_sandbox_blocked_and_keeps_sandbox_off() {
        for val in ["1", "true", "TRUE"] {
            let cfg = cfg_from(
                &[("RAILWAY_ENVIRONMENT_NAME", "production"), ("KUOTA_SANDBOX", val)],
                true,
            );
            assert!(cfg.is_prod);
            assert!(!cfg.sandbox);
            assert!(cfg.sandbox_blocked);
        }
    }

    #[test]
    fn sandbox_can_only_be_enabled_explicitly_outside_production() {
        let dev_sbx = cfg_from(&[("KUOTA_SANDBOX", "1")], false);
        assert!(!dev_sbx.is_prod);
        assert!(dev_sbx.sandbox);
        assert!(!dev_sbx.sandbox_blocked);

        let staging_sbx = cfg_from(
            &[("RAILWAY_ENVIRONMENT_NAME", "staging"), ("KUOTA_SANDBOX", "true")],
            true,
        );
        assert!(!staging_sbx.is_prod);
        assert!(staging_sbx.sandbox);
        assert!(!staging_sbx.sandbox_blocked);
    }
}
