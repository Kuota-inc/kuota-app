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

    let mut res = next.run(req).await;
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
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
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

pub async fn require_session(
    state: &AppState,
    headers: &axum::http::HeaderMap,
    expected_role: UserRole,
) -> Result<String, Response> {
    let token = extract_bearer(headers).ok_or_else(|| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "UNAUTHORIZED",
            "Debes iniciar sesión para acceder a este recurso.",
        )
    })?;
    let st = state.store.read().await;
    let sess = st.sessions.get(&token).ok_or_else(|| {
        api_error(
            StatusCode::UNAUTHORIZED,
            "SESSION_INVALID",
            "Tu sesión venció o no es válida. Vuelve a iniciar sesión.",
        )
    })?;
    if sess.role != expected_role {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "ROLE_MISMATCH",
            "Tu perfil actual no tiene acceso a esta operación.",
        ));
    }
    Ok(sess.subject_id.clone())
}
