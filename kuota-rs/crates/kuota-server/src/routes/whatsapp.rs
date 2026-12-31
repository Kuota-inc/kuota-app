//! Integración WhatsApp Business Cloud API v21.0 + Agente Rocki IA (Fase 2).
//! - Verificación `GET /api/v1/webhooks/whatsapp` (`hub.verify_token` -> `hub.challenge`).
//! - Ingesta `POST /api/v1/webhooks/whatsapp` con verificación HMAC-SHA256 `X-Hub-Signature-256` en tiempo constante.
//! - Deduplicación por `wamid`, divulgación obligatoria Ley 29733 / Rocki IA en primer mensaje,
//!   búsqueda de catálogo con link directo `/t/:slug`, y captura automática de vouchers hacia Conciliación.
//! - Credenciales Meta por comercio cifradas en reposo con AES-256-GCM (`kuota-crypto`).

use crate::routes::reconciliation::ingest_voucher_internal;
use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::{
    domain::{AgentConfigRecord, AgentConversationMessage, UserRole},
    format_soles,
    reconciliation::parse_voucher_text,
};
use kuota_crypto::{decrypt_secret, encrypt_secret, hmac_sha256_hex, random_id, safe_equal};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct MetaVerifyQuery {
    #[serde(rename = "hub.mode")]
    pub mode: Option<String>,
    #[serde(rename = "hub.verify_token")]
    pub verify_token: Option<String>,
    #[serde(rename = "hub.challenge")]
    pub challenge: Option<String>,
}

pub async fn verify_whatsapp_webhook(
    State(state): State<Arc<AppState>>,
    Query(q): Query<MetaVerifyQuery>,
) -> Response {
    let mode_ok = q.mode.as_deref() == Some("subscribe");
    let token_ok = q
        .verify_token
        .as_deref()
        .is_some_and(|t| safe_equal(t, &state.config.whatsapp_verify_token));

    if mode_ok && token_ok {
        return (
            StatusCode::OK,
            q.challenge.unwrap_or_else(|| "ok".into()),
        )
            .into_response();
    }
    api_error(
        StatusCode::FORBIDDEN,
        "WEBHOOK_VERIFY_FAILED",
        "hub.verify_token no coincide con WHATSAPP_VERIFY_TOKEN.",
    )
}

fn verify_meta_hub_signature(raw_body: &[u8], headers: &HeaderMap, secret: &str) -> bool {
    let Some(sig) = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    if !sig.starts_with("sha256=") {
        return false;
    }
    let expected = format!("sha256={}", hmac_sha256_hex(secret, raw_body));
    safe_equal(&expected, sig.trim())
}

fn sanitize_meta_token(raw: &str) -> String {
    let mut s = raw.trim().trim_matches('"').trim_matches('\'').trim().to_string();
    if let Some(rest) = s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")) {
        s = rest.trim().to_string();
    }
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

async fn send_meta_reply_if_configured(
    state: &AppState,
    merchant_id: &str,
    to_phone: &str,
    reply_text: &str,
) -> &'static str {
    let (phone_number_id, access_token) = {
        let st = state.store.read().await;
        let m_pid = st
            .agent_configs
            .get(merchant_id)
            .and_then(|c| c.phone_number_id.clone());
        let m_tok = st
            .agent_meta_tokens_enc
            .get(merchant_id)
            .and_then(|enc| decrypt_secret(&state.config.session_secret, enc));
        (
            m_pid.or_else(|| state.config.whatsapp_phone_number_id.clone()),
            m_tok.or_else(|| state.config.whatsapp_access_token.clone()),
        )
    };

    let (Some(pid), Some(tok)) = (phone_number_id, access_token) else {
        return "SANDBOX";
    };

    let digits: String = to_phone.chars().filter(|c| c.is_ascii_digit()).collect();
    let e164 = if digits.len() == 9 && digits.starts_with('9') {
        format!("51{digits}")
    } else {
        digits
    };

    let url = format!("https://graph.facebook.com/v21.0/{pid}/messages");
    let res = state
        .http
        .post(&url)
        .bearer_auth(&tok)
        .json(&json!({
            "messaging_product": "whatsapp",
            "to": e164,
            "type": "text",
            "text": { "body": reply_text }
        }))
        .send()
        .await;

    match res {
        Ok(r) if r.status().is_success() => "META_WHATSAPP",
        _ => "META_RETRY_QUEUED",
    }
}

