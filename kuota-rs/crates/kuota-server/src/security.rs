use crate::state::AppState;
use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderName, HeaderValue, Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use kuota_core::domain::{ApiErrorBody, ApiErrorEnvelope, UserRole};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(ApiErrorEnvelope {
            error: ApiErrorBody {
                code: code.to_string(),
                message: message.into(),
            },
        }),
    )
        .into_response()
}

pub async fn security_headers_and_rate_limit(
    State(state): State<Arc<AppState>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let req_id = req
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("req_{}", Uuid::new_v4().simple()));

    // Rate limit básico por IP/token (240 req/minuto por cliente)
    let client_key = req
        .headers()
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .unwrap_or("local")
        .trim()
        .to_string();

    {
        let mut map = state.rate_limits.write().await;
        let now = Instant::now();
        let entry = map.entry(client_key).or_insert((0, now));
        if now.duration_since(entry.1) >= Duration::from_secs(60) {
            *entry = (1, now);
        } else {
            entry.0 += 1;
            if entry.0 > 300 {
                return api_error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "RATE_LIMITED",
                    "Demasiadas solicitudes. Espera unos segundos e inténtalo de nuevo.",
                );
            }
        }
    }

    let method_str = req.method().to_string();
    let path_str = req.uri().path().to_string();
    let mut res = next.run(req).await;
    if res.status().is_server_error()
        && let Some(ref dsn) = state.config.sentry_dsn
    {
        spawn_sentry_envelope(
            state.http.clone(),
            dsn.clone(),
            req_id.clone(),
            method_str,
            path_str,
            res.status().as_u16(),
        );
    }
    let headers = res.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&req_id) {
        headers.insert(HeaderName::from_static("x-request-id"), val);
    }
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000; includeSubDomains; preload"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' https: data: blob:; media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' https://kuota-app-production.up.railway.app https://app.kuota.pro https://us.i.posthog.com https://*.posthog.com; frame-ancestors 'none'; base-uri 'self'",
        ),
    );
    res
}

