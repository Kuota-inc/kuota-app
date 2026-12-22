//! Superficie 4 del Ecosistema Rust: Kuota CX (`kuota-cx` · Contact Center, Asterisk SIP & LiveKit WebRTC).
//! - Emisor nativo en Rust puro de tokens JWT HS256 oficiales de LiveKit (`video.roomJoin`, `canPublish`, `canSubscribe`).
//! - Wallboard en tiempo real, cola de llamadas, transcripción de voz y resolución asistida por Rocki Voice AI.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use kuota_core::domain::{CxCallRecord, CxOverview, LiveKitTokenResponse};
use kuota_crypto::{hmac_sha256_b64url, random_id};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

/// Genera un token JWT HS256 oficial compatible con LiveKit Server SDK sin dependencias C.
fn mint_livekit_jwt(api_key: &str, api_secret: &str, room: &str, identity: &str, ttl_secs: u64) -> String {
    let now = Utc::now().timestamp() as u64;
    let exp = now + ttl_secs;
    let header_b64 = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let claims = json!({
        "iss": api_key,
        "sub": identity,
        "nbf": now,
        "exp": exp,
        "name": identity,
        "video": {
            "roomJoin": true,
            "room": room,
            "canPublish": true,
            "canSubscribe": true,
            "canPublishData": true
        }
    });
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{claims_b64}");
    let sig_b64 = hmac_sha256_b64url(api_secret, signing_input.as_bytes());
    format!("{signing_input}.{sig_b64}")
}

pub async fn get_overview(State(state): State<Arc<AppState>>) -> Json<CxOverview> {
    let st = state.store.read().await;
    let active_calls = st
        .cx_calls
        .iter()
        .filter(|c| matches!(c.status.as_str(), "ACTIVE_AI" | "ACTIVE_AGENT"))
        .count();
    let queued_calls = st.cx_calls.iter().filter(|c| c.status == "QUEUED").count();
    let resolved_today = st.cx_calls.iter().filter(|c| c.status == "RESOLVED").count();
    let ai_handled = st
        .cx_calls
        .iter()
        .filter(|c| c.handled_by.contains("AI") || c.status == "ACTIVE_AI")
        .count();
    let total = st.cx_calls.len().max(1);
    let ai_deflection_pct = ((ai_handled * 100) / total) as u8;
    let fast_wait = st.cx_calls.iter().filter(|c| c.wait_seconds <= 20).count();
    let sla_under_20s_pct = ((fast_wait * 100) / total) as u8;

    Json(CxOverview {
        active_calls,
        queued_calls,
        resolved_today,
        ai_deflection_pct,
        sla_under_20s_pct,
        livekit_configured: state.config.livekit_live(),
        livekit_url: state.config.livekit_url.clone(),
        calls: st.cx_calls.clone(),
    })
}

#[derive(Debug, Deserialize)]
pub struct CreateCallPayload {
    pub caller_phone: String,
    pub caller_name: Option<String>,
    pub queue: Option<String>,
    pub channel: Option<String>,
    pub initial_utterance: Option<String>,
}

pub async fn create_call(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateCallPayload>,
) -> Response {
    if payload.caller_phone.trim().len() < 6 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "CALLER_INVALID",
            "Ingresa un número telefónico válido.",
        );
    }
    let cid = random_id("call", 5);
    let room = format!("kuota-cx-{}", &cid[5..]);
    let queue = payload
        .queue
        .unwrap_or_else(|| "SOPORTE".into())
        .to_uppercase();
    let channel = payload
        .channel
        .unwrap_or_else(|| "LIVEKIT_WEBRTC".into())
        .to_uppercase();
    let utterance = payload
        .initial_utterance
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Consulta general sobre cobros KuotaPay".into());

    let now_iso = Utc::now().to_rfc3339();
    let call = CxCallRecord {
        id: cid.clone(),
        caller_phone: payload.caller_phone.trim().to_string(),
        caller_name: payload
            .caller_name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Comercio Entrante".into()),
        merchant_id: None,
        queue,
        channel,
        status: "ACTIVE_AI".into(),
        handled_by: "Rocki Voice AI".into(),
        wait_seconds: 2,
        duration_seconds: 15,
        room_name: room,
        transcript: vec![
            format!("Cliente: {utterance}"),
            "Rocki Voice AI: Hola, soy Rocki, asistente virtual de voz con IA de Kuota CX. Estoy verificando tu cuenta en tiempo real.".into(),
        ],
        created_at: now_iso.clone(),
    };
    {
        let mut st = state.store.write().await;
        st.cx_calls.insert(0, call.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "CX_VOICE",
            &call.caller_phone,
            "CX_CALL_STARTED",
            &cid,
            now_iso,
        );
    }
    (StatusCode::CREATED, Json(call)).into_response()
}

pub async fn resolve_call(
    State(state): State<Arc<AppState>>,
    Path(call_id): Path<String>,
) -> Response {
    let mut st = state.store.write().await;
    let Some(call) = st.cx_calls.iter_mut().find(|c| c.id == call_id) else {
        return api_error(StatusCode::NOT_FOUND, "CALL_NOT_FOUND", "Llamada no encontrada.");
    };
    call.status = "RESOLVED".into();
    call.duration_seconds = call.duration_seconds.max(45);
    call.transcript
        .push("Sistema CX: Caso cerrado y encuesta CSAT enviada por WhatsApp.".into());
    Json(call.clone()).into_response()
}

#[derive(Debug, Deserialize)]
pub struct MintLiveKitPayload {
    pub room_name: String,
    pub identity: String,
}

pub async fn mint_livekit_token(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<MintLiveKitPayload>,
) -> Response {
    if payload.room_name.trim().is_empty() || payload.identity.trim().is_empty() {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "LIVEKIT_PARAMS_REQUIRED",
            "room_name e identity son obligatorios.",
        );
    }
    let api_key = state
        .config
        .livekit_api_key
        .as_deref()
        .unwrap_or("devkey_kuota_cx_rust");
    let api_secret = state
        .config
        .livekit_api_secret
        .as_deref()
        .unwrap_or(&state.config.session_secret);
    let ttl = 3600u64;
    let token = mint_livekit_jwt(
        api_key,
        api_secret,
        payload.room_name.trim(),
        payload.identity.trim(),
        ttl,
    );

    Json(LiveKitTokenResponse {
        token,
        room_name: payload.room_name.trim().to_string(),
        identity: payload.identity.trim().to_string(),
        livekit_url: state.config.livekit_url.clone(),
        expires_in_seconds: ttl,
        algorithm: "HS256-PURE-RUST".into(),
    })
    .into_response()
}