async fn process_inbound_message(
    state: &AppState,
    merchant_id: &str,
    customer_phone: &str,
    text: &str,
    wamid: Option<String>,
) -> (AgentConversationMessage, AgentConversationMessage, Option<String>, &'static str) {
    let now_iso = Utc::now().to_rfc3339();
    let (business_name, store_slug, cfg, is_first_turn, matching_products) = {
        let st = state.store.read().await;
        let m = st.merchants.get(merchant_id);
        let bname = m
            .map(|x| x.summary.business_name.clone())
            .unwrap_or_else(|| "Tu comercio Kuota".into());
        let slug = m
            .map(|x| x.summary.store_slug.clone())
            .unwrap_or_else(|| "moda-gamarra".into());
        let cfg = st
            .agent_configs
            .get(merchant_id)
            .cloned()
            .unwrap_or_else(|| AgentConfigRecord {
                merchant_id: merchant_id.to_string(),
                enabled: true,
                bot_name: "Rocki".into(),
                phone_number_id: None,
                meta_connected: false,
                business_hours: "09:00-21:00".into(),
                ai_disclosure_enabled: true,
                personal_shield_enabled: true,
                auto_reconcile_vouchers: true,
                updated_at: now_iso.clone(),
            });
        let first = !st
            .agent_conversations
            .iter()
            .any(|msg| msg.merchant_id == merchant_id && msg.customer_phone == customer_phone);

        let q_lower = text.to_lowercase();
        let tokens: Vec<&str> = q_lower
            .split(|c: char| !c.is_alphanumeric())
            .filter(|t| t.len() >= 3)
            .collect();
        let mut prods: Vec<_> = st
            .products
            .values()
            .filter(|p| p.merchant_id == merchant_id && p.active)
            .filter(|p| {
                let hay = format!("{} {} {}", p.name, p.category, p.description).to_lowercase();
                tokens.iter().any(|t| hay.contains(t))
            })
            .cloned()
            .collect();
        if prods.is_empty() {
            prods = st
                .products
                .values()
                .filter(|p| p.merchant_id == merchant_id && p.active)
                .take(3)
                .cloned()
                .collect();
        }
        (bname, slug, cfg, first, prods)
    };

    // 1. Detectar si el cliente envió un voucher/comprobante -> enviar al Motor de Conciliación
    let mut captured_voucher_id: Option<String> = None;
    let mut reply_body = String::new();

    if cfg.ai_disclosure_enabled && is_first_turn {
        reply_body.push_str(&format!(
            "Hola, soy {}, asistente virtual de IA de {} (atención automatizada). ",
            cfg.bot_name, business_name
        ));
    }

    if cfg.auto_reconcile_vouchers && parse_voucher_text(text).is_some() {
        if let Ok(v) = ingest_voucher_internal(
            state,
            merchant_id,
            "WHATSAPP",
            text,
            Some(customer_phone.to_string()),
            None,
        )
        .await
        {
            captured_voucher_id = Some(v.id.clone());
            match v.status.as_str() {
                "RECONCILED" => reply_body.push_str(&format!(
                    "¡Listo! Recibimos y conciliamos automáticamente tu pago de {} ({}) con 100% de seguridad. Ref. {}.",
                    format_soles(v.amount_cents),
                    v.channel,
                    v.id
                )),
                "DUPLICATE_SUSPECT" => reply_body.push_str(
                    "Detectamos que este comprobante ya fue registrado anteriormente. Nuestro equipo lo revisará antes de despachar.",
                ),
                _ => reply_body.push_str(&format!(
                    "Recibimos tu comprobante de {} ({}). Quedó en validación instantánea ({}) y te confirmamos enseguida.",
                    format_soles(v.amount_cents),
                    v.channel,
                    v.status
                )),
            }
        }
    } else {
        let lines: Vec<String> = matching_products
            .iter()
            .take(3)
            .map(|p| format!("• {} — {}", p.name, format_soles(p.price_cents)))
            .collect();
        reply_body.push_str(&format!(
            "Tenemos disponibles:\n{}\n\nPuedes comprar directo con 360 Pay y boleta SUNAT aquí: {}/t/{}",
            lines.join("\n"),
            state.config.public_origin,
            store_slug
        ));
    }

    let inbound_msg = AgentConversationMessage {
        id: random_id("msg", 6),
        merchant_id: merchant_id.to_string(),
        customer_phone: customer_phone.to_string(),
        direction: "INBOUND".into(),
        text: text.to_string(),
        wamid,
        voucher_id: captured_voucher_id.clone(),
        created_at: now_iso.clone(),
    };

    let delivery_provider =
        send_meta_reply_if_configured(state, merchant_id, customer_phone, &reply_body).await;

    let outbound_msg = AgentConversationMessage {
        id: random_id("msg", 6),
        merchant_id: merchant_id.to_string(),
        customer_phone: customer_phone.to_string(),
        direction: "OUTBOUND".into(),
        text: reply_body,
        wamid: None,
        voucher_id: captured_voucher_id.clone(),
        created_at: Utc::now().to_rfc3339(),
    };

    {
        let mut st = state.store.write().await;
        st.agent_conversations.insert(0, inbound_msg.clone());
        st.agent_conversations.insert(0, outbound_msg.clone());
        st.agent_conversations.truncate(200);
    }

    state
        .publish_sync(
            merchant_id,
            "whatsapp",
            "message_processed",
            Some(inbound_msg.id.clone()),
            format!("Rocki IA respondió a {customer_phone} ({delivery_provider})"),
            None,
        )
        .await;

    (inbound_msg, outbound_msg, captured_voucher_id, delivery_provider)
}