pub fn extract_bearer(headers: &axum::http::HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
        && let Some(tok) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer "))
    {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    for key in ["x-merchant-token", "x-buyer-token"] {
        if let Some(v) = headers.get(key).and_then(|v| v.to_str().ok()) {
            let t = v.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

pub fn extract_role_token(headers: &axum::http::HeaderMap, expected_role: UserRole) -> Option<String> {
    let preferred = match expected_role {
        UserRole::Merchant => ["x-merchant-token", "authorization", "x-buyer-token"],
        UserRole::Buyer => ["x-buyer-token", "authorization", "x-merchant-token"],
    };
    for key in preferred {
        if let Some(raw) = headers.get(key).and_then(|v| v.to_str().ok()) {
            let trimmed = if key == "authorization" {
                raw.strip_prefix("Bearer ")
                    .or_else(|| raw.strip_prefix("bearer "))
                    .unwrap_or("")
                    .trim()
            } else {
                raw.trim()
            };
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub async fn require_session(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    expected_role: UserRole,
) -> Result<String, Response> {
    let token = extract_role_token(headers, expected_role)
        .or_else(|| extract_bearer(headers))
        .ok_or_else(|| {
            let code = match expected_role {
                UserRole::Merchant => "MERCHANT_AUTH_REQUIRED",
                UserRole::Buyer => "BUYER_AUTH_REQUIRED",
            };
            api_error(
                StatusCode::UNAUTHORIZED,
                code,
                "Debes iniciar sesión para acceder a este recurso.",
            )
        })?;
    {
        let st = state.store.read().await;
        if let Some(sess) = st.sessions.get(&token) {
            if sess.role != expected_role {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "ROLE_MISMATCH",
                    "Tu perfil actual no tiene acceso a esta operación.",
                ));
            }
            return Ok(sess.subject_id.clone());
        }
    }
    // Fallback inmediato a PostgreSQL en arranque en frío si la hidratación en segundo plano aún no terminó
    if let Some(ref pool) = state.pg_pool
        && let Some(sess) = crate::db::load_document::<crate::state::SessionRecord>(pool, "sessions", &token).await
    {
        if sess.role != expected_role {
            return Err(api_error(
                StatusCode::FORBIDDEN,
                "ROLE_MISMATCH",
                "Tu perfil actual no tiene acceso a esta operación.",
            ));
        }
        let sid = sess.subject_id.clone();
        state.store.write().await.sessions.insert(token, sess);
        return Ok(sid);
    }
    let code = match expected_role {
        UserRole::Merchant => "MERCHANT_AUTH_REQUIRED",
        UserRole::Buyer => "BUYER_AUTH_REQUIRED",
    };
    Err(api_error(
        StatusCode::UNAUTHORIZED,
        code,
        "Tu sesión venció o no es válida. Vuelve a iniciar sesión.",
    ))
}

/// Protege acciones administrativas de Kuota Office (ej. aprobación KYC manual y cambios de plan):
/// - Fuera de sandbox (`KUOTA_SANDBOX=0`), exige `x-admin-token` o `Authorization: Bearer <KUOTA_ADMIN_TOKEN>`.
/// - En sandbox, valida el token si se envía, permitiendo pruebas locales desde Kuota Web cuando se omite.
pub fn require_admin_in_prod(
    state: &AppState,
    headers: &axum::http::HeaderMap,
) -> Result<(), Response> {
    let supplied = headers
        .get("x-admin-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| extract_bearer(headers));

    match supplied {
        Some(tok) => {
            if kuota_crypto::safe_equal(&tok, &state.config.admin_token) {
                Ok(())
            } else {
                Err(api_error(
                    StatusCode::UNAUTHORIZED,
                    "ADMIN_AUTH_INVALID",
                    "Token administrativo inválido para Kuota Office.",
                ))
            }
        }
        None if !state.config.sandbox => Err(api_error(
            StatusCode::UNAUTHORIZED,
            "ADMIN_AUTH_REQUIRED",
            "Se requiere X-Admin-Token válido para acciones administrativas en producción.",
        )),
        None => Ok(()),
    }
}

/// Exige `X-Admin-Token` o `Authorization: Bearer <KUOTA_ADMIN_TOKEN>` en todos los entornos.
pub fn require_admin(state: &AppState, headers: &axum::http::HeaderMap) -> Result<(), Response> {
    let candidate = headers
        .get("x-admin-token")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
                .map(|s| s.trim().to_string())
        });
    if let Some(tok) = candidate
        && !tok.is_empty()
        && kuota_crypto::safe_equal(&tok, &state.config.admin_token)
    {
        return Ok(());
    }
    Err(api_error(
        StatusCode::UNAUTHORIZED,
        "ADMIN_AUTH_REQUIRED",
        "Se requiere token de administración válido para esta operación.",
    ))
}

/// Envía eventos HTTP 5xx a Sentry vía Envelope API en Rust puro (sin PII) cuando `SENTRY_DSN` está configurado.
fn spawn_sentry_envelope(
    http: reqwest::Client,
    dsn: String,
    request_id: String,
    method: String,
    path: String,
    status: u16,
) {
    tokio::spawn(async move {
        let Ok(parsed) = reqwest::Url::parse(&dsn) else {
            return;
        };
        let public_key = parsed.username();
        let Some(host) = parsed.host_str() else {
            return;
        };
        let project_id = parsed.path().trim_matches('/');
        if public_key.is_empty() || project_id.is_empty() {
            return;
        }
        let envelope_url = format!(
            "{}://{}/api/{}/envelope/",
            parsed.scheme(),
            host,
            project_id
        );
        let event_id = Uuid::new_v4().simple().to_string();
        let sent_at = chrono::Utc::now().to_rfc3339();
        let header_line = serde_json::json!({
            "event_id": event_id,
            "sent_at": sent_at,
            "dsn": dsn
        });
        let item_header = serde_json::json!({ "type": "event" });
        let event_body = serde_json::json!({
            "event_id": event_id,
            "level": "error",
            "platform": "rust",
            "release": format!("kuota-server@{}", kuota_core::KUOTA_API_VERSION),
            "message": format!("HTTP {status} on {method} {path}"),
            "tags": {
                "engine": "kuota-rust-axum",
                "http_status": status.to_string(),
                "request_id": request_id
            }
        });
        let payload = format!("{header_line}\n{item_header}\n{event_body}\n");
        let auth = format!("Sentry sentry_version=7, sentry_key={public_key}, sentry_client=kuota-rust/5.24");
        let _ = http
            .post(&envelope_url)
            .header("Content-Type", "application/x-sentry-envelope")
            .header("X-Sentry-Auth", auth)
            .body(payload)
            .send()
            .await;
    });
}
