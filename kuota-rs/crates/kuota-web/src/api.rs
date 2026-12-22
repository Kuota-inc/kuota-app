use gloo_net::http::Request;
use kuota_core::domain::*;
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

const TOKEN_KEY: &str = "kuota.rust.token";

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
    let mut req = Request::get(path);
    if let Some(tok) = token {
        req = req.header("Authorization", &format!("Bearer {tok}"));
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
    let mut req = Request::post(path);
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

pub async fn put_json<B: Serialize, T: DeserializeOwned>(
    path: &str,
    token: Option<&str>,
    body: &B,
) -> Result<T, String> {
    let mut req = Request::put(path);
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
    let resp = Request::delete(path)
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
    let _ = Request::post("/api/v1/auth/logout")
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
