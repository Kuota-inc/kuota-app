use gloo_net::http::Request;
use kuota_core::domain::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

const TOKEN_KEY: &str = "kuota.rust.token";
const ADMIN_TOKEN_KEY: &str = "kuota.rust.admin_token";
const API_BASE_KEY: &str = "kuota.rust.api_base";

/// Resuelve el origen de la API (`""` en web servida por `kuota-server`, o URL HTTPS de Railway en el APK Android).
pub fn api_base() -> String {
    if let Some(win) = web_sys::window() {
        if let Ok(Some(st)) = win.local_storage()
            && let Ok(Some(v)) = st.get_item(API_BASE_KEY)
        {
            let trimmed = v.trim().trim_end_matches('/');
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if let Some(doc) = win.document()
            && let Ok(Some(el)) = doc.query_selector("meta[name='kuota-api-base']")
            && let Some(content) = el.get_attribute("content")
        {
            let trimmed = content.trim().trim_end_matches('/');
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

pub fn api_url(path: &str) -> String {
    let base = api_base();
    if base.is_empty() || path.starts_with("http://") || path.starts_with("https://") {
        path.to_string()
    } else {
        format!("{base}{path}")
    }
}

pub fn save_token(token: &str) {
    if let Some(st) = web_sys::window().and_then(|w| w.session_storage().ok()).flatten() {
        let _ = st.set_item(TOKEN_KEY, token);
    }
}

pub fn load_saved_token() -> Option<String> {
    web_sys::window()
        .and_then(|w| w.session_storage().ok())
        .flatten()
        .and_then(|st| st.get_item(TOKEN_KEY).ok())
        .flatten()
        .filter(|s| !s.is_empty())
}

pub fn clear_saved_token() {
    if let Some(st) = web_sys::window().and_then(|w| w.session_storage().ok()).flatten() {
        let _ = st.remove_item(TOKEN_KEY);
    }
}

pub fn save_admin_token(token: &str) {
    if let Some(st) = web_sys::window().and_then(|w| w.session_storage().ok()).flatten() {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            let _ = st.remove_item(ADMIN_TOKEN_KEY);
        } else {
            let _ = st.set_item(ADMIN_TOKEN_KEY, trimmed);
        }
    }
}

pub fn load_admin_token() -> Option<String> {
    web_sys::window()
        .and_then(|w| w.session_storage().ok())
        .flatten()
        .and_then(|st| st.get_item(ADMIN_TOKEN_KEY).ok())
        .flatten()
        .filter(|s| !s.is_empty())
}

async fn parse_resp<T: DeserializeOwned>(resp: gloo_net::http::Response) -> Result<T, String> {
    if resp.ok() {
        resp.json::<T>()
            .await
            .map_err(|e| format!("Respuesta inválida del servidor: {e}"))
    } else {
        let err_env = resp.json::<ApiErrorEnvelope>().await.ok();
        Err(err_env
            .map(|e| e.error.message)
            .unwrap_or_else(|| format!("Error HTTP {}", resp.status())))
    }
}

pub async fn get_json<T: DeserializeOwned>(path: &str, token: Option<&str>) -> Result<T, String> {
    get_json_admin(path, token, None).await
}

pub async fn get_json_admin<T: DeserializeOwned>(
    path: &str,
    token: Option<&str>,
    admin_token: Option<&str>,
) -> Result<T, String> {
    let url = api_url(path);
    let mut req = Request::get(&url);
    if let Some(tok) = token {
        req = req.header("Authorization", &format!("Bearer {tok}"));
    }
    if let Some(admin) = admin_token.filter(|s| !s.trim().is_empty()) {
        req = req.header("X-Admin-Token", admin.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Sin conexión con Kuota Rust: {e}"))?;
    parse_resp(resp).await
}

pub async fn post_json<B: Serialize, T: DeserializeOwned>(
    path: &str,
    token: Option<&str>,
    body: &B,
) -> Result<T, String> {
    post_json_admin(path, token, None, body).await
}

pub async fn post_json_admin<B: Serialize, T: DeserializeOwned>(
    path: &str,
    token: Option<&str>,
    admin_token: Option<&str>,
    body: &B,
) -> Result<T, String> {
    let url = api_url(path);
    let mut req = Request::post(&url);
    if let Some(tok) = token {
        req = req.header("Authorization", &format!("Bearer {tok}"));
    }
    if let Some(admin) = admin_token.filter(|s| !s.trim().is_empty()) {
        req = req.header("X-Admin-Token", admin.trim());
    }
    let resp = req
        .json(body)
        .map_err(|e| format!("Error serializando datos: {e}"))?
        .send()
        .await
        .map_err(|e| format!("Sin conexión con Kuota Rust: {e}"))?;
    parse_resp(resp).await
}

pub async fn put_json<B: Serialize, T: DeserializeOwned>(
    path: &str,
    token: Option<&str>,
    body: &B,
) -> Result<T, String> {
    let url = api_url(path);
    let mut req = Request::put(&url);
    if let Some(tok) = token {
        req = req.header("Authorization", &format!("Bearer {tok}"));
    }
    let resp = req
        .json(body)
        .map_err(|e| format!("Error serializando datos: {e}"))?
        .send()
        .await
        .map_err(|e| format!("Sin conexión con Kuota Rust: {e}"))?;
    parse_resp(resp).await
}

pub async fn delete_req(path: &str, token: &str) -> Result<(), String> {
    let url = api_url(path);
    let resp = Request::delete(&url)
        .header("Authorization", &format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| format!("Error de red: {e}"))?;
    if resp.ok() {
        Ok(())
    } else {
        Err(format!("Error HTTP {}", resp.status()))
    }
}

pub async fn get_me(token: &str) -> Result<AuthResponse, String> {
    get_json("/api/v1/auth/me", Some(token)).await
}

pub async fn logout(token: &str) -> Result<(), String> {
    let url = api_url("/api/v1/auth/logout");
    let _ = Request::post(&url)
        .header("Authorization", &format!("Bearer {token}"))
        .send()
        .await;
    Ok(())
}

pub async fn login(role: UserRole, phone: &str, pin: &str) -> Result<AuthResponse, String> {
    post_json(
        "/api/v1/auth/login",
        None,
        &serde_json::json!({ "role": role, "phone": phone, "pin": pin }),
    )
    .await
}

pub async fn register_account(payload: Value) -> Result<AuthResponse, String> {
    post_json("/api/v1/auth/register", None, &payload).await
}

pub async fn get_deep_health() -> Result<DeepHealthResponse, String> {
    get_json("/api/v1/health/deep", None).await
}