pub async fn ingest_whatsapp_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(ref secret) = state.config.whatsapp_app_secret {
        if !verify_meta_hub_signature(&body, &headers, secret) {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "META_SIGNATURE_INVALID",
                "Firma X-Hub-Signature-256 de Meta WhatsApp inválida.",
            );
        }
    } else if !state.config.sandbox {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "WHATSAPP_APP_SECRET_MISSING",
            "WHATSAPP_APP_SECRET es obligatorio en producción.",
        );
    }

    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(err) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                format!("JSON inválido: {err}"),
            );
        }
    };

    let mut processed = 0usize;
    let mut duplicates = 0usize;
    let mut replies: Vec<Value> = Vec::new();

    if let Some(entries) = payload.get("entry").and_then(|v| v.as_array()) {
        for entry in entries {
            let Some(changes) = entry.get("changes").and_then(|v| v.as_array()) else {
                continue;
            };
            for change in changes {
                let value = &change["value"];
                let phone_number_id = value["metadata"]["phone_number_id"].as_str();

                // Resolver comercio propietario por phone_number_id. El respaldo al comercio demo solo existe
                // fuera de producción: en producción un número sin dueño se ignora (nunca se mezcla con otro comercio).
                let allow_demo_fallback = !state.config.is_prod;
                let merchant_id = {
                    let st = state.store.read().await;
                    phone_number_id
                        .and_then(|pid| {
                            st.agent_configs
                                .values()
                                .find(|c| c.phone_number_id.as_deref() == Some(pid))
                                .map(|c| c.merchant_id.clone())
                        })
                        .or_else(|| {
                            (allow_demo_fallback && st.merchants.contains_key("mer_gamarra_01"))
                                .then(|| "mer_gamarra_01".to_string())
                        })
                        .or_else(|| {
                            if allow_demo_fallback { st.merchants.keys().next().cloned() } else { None }
                        })
                };

                let Some(mid) = merchant_id else { continue };
                let Some(messages) = value.get("messages").and_then(|v| v.as_array()) else {
                    continue;
                };

                for msg in messages {
                    let wamid = msg["id"].as_str().map(str::to_string);
                    if let Some(ref wid) = wamid {
                        let mut st = state.store.write().await;
                        if !st.whatsapp_seen_wamids.insert(wid.clone()) {
                            duplicates += 1;
                            continue;
                        }
                    }

                    let from = msg["from"].as_str().unwrap_or("51900000000");
                    let text = msg["text"]["body"]
                        .as_str()
                        .or_else(|| msg["image"]["caption"].as_str())
                        .unwrap_or("")
                        .trim();
                    if text.is_empty() {
                        continue;
                    }

                    let (_inb, outb, voucher_id, provider) =
                        process_inbound_message(&state, &mid, from, text, wamid).await;
                    processed += 1;
                    replies.push(json!({
                        "merchant_id": mid,
                        "to": from,
                        "reply": outb.text,
                        "voucher_id": voucher_id,
                        "provider": provider
                    }));
                }
            }
        }
    }

    Json(json!({
        "ok": true,
        "processed": processed,
        "duplicates": duplicates,
        "replies": replies
    }))
    .into_response()
}

pub async fn get_agent_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let st = state.store.read().await;
    let cfg = st
        .agent_configs
        .get(&merchant_id)
        .cloned()
        .unwrap_or_else(|| AgentConfigRecord {
            merchant_id,
            enabled: true,
            bot_name: "Rocki".into(),
            phone_number_id: None,
            meta_connected: state.config.whatsapp_live(),
            business_hours: "09:00-21:00".into(),
            ai_disclosure_enabled: true,
            personal_shield_enabled: true,
            auto_reconcile_vouchers: true,
            updated_at: Utc::now().to_rfc3339(),
        });
    Json(cfg).into_response()
}

#[derive(Debug, Deserialize)]
pub struct UpdateAgentConfigPayload {
    pub enabled: Option<bool>,
    pub bot_name: Option<String>,
    pub phone_number_id: Option<String>,
    pub meta_access_token: Option<String>,
    pub business_hours: Option<String>,
    pub ai_disclosure_enabled: Option<bool>,
    pub personal_shield_enabled: Option<bool>,
    pub auto_reconcile_vouchers: Option<bool>,
}

pub async fn update_agent_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<UpdateAgentConfigPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };

    let now_iso = Utc::now().to_rfc3339();
    let updated = {
        let mut st = state.store.write().await;

        if let Some(ref raw_tok) = payload.meta_access_token {
            let clean = sanitize_meta_token(raw_tok);
            if !clean.is_empty() {
                match encrypt_secret(&state.config.session_secret, &clean) {
                    Ok(enc) => {
                        st.agent_meta_tokens_enc.insert(merchant_id.clone(), enc);
                    }
                    Err(_) => {
                        return api_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "CRYPTO_ERROR",
                            "No se pudo cifrar el Access Token de Meta.",
                        );
                    }
                }
            }
        }

        let has_token = st.agent_meta_tokens_enc.contains_key(&merchant_id)
            || state.config.whatsapp_access_token.is_some();

        let entry = st
            .agent_configs
            .entry(merchant_id.clone())
            .or_insert_with(|| AgentConfigRecord {
                merchant_id: merchant_id.clone(),
                enabled: true,
                bot_name: "Rocki".into(),
                phone_number_id: None,
                meta_connected: false,
                business_hours: "09:00-21:00".into(),
                ai_disclosure_enabled: true,
                personal_shield_enabled: true,
                auto_reconcile_vouchers: true,
                updated_at: now_iso.clone(),
            });

        if let Some(v) = payload.enabled {
            entry.enabled = v;
        }
        if let Some(v) = payload.bot_name.filter(|s| !s.trim().is_empty()) {
            entry.bot_name = v.trim().to_string();
        }
        if let Some(v) = payload.phone_number_id {
            let trimmed = v.trim().to_string();
            entry.phone_number_id = if trimmed.is_empty() { None } else { Some(trimmed) };
        }
        if let Some(v) = payload.business_hours.filter(|s| !s.trim().is_empty()) {
            entry.business_hours = v.trim().to_string();
        }
        if let Some(v) = payload.ai_disclosure_enabled {
            entry.ai_disclosure_enabled = v;
        }
        if let Some(v) = payload.personal_shield_enabled {
            entry.personal_shield_enabled = v;
        }
        if let Some(v) = payload.auto_reconcile_vouchers {
            entry.auto_reconcile_vouchers = v;
        }
        entry.meta_connected = entry.phone_number_id.is_some() && has_token;
        entry.updated_at = now_iso.clone();
        let cloned = entry.clone();

        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "AGENT_CONFIG_UPDATED",
            &merchant_id,
            now_iso,
        );
        cloned
    };

    Json(updated).into_response()
}

pub async fn list_conversations(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let st = state.store.read().await;
    let items: Vec<AgentConversationMessage> = st
        .agent_conversations
        .iter()
        .filter(|m| m.merchant_id == merchant_id)
        .take(40)
        .cloned()
        .collect();
    Json(json!({ "items": items, "data": items })).into_response()
}

#[derive(Debug, Deserialize)]
pub struct SimulateInboundPayload {
    pub customer_phone: String,
    pub text: String,
}

pub async fn simulate_inbound(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<SimulateInboundPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    if payload.text.trim().is_empty() {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "EMPTY_MESSAGE",
            "Escribe un mensaje de cliente o un texto de voucher para probar a Rocki IA.",
        );
    }
    let phone = if payload.customer_phone.trim().is_empty() {
        "51987654321".to_string()
    } else {
        payload.customer_phone.trim().to_string()
    };

    let (inbound, outbound, voucher_id, provider) =
        process_inbound_message(&state, &merchant_id, &phone, payload.text.trim(), None).await;

    (
        StatusCode::CREATED,
        Json(json!({
            "inbound": inbound,
            "outbound": outbound,
            "voucher_id": voucher_id,
            "provider": provider
        })),
    )
        .into_response()
}
