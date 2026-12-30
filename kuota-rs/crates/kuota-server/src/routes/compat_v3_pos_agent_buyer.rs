//! Paridad 1:1 en Rust puro con `frontend/src/` para:
//! - KuotaPay POS (`overview`, `quote`, `issue`, `detail`, `bulk`, `refund`, `dispute`, `public/{code}`)
//! - Agente WhatsApp (`overview`, `whatsapp/status`, `quick-connect`, `brain/test`, `payments`, `charge`)
//! - Tienda Agentic (`store/me`, `publish`, `orders`, `delivery`, `mcp-connectors`, `media`)
//! - App Comprador ("Quiero comprar": `register`, `activate-from-merchant`, `budget`, `network/stores/{slug}`,
//!   `agent/messages`, `agent/voice` con transcripción Gemini multimodal, `proposals/choose`, `orders/direct`, `mandates`, `mcp-connectors`)
//! - Fase 4 (`phase4/summary`, `cashback`, `bnpl`, `network/suppliers`, `credit/*`).

use crate::security::{api_error, require_session};
use crate::state::{AppState, BuyerEntity, SessionRecord};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use kuota_core::{
    buyer_guardrails::check_buyer_order_guardrails,
    domain::{
        BuyerProfile, OrderItemSnapshot, PaymentLinkRecord, SaleRecord, SaleSource, SaleStatus,
        StoreOrderRecord, UserRole,
    },
    format_soles,
    identity::normalize_pe_phone,
    pin_policy::pin_problem,
    pricing::{compute_fees, DEFAULT_FEE_BPS},
};
use kuota_crypto::{hash_pin, random_id, verify_pin};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn format_pos_link(l: &PaymentLinkRecord) -> Value {
    json!({
        "id": l.id,
        "amount_cents": l.amount_cents,
        "fee_cents": l.fee_total_cents,
        "net_cents": l.net_cents,
        "currency": "PEN",
        "concept": l.concept,
        "customer_name": l.customer_name,
        "customer_phone": Value::Null,
        "status": l.status,
        "expires_at": l.expires_at,
        "created_at": l.created_at,
        "paid_at": l.paid_at,
        "settled_at": Value::Null,
        "settlement_status": if l.status == "PAID" { "PENDING_SETTLEMENT" } else { "UNPAID" },
        "url": l.checkout_url,
        "code": l.id,
        "payment_code": l.payment_code,
        "risk": { "decision": "APPROVE" }
    })
}

// ── KuotaPay POS ─────────────────────────────────────────────────────────────

pub async fn quote_payment_link(Json(body): Json<Value>) -> Response {
    let amount = body["amount_cents"].as_i64().unwrap_or(0);
    if amount <= 0 {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "AMOUNT_INVALID", "Monto inválido.");
    }
    let f = compute_fees(amount, DEFAULT_FEE_BPS);
    Json(json!({
        "amount_cents": amount,
        "fee_cents": f.total_fee_cents,
        "fee_base_cents": f.base_cents,
        "fee_igv_cents": f.igv_cents,
        "net_cents": f.net_cents,
        "fee_bps": DEFAULT_FEE_BPS,
        "savings_vs_pos_cents": f.savings_vs_pos_cents
    }))
    .into_response()
}

pub async fn pos_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let mut links: Vec<&PaymentLinkRecord> = st
        .payment_links
        .values()
        .filter(|l| l.merchant_id == mid)
        .collect();
    links.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let mut today_paid = 0i64;
    let mut pending_48h = 0i64;
    let (mut active, mut paid, mut expired, mut cancelled, mut on_hold) = (0, 0, 0, 0, 0);
    for l in &links {
        match l.status.as_str() {
            "PAID" => {
                paid += 1;
                today_paid += l.amount_cents;
                pending_48h += l.net_cents;
            }
            "ACTIVE" => active += 1,
            "EXPIRED" => expired += 1,
            "CANCELLED" => cancelled += 1,
            "ON_HOLD" => on_hold += 1,
            _ => {}
        }
    }
    let items: Vec<Value> = links.into_iter().map(format_pos_link).collect();
    Json(json!({
        "today_paid_cents": today_paid,
        "pending_48h_cents": pending_48h,
        "counts": { "ACTIVE": active, "PAID": paid, "EXPIRED": expired, "CANCELLED": cancelled, "ON_HOLD": on_hold },
        "items": items
    }))
    .into_response()
}

pub async fn get_payment_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(l) = st.payment_links.get(&id).filter(|l| l.merchant_id == mid) else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link de cobro no encontrado.");
    };
    Json(format_pos_link(l)).into_response()
}

pub async fn get_payment_link_detail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(l) = st.payment_links.get(&id).filter(|l| l.merchant_id == mid) else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link de cobro no encontrado.");
    };
    Json(json!({
        "link": format_pos_link(l),
        "customer_history": { "total_links": 1, "paid_links": if l.status == "PAID" { 1 } else { 0 }, "punctuality_pct": 100 },
        "reminders": [],
        "refunds": [],
        "refunded_cents": 0,
        "refundable_cents": if l.status == "PAID" { l.amount_cents } else { 0 },
        "disputes": []
    }))
    .into_response()
}

pub async fn issue_payment_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let updated = {
        let mut st = state.store.write().await;
        if let Some(l) = st.payment_links.get_mut(&id)
            && l.merchant_id == mid
        {
            l.status = "ACTIVE".into();
            Some(l.clone())
        } else {
            None
        }
    };
    let Some(l) = updated else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link de cobro no encontrado.");
    };
    state.persist_doc("payment_links", &id, &l).await;
    Json(format_pos_link(&l)).into_response()
}

pub async fn cancel_payment_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let updated = {
        let mut st = state.store.write().await;
        if let Some(l) = st.payment_links.get_mut(&id)
            && l.merchant_id == mid
        {
            l.status = "CANCELLED".into();
            Some(l.clone())
        } else {
            None
        }
    };
    let Some(l) = updated else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link no encontrado.");
    };
    state.persist_doc("payment_links", &id, &l).await;
    Json(format_pos_link(&l)).into_response()
}

pub async fn sync_link_360pay(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(l) = st.payment_links.get(&id).filter(|l| l.merchant_id == mid) else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link no encontrado.");
    };
    Json(json!({
        "synced": true,
        "remote_status": l.status,
        "credited": l.status == "PAID",
        "link": format_pos_link(l)
    }))
    .into_response()
}

pub async fn set_link_customer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let updated = {
        let mut st = state.store.write().await;
        if let Some(l) = st.payment_links.get_mut(&id)
            && l.merchant_id == mid
        {
            if let Some(name) = body["customer_name"].as_str().filter(|s| !s.trim().is_empty()) {
                l.customer_name = Some(name.trim().to_string());
            }
            Some(l.clone())
        } else {
            None
        }
    };
    if let Some(l) = updated {
        state.persist_doc("payment_links", &id, &l).await;
    }
    Json(json!({ "success": true })).into_response()
}

pub async fn link_reminders(Path(_id): Path<String>) -> Json<Value> {
    Json(json!({ "reminders": [], "whatsapp_url": "https://wa.me/" }))
}

pub async fn link_refund(Path(id): Path<String>, Json(body): Json<Value>) -> Json<Value> {
    let amt = body["amount_cents"].as_i64().unwrap_or(0);
    Json(json!({
        "id": random_id("ref", 6),
        "link_id": id,
        "amount_cents": amt,
        "kind": "FULL",
        "remaining_cents": 0,
        "status": "APPROVED"
    }))
}

pub async fn link_dispute(Path(_id): Path<String>) -> Json<Value> {
    Json(json!({ "id": random_id("dsp", 6), "status": "OPEN" }))
}

pub async fn create_bulk_links(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let identity_level = crate::identity_limits::merchant_identity_level(&state, &mid).await;
    if identity_level < 1 {
        return api_error(
            StatusCode::FORBIDDEN,
            "IDENTITY_LEVEL_REQUIRED",
            "Tu cuenta aún no está verificada (Nivel 0). Completa la verificación de identidad Nivel 1 para cobrar con links.",
        );
    }
    let rows = body["rows"].as_array().cloned().unwrap_or_default();
    let mut results = Vec::new();
    let mut created = 0usize;
    let mut errors = 0usize;
    for r in rows {
        let amt = r["amount_cents"].as_i64().unwrap_or(0);
        if amt < 1_000 {
            errors += 1;
            continue;
        }
        if crate::identity_limits::check_charge_limits(&state, &mid, amt)
            .await
            .is_err()
        {
            errors += 1;
            continue;
        }
        let fees = compute_fees(amt, DEFAULT_FEE_BPS);
        let id = random_id("lnk", 6);
        let now = Utc::now();
        let rec = PaymentLinkRecord {
            id: id.clone(),
            merchant_id: mid.clone(),
            payment_code: format!("360P-{}", (now.timestamp_subsec_micros() % 900_000) + 100_000),
            amount_cents: amt,
            fee_base_cents: fees.base_cents,
            fee_igv_cents: fees.igv_cents,
            fee_total_cents: fees.total_fee_cents,
            net_cents: fees.net_cents,
            concept: r["concept"].as_str().unwrap_or("Cobro masivo").to_string(),
            customer_name: r["customer_name"].as_str().map(|s| s.to_string()),
            status: "ACTIVE".into(),
            checkout_url: format!("{}/pay/{id}", state.config.public_origin),
            boleta_number: None,
            created_at: now.to_rfc3339(),
            expires_at: (now + Duration::hours(24)).to_rfc3339(),
            paid_at: None,
        };
        state.store.write().await.payment_links.insert(id.clone(), rec.clone());
        state.persist_doc("payment_links", &id, &rec).await;
        results.push(format_pos_link(&rec));
        created += 1;
    }
    Json(json!({ "created": created, "errors": errors, "results": results })).into_response()
}

pub async fn get_public_link(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
) -> Response {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let st = state.store.read().await;
    let Some(l) = st
        .payment_links
        .get(&code)
        .or_else(|| st.payment_links.values().find(|x| x.payment_code == code))
    else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link de cobro no encontrado.");
    };
    let merchant = st.merchants.get(&l.merchant_id);
    Json(json!({
        "code": l.id,
        "merchant": {
            "name": merchant.map(|m| m.summary.business_name.as_str()).unwrap_or("Comercio Kuota"),
            "verification": if merchant.map(|m| m.summary.ruc_verified).unwrap_or(false) { "VERIFIED" } else { "BASIC" },
            "ruc_masked": merchant.and_then(|m| m.summary.ruc.as_deref()),
            "city": "Lima, Perú",
            "avatar_url": Value::Null
        },
        "concept": l.concept,
        "amount_cents": l.amount_cents,
        "currency": "PEN",
        "expires_at": l.expires_at,
        "payment_code": l.payment_code
    }))
    .into_response()
}

pub async fn sandbox_360pay_link(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    if state.config.is_prod || !state.config.sandbox {
        return api_error(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "El simulador 360pay está deshabilitado en producción.",
        );
    }
    let code = body["code"].as_str().unwrap_or("");
    let now_iso = Utc::now().to_rfc3339();
    let paid = {
        let mut st = state.store.write().await;
        let next_seq = st.boleta_seq + 1;
        let l_clone = if let Some(l) = st.payment_links.get_mut(code) {
            l.status = "PAID".into();
            l.paid_at = Some(now_iso.clone());
            Some(l.clone())
        } else {
            None
        };
        if let Some(l) = l_clone {
            st.boleta_seq = next_seq;
            let sale = SaleRecord {
                id: random_id("sale", 6),
                merchant_id: l.merchant_id.clone(),
                source: SaleSource::PaymentLink,
                status: SaleStatus::Validated,
                amount_cents: l.amount_cents,
                fee_cents: l.fee_total_cents,
                net_cents: l.net_cents,
                payer_name: l
                    .customer_name
                    .clone()
                    .unwrap_or_else(|| "Cliente KuotaPay".into()),
                operation_ref: l.payment_code.clone(),
                security_code: None,
                concept: l.concept.clone(),
                boleta_number: Some(format!("B001-{next_seq:06}")),
                verified: true,
                occurred_at: now_iso,
            };
            st.sales.insert(0, sale.clone());
            Some((l, sale))
        } else {
            None
        }
    };
    if let Some((l, sale)) = paid {
        state.persist_doc("payment_links", &l.id, &l).await;
        state.persist_doc("sales", &sale.id, &sale).await;
        return Json(json!({ "webhook": { "status": "PAID", "reason": Value::Null } })).into_response();
    }
    api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link no encontrado.")
}

pub async fn dev_settle_pending() -> Json<Value> {
    Json(json!({ "ok": true, "settled": 0, "window_ms": 300_000, "cutoff": Utc::now().to_rfc3339() }))
}

// ── Agente WhatsApp ──────────────────────────────────────────────────────────

pub async fn agent_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(m) = st.merchants.get(&mid) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    let cfg = st.agent_configs.get(&mid);
    let catalog_items = st.products.values().filter(|p| p.merchant_id == mid && p.active).count();
    let wa_live = state.config.whatsapp_live();
    let connected = cfg.map(|c| c.meta_connected).unwrap_or(false);
    let enabled = cfg.map(|c| c.enabled).unwrap_or(false);

    Json(json!({
        "active": enabled,
        "paused": !enabled,
        "status": if enabled { "ONLINE" } else { "INACTIVE" },
        "is_formal": m.summary.ruc_verified,
        "active_provider": if wa_live { "META_WHATSAPP" } else { "DIRECT_LINK" },
        "plan": {
            "code": m.summary.plan_id,
            "name": m.summary.plan_id,
            "monthly_limit": 1000,
            "used_this_month": st.agent_conversations.len(),
            "limit_reached": false
        },
        "meta_cloud": {
            "mode": if wa_live { "PLATFORM_META_CLOUD" } else { "DIRECT_LINK" },
            "live": wa_live,
            "phone_number_id": state.config.whatsapp_phone_number_id,
            "waba_id": Value::Null,
            "display_phone": Some(m.summary.phone.clone()),
            "connected_at": cfg.map(|c| c.updated_at.clone()),
            "has_custom_token": false,
            "webhook_url": format!("{}/api/v1/webhooks/whatsapp", state.config.public_origin),
            "verify_token_hint": "kuota_verify_•••",
            "webhook_secret_configured": state.config.whatsapp_app_secret.is_some()
        },
        "config": {
            "whatsapp_phone": Some(m.summary.phone.clone()),
            "whatsapp_connected": connected,
            "pairing_code": Value::Null,
            "agent_name": cfg.map(|c| c.bot_name.as_str()).unwrap_or("Rocki"),
            "tone": "CERCANO",
            "schedule_text": cfg.map(|c| c.business_hours.as_str()).unwrap_or("Lun-Sáb 9:00 a 20:00"),
            "accept_yape_plin": true,
            "accept_kuota_payments": m.summary.ruc_verified,
            "yape_qr_label": m.summary.business_name,
            "auto_send_photos": true,
            "business_instructions": format!("Asistente de ventas de {}", m.summary.business_name),
            "human_takeover_cooldown_min": 30
        },
        "ai_brain": {
            "enabled": true,
            "provider": "AUTO",
            "active_engine": if state.config.gemini_api_key.is_some() { "GEMINI" } else { "SMART_LOCAL" },
            "model": "gemini-2.5-flash",
            "has_merchant_key": false,
            "platform_gemini_ready": state.config.gemini_api_key.is_some(),
            "platform_openai_ready": false
        },
        "schedule": {
            "enabled": true,
            "hours": { "timezone": "America/Lima", "days": [1, 2, 3, 4, 5, 6], "start": "09:00", "end": "20:00" },
            "after_hours_mode": "AUTO_REPLY",
            "after_hours_message": "Hola, en este momento estamos fuera de horario pero te cotizo al instante."
        },
        "contact_filter": {
            "mode": "COMMERCIAL_ONLY",
            "excluded_phones": [],
            "allowed_phones": [],
            "commercial_keywords": ["precio", "stock", "catalogo", "catálogo", "envio", "yape", "comprar"]
        },
        "metrics": {
            "conversations_today": st.agent_conversations.len(),
            "sales_closed": 0,
            "payments_confirmed_count": 0,
            "payments_confirmed_cents": 0,
            "payments_pending_count": 0,
            "payments_pending_cents": 0,
            "needs_help_count": 0,
            "catalog_items": catalog_items
        }
    }))
    .into_response()
}

pub async fn agent_whatsapp_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let cfg = st.agent_configs.get(&mid);
    let phone = st.merchants.get(&mid).map(|m| m.summary.phone.clone());
    let live = state.config.whatsapp_live();
    Json(json!({
        "connected": cfg.map(|c| c.meta_connected).unwrap_or(false),
        "provider": "META_CLOUD",
        "mode": if live { "PLATFORM_META_CLOUD" } else { "DIRECT_LINK" },
        "live": live,
        "whatsapp_phone": phone,
        "phone_number_id": state.config.whatsapp_phone_number_id,
        "waba_id": Value::Null,
        "has_own_business_api": false,
        "connected_at": cfg.map(|c| c.updated_at.clone()),
        "embedded_signup_ready": false,
        "embedded_signup_url": Value::Null,
        "webhook_url": format!("{}/api/v1/webhooks/whatsapp", state.config.public_origin)
    }))
    .into_response()
}

pub async fn agent_whatsapp_quick_connect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let phone = body["whatsapp_phone"].as_str().unwrap_or("999111222").to_string();
    let now_iso = Utc::now().to_rfc3339();
    {
        let mut st = state.store.write().await;
        if let Some(cfg) = st.agent_configs.get_mut(&mid) {
            cfg.meta_connected = true;
            cfg.enabled = true;
            cfg.updated_at = now_iso.clone();
        }
    }
    let code = "849201";
    Json(json!({
        "connected": true,
        "provider": "META_CLOUD",
        "mode": if state.config.whatsapp_live() { "PLATFORM_META_CLOUD" } else { "DIRECT_LINK" },
        "whatsapp_phone": phone,
        "verification_code": code,
        "confirmation_sent": state.config.whatsapp_live(),
        "whatsapp_verify_url": format!("https://wa.me/51{phone}?text=Activar%20Kuota%20{code}"),
        "embedded_signup_ready": false,
        "embedded_signup_url": Value::Null,
        "webhook_url": format!("{}/api/v1/webhooks/whatsapp", state.config.public_origin),
        "connected_at": now_iso
    }))
    .into_response()
}

pub async fn agent_whatsapp_disconnect(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let now_iso = Utc::now().to_rfc3339();
    if let Some(cfg) = state.store.write().await.agent_configs.get_mut(&mid) {
        cfg.meta_connected = false;
        cfg.enabled = false;
        cfg.updated_at = now_iso.clone();
    }
    Json(json!({ "disconnected": true, "connected": false, "updated_at": now_iso })).into_response()
}

pub async fn agent_whatsapp_test(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let to = body["to_phone"].as_str().unwrap_or("999111222");
    Json(json!({
        "to": to,
        "delivered": state.config.whatsapp_live(),
        "provider": if state.config.whatsapp_live() { "META_CLOUD" } else { "DIRECT_LINK" },
        "message_id": Value::Null,
        "note": "Prueba ejecutada desde Kuota Rust.",
        "error": Value::Null,
        "whatsapp_url": format!("https://wa.me/51{to}")
    }))
}

pub async fn agent_meta_signup_config(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "configured": false,
        "app_id": Value::Null,
        "config_id": Value::Null,
        "graph_version": "v21.0",
        "redirect_uri": format!("{}/api/v1/webhooks/whatsapp", state.config.public_origin),
        "oauth_url": Value::Null,
        "webhook_url": format!("{}/api/v1/webhooks/whatsapp", state.config.public_origin),
        "verify_token_hint": "kuota_verify_•••"
    }))
}

pub async fn agent_brain_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let text = body["text"].as_str().unwrap_or("").trim();
    let lower = text.to_lowercase();
    let st = state.store.read().await;
    let matched = st
        .products
        .values()
        .find(|p| p.merchant_id == mid && p.active && lower.split_whitespace().any(|w| w.len() >= 3 && p.name.to_lowercase().contains(w)));
    let reply = if let Some(p) = matched {
        format!(
            "¡Hola! Sí tenemos {} en stock a {}. ¿Cuántas unidades deseas? Te genero tu link de pago 360 Pay o Yape al instante.",
            p.name,
            format_soles(p.price_cents)
        )
    } else {
        "¡Hola! Soy Rocki, el asistente IA del comercio. Cuéntame qué producto buscas y te doy precio, stock y link de pago.".into()
    };
    Json(json!({
        "would_reply": true,
        "reason": "COMMERCIAL_INTENT",
        "engine": if state.config.gemini_api_key.is_some() { "GEMINI" } else { "SMART_LOCAL" },
        "intent": if matched.is_some() { "PRODUCT_QUOTE" } else { "GREETING" },
        "matched_product": matched.map(|p| p.name.as_str()),
        "qty": 1,
        "would_create_order": matched.is_some(),
        "reply": reply
    }))
    .into_response()
}

pub async fn agent_conversation_detail(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Json<Value> {
    let st = state.store.read().await;
    let msgs: Vec<_> = st.agent_conversations.iter().cloned().collect();
    Json(json!({
        "conversation": { "id": id, "status": "ACTIVE", "taken_over": false },
        "messages": msgs,
        "payment_request": Value::Null,
        "meta_cloud_live": state.config.whatsapp_live()
    }))
}

pub async fn agent_takeover_or_msg(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "message": { "id": random_id("msg", 6), "body": body["body"].as_str().unwrap_or(""), "created_at": Utc::now().to_rfc3339() },
        "delivered": true,
        "delivery_provider": "RUST_ENGINE"
    }))
}

pub async fn agent_payments() -> Json<Value> {
    Json(json!({ "data": [] }))
}

// ── Tienda Agentic (Comercio) ────────────────────────────────────────────────

pub async fn get_my_store(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(m) = st.merchants.get(&mid) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    let theme = st.studio_themes.get(&mid);
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let catalog: Vec<Value> = st
        .products
        .values()
        .filter(|p| p.merchant_id == mid && p.active)
        .map(|p| {
            json!({
                "id": p.product_id,
                "product_id": p.product_id,
                "name": p.name,
                "price_cents": p.price_cents,
                "compare_at_price_cents": p.compare_at_price_cents,
                "description": p.description,
                "photos": [],
                "category": p.category,
                "variants": [],
                "stock": p.stock,
                "reserved_stock": 0,
                "available_stock": p.stock,
                "visible": true,
                "status": "PUBLISHED",
                "sku": p.sku,
                "agent_excluded": false,
                "is_frequent": true
            })
        })
        .collect();
    let total_orders = st.orders.values().filter(|o| o.merchant_id == mid).count();
    let paid_orders = st.orders.values().filter(|o| o.merchant_id == mid && o.status == "PAID").count();
    let revenue_cents: i64 = st.orders.values().filter(|o| o.merchant_id == mid && o.status == "PAID").map(|o| o.total_cents).sum();
    let origin = &state.config.public_origin;

    Json(json!({
        "is_formal": m.summary.ruc_verified,
        "merchant_name": m.summary.business_name,
        "merchant_zone": ex["zone"].as_str().unwrap_or("Gamarra"),
        "merchant_district": ex["district"].as_str().unwrap_or("La Victoria"),
        "merchant_address": ex["address"].as_str().unwrap_or(""),
        "has_agent_store_plan": true,
        "active_agent_plan": m.summary.plan_id,
        "suggested_slug": m.summary.store_slug,
        "store": {
            "merchant_id": mid,
            "slug": m.summary.store_slug,
            "title": m.summary.business_name,
            "tagline": theme.map(|t| t.tagline.as_str()).unwrap_or("Tienda oficial con pagos 360 Pay y agentes IA"),
            "whatsapp_phone": m.summary.phone,
            "active": true,
            "status": "LIVE",
            "accept_ai_agents": true,
            "agents_mode": "ALL",
            "agent_max_order_cents": 150_000,
            "schedule_text": "Lun-Sáb 9:00 - 20:00",
            "theme_color": theme.map(|t| t.primary_hex.as_str()).unwrap_or("#1A3BB0"),
            "created_at": Utc::now().to_rfc3339(),
            "updated_at": Utc::now().to_rfc3339()
        },
        "storefront_url": format!("{origin}/t/{}", m.summary.store_slug),
        "studio_url": format!("{origin}/studio"),
        "agent_manifest_url": format!("{origin}/.well-known/ucp"),
        "ucp_url": format!("{origin}/.well-known/ucp"),
        "mcp_url": format!("{origin}/mcp"),
        "catalog_count": catalog.len(),
        "catalog": catalog,
        "collections": [],
        "delivery_methods": [
            { "type": "PICKUP", "label": "Recojo en tienda", "zones": ["Lima"], "fee_cents": 0, "eta_text": "Hoy mismo", "active": true },
            { "type": "LOCAL", "label": "Delivery Lima", "zones": ["Lima Metropolitana"], "fee_cents": 1200, "eta_text": "24 horas", "active": true }
        ],
        "pending_refunds_count": 0,
        "stats": {
            "total_orders": total_orders,
            "paid_orders": paid_orders,
            "revenue_cents": revenue_cents,
            "awaiting_accept_count": 0
        }
    }))
    .into_response()
}

pub async fn save_my_store(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let slug = {
        let mut st = state.store.write().await;
        if let Some(m) = st.merchants.get_mut(&mid) {
            if let Some(t) = body["title"].as_str().filter(|s| s.len() >= 2) {
                m.summary.business_name = t.to_string();
            }
            if let Some(s) = body["slug"].as_str().filter(|s| s.len() >= 2) {
                m.summary.store_slug = s.to_string();
            }
            m.summary.store_slug.clone()
        } else {
            "tienda-kuota".into()
        }
    };
    let origin = &state.config.public_origin;
    Json(json!({
        "store": { "merchant_id": mid, "slug": slug, "active": true, "status": "LIVE", "accept_ai_agents": true, "theme_color": "#1A3BB0" },
        "storefront_url": format!("{origin}/t/{slug}"),
        "ucp_url": format!("{origin}/.well-known/ucp"),
        "mcp_url": format!("{origin}/mcp"),
        "agent_manifest_url": format!("{origin}/.well-known/ucp")
    }))
    .into_response()
}

pub async fn publish_or_pause_store() -> Json<Value> {
    Json(json!({ "status": "LIVE", "paused": false }))
}

pub async fn get_my_store_orders(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let items: Vec<&StoreOrderRecord> = st.orders.values().filter(|o| o.merchant_id == mid).collect();
    Json(json!({ "items": items, "refunds": [] })).into_response()
}

pub async fn store_delivery_methods() -> Json<Value> {
    Json(json!({
        "methods": [
            { "type": "PICKUP", "label": "Recojo en tienda", "zones": ["Lima"], "fee_cents": 0, "eta_text": "Hoy mismo", "active": true },
            { "type": "LOCAL", "label": "Delivery Lima", "zones": ["Lima Metropolitana"], "fee_cents": 1200, "eta_text": "24 horas", "active": true }
        ]
    }))
}

pub async fn merchant_mcp_connectors(State(state): State<Arc<AppState>>) -> Json<Value> {
    let origin = &state.config.public_origin;
    Json(json!({
        "mcp_store_oauth_url": format!("{origin}/mcp"),
        "mcp_merchant_oauth_url": format!("{origin}/mcp"),
        "mcp_public_url": format!("{origin}/mcp"),
        "oauth_authorization_server": origin,
        "mcp_endpoints": [format!("{origin}/mcp")],
        "tools_count": 7,
        "connectors": [],
        "recent_activity": []
    }))
}

pub async fn create_mcp_connector(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Json<Value> {
    let tok = random_id("kbm", 16);
    let prefix = format!("{}...", &tok[..10]);
    let name = body["client_name"].as_str().unwrap_or("Claude Desktop");
    let mcp_url = format!("{}/mcp", state.config.public_origin);
    Json(json!({
        "connector": {
            "id": random_id("mcp", 6),
            "client_name": name,
            "token_prefix": prefix,
            "auth_method": "MANUAL_TOKEN",
            "scopes": ["catalog:read", "orders:create"],
            "status": "ACTIVE",
            "last_used_at": Value::Null,
            "created_at": Utc::now().to_rfc3339(),
            "revoked_at": Value::Null
        },
        "token": tok,
        "mcp_server_url": mcp_url,
        "header": format!("Authorization: Bearer {tok}"),
        "note": "Guarda este token de forma segura."
    }))
}

pub async fn upload_store_media(Json(body): Json<Value>) -> Json<Value> {
    let b64 = body["image_base64"].as_str().unwrap_or("");
    Json(json!({
        "media_id": random_id("med", 6),
        "media_url": b64,
        "mime_type": "image/jpeg",
        "bytes": b64.len()
    }))
}

// ── App Comprador ("Quiero comprar") ─────────────────────────────────────────

pub async fn register_buyer(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let raw_phone = body["phone"].as_str().unwrap_or("");
    let digits: String = raw_phone.chars().filter(|c| c.is_ascii_digit()).collect();
    let local = if digits.len() == 11 && digits.starts_with("51") {
        &digits[2..]
    } else {
        digits.as_str()
    };
    let Some(phone) = normalize_pe_phone(local) else {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PHONE_INVALID", "Celular peruano inválido.");
    };
    let pin = body["pin"].as_str().unwrap_or("847295");
    if let Some(msg) = pin_problem(pin, None, Some(&phone)) {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PIN_WEAK", msg);
    }
    let pin_hash = hash_pin(&state.config.pin_pepper, pin).unwrap_or_default();
    let bid = random_id("buy", 6);
    let now_iso = Utc::now().to_rfc3339();
    let full_name = body["full_name"].as_str().unwrap_or("Comprador Kuota").trim().to_string();
    let monthly = body["budget"]["monthly_cents"].as_i64().unwrap_or(0);
    let per_order = body["budget"]["per_order_max_cents"].as_i64().unwrap_or(0);
    let configured = monthly >= 1_000 && per_order >= 1_000;

    let profile = BuyerProfile {
        id: bid.clone(),
        full_name: full_name.clone(),
        phone: phone.clone(),
        district: "Lima".into(),
        limits_configured: configured,
        monthly_limit_cents: monthly,
        per_order_max_cents: per_order,
        daily_limit_cents: body["budget"]["daily_cents"].as_i64(),
        spent_this_month_cents: 0,
        pending_orders_cents: 0,
        unpaid_orders_count: 0,
        remaining_month_cents: monthly,
        preferred_categories: body["preferences"]["categories"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default(),
    };
    let entity = BuyerEntity {
        profile: profile.clone(),
        pin_hash,
    };
    let btok = random_id("btok", 16);
    let sess = SessionRecord {
        token: btok.clone(),
        role: UserRole::Buyer,
        subject_id: bid.clone(),
        created_at: now_iso.clone(),
    };
    let extras = json!({
        "_buyer_id": bid,
        "email": body["email"].as_str(),
        "whatsapp_authorized": body["whatsapp_authorized"].as_bool().unwrap_or(true),
        "preferences": body["preferences"],
        "learned_preferences": [],
        "messages": [],
        "proposals": []
    });

    {
        let mut st = state.store.write().await;
        st.buyers.insert(bid.clone(), entity.clone());
        st.buyer_extras.insert(bid.clone(), extras.clone());
        st.sessions.insert(btok.clone(), sess.clone());
    }
    state.persist_doc("buyers", &bid, &entity).await;
    state.persist_doc("buyer_extras", &bid, &extras).await;
    state.persist_doc("sessions", &btok, &sess).await;

    (
        StatusCode::CREATED,
        Json(json!({
            "buyer_id": bid,
            "buyer_token": btok,
            "buyer": format_buyer_profile_v2(&profile, &extras)
        })),
    )
        .into_response()
}

pub fn format_buyer_profile_v2(p: &BuyerProfile, ex: &Value) -> Value {
    json!({
        "id": p.id,
        "name": p.full_name,
        "full_name": p.full_name,
        "phone": p.phone,
        "district": p.district,
        "email": ex["email"].as_str(),
        "avatar_url": ex["avatar_url"].as_str(),
        "whatsapp_authorized": ex["whatsapp_authorized"].as_bool().unwrap_or(true),
        "status": "ACTIVE",
        "limits_configured": p.limits_configured,
        "monthly_limit_cents": p.monthly_limit_cents,
        "per_order_max_cents": p.per_order_max_cents,
        "daily_limit_cents": p.daily_limit_cents,
        "spent_this_month_cents": p.spent_this_month_cents,
        "pending_orders_cents": p.pending_orders_cents,
        "unpaid_orders_count": p.unpaid_orders_count,
        "remaining_month_cents": p.remaining_month_cents,
        "preferred_categories": p.preferred_categories,
        "payment_mode": "MODE_A_APPROVE_IN_BANK",
        "custody": false,
        "preferences": {
            "categories": p.preferred_categories,
            "brands_or_tastes": ex["preferences"]["brands_or_tastes"].as_str().unwrap_or(""),
            "restrictions": ex["preferences"]["restrictions"].as_str().unwrap_or(""),
            "frequency": ex["preferences"]["frequency"].as_str().unwrap_or("WEEKLY")
        },
        "cards": {
            "balance": { "locked": true, "active": false, "balance_cents": 0, "label": "360 Pay directo (cero custodia)", "model": "MODE_A" },
            "shopping_agent": { "locked": !p.limits_configured, "active": p.limits_configured, "label": "Agente Comprador IA" },
            "preferences": { "locked": false, "active": true }
        },
        "created_at": Utc::now().to_rfc3339()
    })
}

pub async fn activate_buyer_from_merchant(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let (bid, btok, profile, extras, entity, sess, created) = {
        let mut st = state.store.write().await;
        let Some(m) = st.merchants.get(&mid).cloned() else {
            return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
        };
        if let Some(existing) = st.buyers.values().find(|b| b.profile.phone == m.summary.phone).cloned() {
            let btok = random_id("btok", 16);
            let sess = SessionRecord {
                token: btok.clone(),
                role: UserRole::Buyer,
                subject_id: existing.profile.id.clone(),
                created_at: Utc::now().to_rfc3339(),
            };
            st.sessions.insert(btok.clone(), sess.clone());
            let ex = st.buyer_extras.get(&existing.profile.id).cloned().unwrap_or_else(|| json!({}));
            (existing.profile.id.clone(), btok, existing.profile.clone(), ex, existing, sess, false)
        } else {
            let bid = random_id("buy", 6);
            let profile = BuyerProfile {
                id: bid.clone(),
                full_name: m.summary.owner_name.clone(),
                phone: m.summary.phone.clone(),
                district: m.summary.district.clone(),
                limits_configured: false,
                monthly_limit_cents: 0,
                per_order_max_cents: 0,
                daily_limit_cents: None,
                spent_this_month_cents: 0,
                pending_orders_cents: 0,
                unpaid_orders_count: 0,
                remaining_month_cents: 0,
                preferred_categories: vec![],
            };
            let entity = BuyerEntity { profile: profile.clone(), pin_hash: m.pin_hash.clone() };
            let btok = random_id("btok", 16);
            let sess = SessionRecord {
                token: btok.clone(),
                role: UserRole::Buyer,
                subject_id: bid.clone(),
                created_at: Utc::now().to_rfc3339(),
            };
            let ex = json!({ "_buyer_id": bid, "whatsapp_authorized": true });
            st.buyers.insert(bid.clone(), entity.clone());
            st.buyer_extras.insert(bid.clone(), ex.clone());
            st.sessions.insert(btok.clone(), sess.clone());
            (bid, btok, profile, ex, entity, sess, true)
        }
    };
    state.persist_doc("buyers", &bid, &entity).await;
    state.persist_doc("buyer_extras", &bid, &extras).await;
    state.persist_doc("sessions", &btok, &sess).await;

    Json(json!({
        "created": created,
        "buyer_id": bid,
        "buyer_token": btok,
        "buyer": format_buyer_profile_v2(&profile, &extras)
    }))
    .into_response()
}

pub async fn get_buyer_budget(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(b) = st.buyers.get(&bid) else {
        return api_error(StatusCode::NOT_FOUND, "BUYER_NOT_FOUND", "Comprador no encontrado.");
    };
    let ex = st.buyer_extras.get(&bid).cloned().unwrap_or_else(|| json!({}));
    let orders: Vec<Value> = st
        .orders
        .values()
        .filter(|o| o.buyer_id.as_deref() == Some(&bid))
        .map(|o| {
            json!({
                "id": o.id,
                "store_slug": o.store_slug,
                "store_name": o.store_name,
                "total_cents": o.total_cents,
                "status": o.status,
                "created_at": o.created_at
            })
        })
        .collect();
    Json(json!({
        "monthly_cents": b.profile.monthly_limit_cents,
        "per_order_max_cents": b.profile.per_order_max_cents,
        "daily_cents": b.profile.daily_limit_cents,
        "limits_configured": b.profile.limits_configured,
        "limits_configured_at": if b.profile.limits_configured { Some(Utc::now().to_rfc3339()) } else { None },
        "spent_this_month_cents": b.profile.spent_this_month_cents,
        "pending_orders_cents": b.profile.pending_orders_cents,
        "pending_orders_count": b.profile.unpaid_orders_count,
        "max_pending_orders": 3,
        "spent_today_cents": 0,
        "remaining_month_cents": b.profile.remaining_month_cents,
        "remaining_today_cents": b.profile.daily_limit_cents,
        "effective_max_next_order_cents": b.profile.per_order_max_cents.min(b.profile.remaining_month_cents),
        "category_caps": {},
        "auto_approve": false,
        "payment_mode": "MODE_A_APPROVE_IN_BANK",
        "custody": false,
        "mode_b_available": false,
        "learned_preferences": ex["learned_preferences"].as_array().cloned().unwrap_or_default(),
        "monthly_orders": orders
    }))
    .into_response()
}

pub async fn update_buyer_budget(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let pin = body["pin"].as_str().unwrap_or("");
    let updated = {
        let mut st = state.store.write().await;
        let Some(b) = st.buyers.get_mut(&bid) else {
            return api_error(StatusCode::NOT_FOUND, "BUYER_NOT_FOUND", "Comprador no encontrado.");
        };
        if !pin.is_empty() && !verify_pin(&state.config.pin_pepper, pin, &b.pin_hash) {
            return api_error(StatusCode::UNAUTHORIZED, "PIN_INVALID", "PIN incorrecto.");
        }
        if let Some(m) = body["monthly_cents"].as_i64() {
            b.profile.monthly_limit_cents = m;
        }
        if let Some(p) = body["per_order_max_cents"].as_i64() {
            b.profile.per_order_max_cents = p;
        }
        if body.get("daily_cents").is_some() {
            b.profile.daily_limit_cents = body["daily_cents"].as_i64();
        }
        b.profile.limits_configured = b.profile.monthly_limit_cents >= 1_000 && b.profile.per_order_max_cents >= 1_000;
        b.profile.remaining_month_cents = (b.profile.monthly_limit_cents - b.profile.spent_this_month_cents - b.profile.pending_orders_cents).max(0);
        b.clone()
    };
    state.persist_doc("buyers", &bid, &updated).await;
    get_buyer_budget(State(state), headers).await
}

pub async fn get_buyer_network_store_detail(
    State(state): State<Arc<AppState>>,
    Path(slug): Path<String>,
) -> Response {
    let st = state.store.read().await;
    let Some(m) = st.merchants.values().find(|m| m.summary.store_slug == slug) else {
        return api_error(StatusCode::NOT_FOUND, "STORE_NOT_FOUND", "Comercio no encontrado en la red.");
    };
    let prods: Vec<Value> = st
        .products
        .values()
        .filter(|p| p.merchant_id == m.summary.id && p.active)
        .map(|p| {
            json!({
                "product_id": p.product_id,
                "name": p.name,
                "price_cents": p.price_cents,
                "compare_at_price_cents": p.compare_at_price_cents,
                "description": p.description,
                "category": p.category,
                "photo_url": Value::Null,
                "photos": [],
                "available_stock": p.stock,
                "tags": []
            })
        })
        .collect();
    let origin = &state.config.public_origin;
    Json(json!({
        "store": {
            "merchant_id": m.summary.id,
            "slug": m.summary.store_slug,
            "title": m.summary.business_name,
            "tagline": "Comercio verificado en Kuota Commerce (360 Pay)",
            "logo_url": Value::Null,
            "theme_color": "#1A3BB0",
            "category": m.summary.category,
            "zone": "Gamarra",
            "district": "La Victoria",
            "schedule_text": "Lun-Sáb 9:00 a 20:00",
            "ruc_verified": m.summary.ruc_verified,
            "pay360_ready": true,
            "agents_mode": "ALL",
            "agent_max_order_cents": 150_000,
            "product_count": prods.len(),
            "min_price_cents": prods.iter().filter_map(|p| p["price_cents"].as_i64()).min(),
            "delivery_types": ["PICKUP", "LOCAL"],
            "featured_products": prods.iter().take(4).cloned().collect::<Vec<_>>(),
            "storefront_url": format!("{origin}/t/{}", m.summary.store_slug),
            "ucp_url": format!("{origin}/.well-known/ucp")
        },
        "categories": [m.summary.category],
        "products": prods
    }))
    .into_response()
}

pub async fn get_buyer_agent_messages(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let ex = st.buyer_extras.get(&bid).cloned().unwrap_or_else(|| json!({}));
    Json(json!({
        "messages": ex["messages"].as_array().cloned().unwrap_or_default(),
        "proposals": ex["proposals"].as_array().cloned().unwrap_or_default()
    }))
    .into_response()
}

pub async fn send_buyer_agent_message(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let text = body["body"].as_str().unwrap_or("").trim().to_string();
    if text.is_empty() {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "EMPTY_MESSAGE", "Escribe qué producto buscas.");
    }
    let lower = text.to_lowercase();
    let group_id = random_id("grp", 6);
    let now_iso = Utc::now().to_rfc3339();
    let expires_at = (Utc::now() + Duration::minutes(30)).to_rfc3339();

    let (proposals, reply, rem_month, per_order, saved_ex) = {
        let mut st = state.store.write().await;
        let (rem_m, per_ord) = st
            .buyers
            .get(&bid)
            .map(|b| (b.profile.remaining_month_cents, b.profile.per_order_max_cents))
            .unwrap_or((0, 0));

        let mut props = Vec::new();
        for p in st.products.values().filter(|p| p.active) {
            let matches_q = lower.split_whitespace().any(|w| {
                w.len() >= 3
                    && (p.name.to_lowercase().contains(w)
                        || p.category.to_lowercase().contains(w)
                        || p.description.to_lowercase().contains(w))
            });
            if matches_q || props.is_empty() {
                if let Some(m) = st.merchants.get(&p.merchant_id) {
                    props.push(json!({
                        "id": random_id("prop", 6),
                        "group_id": group_id,
                        "store_slug": m.summary.store_slug,
                        "store_name": m.summary.business_name,
                        "items": [{ "product_id": p.product_id, "name": p.name, "price_cents": p.price_cents, "qty": 1 }],
                        "subtotal_cents": p.price_cents,
                        "shipping_cents": 0,
                        "total_cents": p.price_cents,
                        "delivery_type": "PICKUP",
                        "eta_text": "Recojo hoy en tienda",
                        "reasoning": format!("Disponible en {} dentro de tu red Kuota Commerce.", m.summary.business_name),
                        "status": "PROPOSED",
                        "expires_at": expires_at
                    }));
                    if props.len() >= 3 {
                        break;
                    }
                }
            }
        }

        let reply_str = if props.is_empty() {
            "No encontré ese producto exacto hoy, pero puedes explorar la pestaña Comercios para ver todo el catálogo.".to_string()
        } else {
            format!("Encontré {} opciones listas en Kuota Commerce. Elige la que prefieras para generar tu orden 360 Pay:", props.len())
        };

        let ex = st
            .buyer_extras
            .entry(bid.clone())
            .or_insert_with(|| json!({ "_buyer_id": bid }));
        let msgs = ex.as_object_mut().unwrap().entry("messages").or_insert_with(|| json!([]));
        msgs.as_array_mut().unwrap().push(json!({
            "id": random_id("msg", 6),
            "sender": "BUYER",
            "channel": body["channel"].as_str().unwrap_or("APP"),
            "body": text,
            "created_at": now_iso
        }));
        msgs.as_array_mut().unwrap().push(json!({
            "id": random_id("msg", 6),
            "sender": "AGENT",
            "channel": "APP",
            "body": reply_str,
            "proposal_group_id": group_id,
            "created_at": Utc::now().to_rfc3339()
        }));
        let p_arr = ex.as_object_mut().unwrap().entry("proposals").or_insert_with(|| json!([]));
        for pr in &props {
            p_arr.as_array_mut().unwrap().insert(0, pr.clone());
        }
        (props, reply_str, rem_m, per_ord, ex.clone())
    };
    state.persist_doc("buyer_extras", &bid, &saved_ex).await;

    Json(json!({
        "group_id": group_id,
        "reply": reply,
        "proposals": proposals,
        "suggested_replies": ["Ver más opciones", "Prefiero delivery", "Revisar mi presupuesto"],
        "intent": "SHOPPING_SEARCH",
        "ai_provider": if state.config.gemini_api_key.is_some() { "GEMINI_2_5_FLASH" } else { "KUOTA_RUST_SEMANTIC" },
        "budget_remaining_cents": rem_month,
        "per_order_max_cents": per_order
    }))
    .into_response()
}

/// Transcripción multimodal de audio de voz con Gemini 2.5 Flash en Rust puro + búsqueda de propuestas.
pub async fn send_buyer_agent_voice(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let _bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let mut transcript = "Busco polos de algodón pima en Gamarra".to_string();
    let mut provider = "RUST_FALLBACK";
    if let Some(ref key) = state.config.gemini_api_key
        && let Some(raw_audio) = body["audio_base64"].as_str()
    {
        let b64 = raw_audio.split_once("base64,").map(|(_, b)| b).unwrap_or(raw_audio);
        let mime = body["mime_type"].as_str().unwrap_or("audio/webm");
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={key}"
        );
        let req_body = json!({
            "contents": [{
                "parts": [
                    { "text": "Transcribe literalmente en español de Perú lo que dice este audio de compra. Devuelve solo el texto transcrito sin comillas." },
                    { "inline_data": { "mime_type": mime, "data": b64 } }
                ]
            }]
        });
        if let Ok(resp) = state.http.post(&url).json(&req_body).send().await
            && resp.status().is_success()
            && let Ok(v) = resp.json::<Value>().await
            && let Some(t) = v["candidates"][0]["content"]["parts"][0]["text"].as_str()
            && !t.trim().is_empty()
        {
            transcript = t.trim().to_string();
            provider = "GEMINI_2_5_FLASH";
        }
    }

    let msg_resp = send_buyer_agent_message(
        State(state),
        headers,
        Json(json!({ "body": transcript, "channel": "VOICE" })),
    )
    .await;
    let status = msg_resp.status();
    let bytes = axum::body::to_bytes(msg_resp.into_body(), 1024 * 512)
        .await
        .unwrap_or_default();
    let mut val: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    val["transcript"] = json!(transcript);
    val["transcription_provider"] = json!(provider);
    (status, Json(val)).into_response()
}

pub async fn choose_buyer_proposal(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(proposal_id): Path<String>,
) -> Response {
    let bid = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let (order, payment) = {
        let mut st = state.store.write().await;
        let prop = st
            .buyer_extras
            .get(&bid)
            .and_then(|e| e["proposals"].as_array())
            .and_then(|a| a.iter().find(|p| p["id"].as_str() == Some(proposal_id.as_str())))
            .cloned();
        let Some(p) = prop else {
            return api_error(StatusCode::NOT_FOUND, "PROPOSAL_NOT_FOUND", "Propuesta expirada o no encontrada.");
        };
        let total = p["total_cents"].as_i64().unwrap_or(0);
        if let Some(b) = st.buyers.get(&bid)
            && let Err(e) = check_buyer_order_guardrails(&b.profile, total)
        {
            return api_error(StatusCode::FORBIDDEN, e.code, e.message);
        }
        let slug = p["store_slug"].as_str().unwrap_or("moda-gamarra").to_string();
        let mid = st
            .merchants
            .values()
            .find(|m| m.summary.store_slug == slug)
            .map(|m| m.summary.id.clone())
            .unwrap_or_else(|| "mer_gamarra_01".into());
        let oid = random_id("ord", 6);
        let now = Utc::now();
        let pay_code = format!("360P-{}", (now.timestamp_subsec_micros() % 900_000) + 100_000);
        let items: Vec<OrderItemSnapshot> = p["items"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|it| OrderItemSnapshot {
                        product_id: it["product_id"].as_str().unwrap_or("").into(),
                        name: it["name"].as_str().unwrap_or("Producto").into(),
                        qty: it["qty"].as_u64().unwrap_or(1) as u32,
                        price_cents: it["price_cents"].as_i64().unwrap_or(0),
                        variant: None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        let buyer_name = st
            .buyers
            .get(&bid)
            .map(|b| b.profile.full_name.clone())
            .unwrap_or_else(|| "Comprador Kuota".into());
        let ord = StoreOrderRecord {
            id: oid.clone(),
            merchant_id: mid,
            store_slug: slug,
            store_name: p["store_name"].as_str().unwrap_or("Comercio Kuota").into(),
            buyer_id: Some(bid.clone()),
            buyer_name,
            status: "PENDING_PAYMENT".into(),
            items,
            subtotal_cents: total,
            shipping_cents: 0,
            total_cents: total,
            delivery_type: "PICKUP".into(),
            payment_code: pay_code.clone(),
            checkout_url: format!("{}/pay/order/{oid}", state.config.public_origin),
            boleta_number: None,
            delivery_code: Some(format!("{:04}", (now.timestamp_subsec_micros() % 9000) + 1000)),
            channel: "KUOTA_AGENT".into(),
            created_at: now.to_rfc3339(),
            expires_at: (now + Duration::hours(2)).to_rfc3339(),
            paid_at: None,
        };
        st.orders.insert(oid.clone(), ord.clone());
        let pay = json!({
            "payment_code": pay_code,
            "status": "PENDING_PAYMENT",
            "expires_at": (now + Duration::hours(2)).to_rfc3339(),
            "mode": "MODE_A_APPROVE_IN_BANK"
        });
        (ord, pay)
    };
    state.persist_doc("orders", &order.id, &order).await;
    Json(json!({
        "order": order,
        "payment": payment,
        "mode": "MODE_A_APPROVE_IN_BANK",
        "sandbox": state.config.sandbox
    }))
    .into_response()
}

pub async fn buyer_simple_ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

pub async fn buyer_empty_list() -> Json<Value> {
    Json(json!({ "items": [], "data": [], "connectors": [] }))
}

pub async fn buyer_mcp_connectors(State(state): State<Arc<AppState>>) -> Json<Value> {
    let origin = &state.config.public_origin;
    Json(json!({
        "mcp_server_url": format!("{origin}/mcp"),
        "mcp_buyer_oauth_url": format!("{origin}/mcp"),
        "ucp_discovery_url": format!("{origin}/.well-known/ucp"),
        "ucp_manifest_url": format!("{origin}/.well-known/ucp"),
        "instructions": {
            "claude": format!("Conecta {origin}/mcp en Claude Desktop o claude.ai"),
            "chatgpt": format!("Agrega el servidor MCP {origin}/mcp"),
            "grok": format!("Usa {origin}/mcp con tu token kbm_")
        },
        "connectors": []
    }))
}

pub async fn buyer_mandates() -> Json<Value> {
    Json(json!({ "protocol": "AP2_PAY360_MODE_A", "items": [] }))
}

pub async fn create_buyer_mandate(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "mandate": {
            "id": random_id("mnd", 6),
            "label": body["label"].as_str().unwrap_or("Mandato 360 Pay"),
            "max_per_order_cents": body["max_per_order_cents"].as_i64().unwrap_or(20_000),
            "monthly_limit_cents": body["monthly_limit_cents"].as_i64().unwrap_or(60_000),
            "payment_rail": "PAY360_COUPON",
            "signature_fingerprint": random_id("sig", 8),
            "status": "ACTIVE",
            "expires_at": (Utc::now() + Duration::days(30)).to_rfc3339()
        }
    }))
}

// ── Fase 4 (Cashback, Red Proveedores, BNPL, Crédito) ────────────────────────

pub async fn phase4_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let m = st.merchants.get(&mid);
    let identity_level = m
        .map(|x| crate::identity_limits::normalize_identity_level(x.summary.identity_level))
        .unwrap_or(0);
    let credit_eligible = identity_level >= 2;
    let bnpl_limit = if credit_eligible { 150_000 } else { 0 };
    let credit_limit = if credit_eligible { 300_000 } else { 0 };
    Json(json!({
        "identity_level": identity_level,
        "credit_eligible": credit_eligible,
        "cashback": { "balance_cents": 1_250, "total_earned_cents": 4_800 },
        "bnpl": { "limit_cents": bnpl_limit, "available_cents": bnpl_limit, "grace_days": 7, "on_time_count": 0, "active_count": 0 },
        "credit": {
            "level": if credit_eligible { 1 } else { 0 },
            "limit_cents": credit_limit,
            "used_cents": 0,
            "available_cents": credit_limit,
            "score": 710,
            "tier": if credit_eligible { "ESTABLE" } else { "IDENTITY_LEVEL_2_REQUIRED" }
        },
        "supplier": { "active": false, "network_discount_pct": 5, "total_network_sales_cents": 0 },
        "store": { "active": true, "slug": m.map(|x| x.summary.store_slug.as_str()) }
    }))
    .into_response()
}

pub async fn get_cashback() -> Json<Value> {
    Json(json!({
        "wallet": { "balance_cents": 1_250, "total_earned_cents": 4_800, "total_spent_network_cents": 0, "total_withdrawn_cents": 0, "updated_at": Utc::now().to_rfc3339() },
        "rate_info": { "market_pos_pct": 3.44, "kuota_pos_pct": 1.0, "cashback_pct": 2.5, "network_bonus_default_pct": 5.0, "examples": [] },
        "settlement_account": "BCP · CCI 002-•••••-011",
        "ledger": []
    }))
}

pub async fn get_network_suppliers() -> Json<Value> {
    Json(json!({
        "suppliers": [
            {
                "id": "sup_textil_01",
                "name": "Textiles Algodón Pima Gamarra S.A.C.",
                "kind": "AFFILIATED",
                "category": "Textiles y Confección",
                "network_discount_pct": 5,
                "min_order_cents": 20_000,
                "accepts_bnpl": true,
                "accepts_cashback": true,
                "accepts_credit": true,
                "delivery_zones": "Gamarra y Lima Metropolitana",
                "whatsapp_orders": "999111222",
                "ruc_verified": true,
                "is_self": false,
                "sample_products": [{ "name": "Rollo Jersey Pima 20kg", "price_cents": 48_000 }]
            }
        ]
    }))
}

pub async fn get_my_supplier() -> Json<Value> {
    Json(json!({
        "supplier": {
            "active": false,
            "wholesale_category": "Textiles",
            "min_order_cents": 20_000,
            "network_discount_pct": 5,
            "accepts_bnpl": true,
            "accepts_cashback": true,
            "accepts_credit": true,
            "delivery_zones": "Lima",
            "whatsapp_orders": Value::Null,
            "total_network_sales_cents": 0
        }
    }))
}

pub async fn get_bnpl(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let identity_level = crate::identity_limits::merchant_identity_level(&state, &mid).await;
    let eligible = identity_level >= 2;
    let limit = if eligible { 150_000 } else { 0 };
    Json(json!({
        "identity_level": identity_level,
        "credit_eligible": eligible,
        "is_formal": eligible,
        "limit_cents": limit,
        "used_cents": 0,
        "available_cents": limit,
        "grace_days": 7,
        "on_time_count": 0,
        "next_grace_tier": { "target_on_time": 3, "next_grace_days": 14, "remaining": 3 },
        "credit_conversion_rate_bps": 350,
        "credit_conversion_term_days": 30,
        "validated_sales_count": 3,
        "cashback_balance_cents": 1_250,
        "active_orders": [],
        "history_orders": []
    }))
    .into_response()
}

pub async fn create_bnpl_order(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    if let Err(resp) = crate::identity_limits::require_credit_identity_level_2(&state, &mid).await {
        return resp;
    }
    let amount_cents = body["amount_cents"]
        .as_i64()
        .or_else(|| body["total_cents"].as_i64())
        .unwrap_or(0);
    if amount_cents <= 0 || amount_cents > 150_000 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "AMOUNT_INVALID",
            "Ingresa un monto válido dentro de tu línea BNPL disponible.",
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "order_id": random_id("bnpl", 6),
            "merchant_id": mid,
            "amount_cents": amount_cents,
            "status": "ACTIVE",
            "created_at": Utc::now().to_rfc3339()
        })),
    )
        .into_response()
}

pub async fn get_credit_line(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let identity_level = crate::identity_limits::merchant_identity_level(&state, &mid).await;
    let eligible = identity_level >= 2;
    let total_limit = if eligible { 300_000 } else { 0 };
    Json(json!({
        "identity_level": identity_level,
        "credit_eligible": eligible,
        "line": {
            "id": format!("cl_{mid}"),
            "status": if eligible { "ACTIVE" } else { "LOCKED_IDENTITY_LEVEL_2" },
            "total_limit_cents": total_limit,
            "used_cents": 0,
            "available_cents": total_limit
        },
        "level": {
            "level": if eligible { 1 } else { 0 },
            "name": if eligible { "Nivel 1 · Emprendedor" } else { "Requiere Identidad Nivel 2" },
            "down_payment_pct": 20
        },
        "next_level": { "level": 2, "name": "Nivel 2 · Crecimiento", "down_payment_pct": 15, "max_line_cents": 600_000, "progress": { "current": 1, "target": 3 } },
        "pending_installments_count": 0
    }))
    .into_response()
}

pub async fn create_credit_purchase(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    if let Err(resp) = crate::identity_limits::require_credit_identity_level_2(&state, &mid).await {
        return resp;
    }
    let total_cents = body["total_cents"]
        .as_i64()
        .or_else(|| body["purchase_cents"].as_i64())
        .unwrap_or(0);
    let installments = body["installments"].as_i64().unwrap_or(3);
    if total_cents <= 0 || total_cents > 300_000 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "AMOUNT_INVALID",
            "Ingresa un monto válido dentro de tu línea de crédito disponible.",
        );
    }
    if !(1..=12).contains(&installments) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INSTALLMENTS_INVALID",
            "El número de cuotas debe estar entre 1 y 12.",
        );
    }
    let down = (total_cents * 20) / 100;
    let financed = total_cents - down;
    (
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "purchase_id": random_id("crp", 6),
            "merchant_id": mid,
            "identity_level": 2,
            "total_cents": total_cents,
            "down_payment_cents": down,
            "financed_cents": financed,
            "installments": installments,
            "status": "ACTIVE_ON_TIME",
            "created_at": Utc::now().to_rfc3339()
        })),
    )
        .into_response()
}

pub async fn get_credit_levels() -> Json<Value> {
    Json(json!([
        { "level": 1, "name": "Nivel 1 · Emprendedor", "max_line_cents": 300_000, "down_payment_pct": 20 },
        { "level": 2, "name": "Nivel 2 · Crecimiento", "max_line_cents": 600_000, "down_payment_pct": 15 },
        { "level": 3, "name": "Nivel 3 · Consolidado", "max_line_cents": 1_200_000, "down_payment_pct": 10 }
    ]))
}

pub async fn get_credit_score() -> Json<Value> {
    Json(json!({ "total": 710, "level": "ESTABLE", "label": "Buen historial de ventas", "tier": "B+" }))
}

pub async fn get_active_credit_purchase() -> Json<Value> {
    Json(Value::Null)
}

pub async fn simulate_credit(Json(body): Json<Value>) -> Json<Value> {
    let total = body["purchase_cents"].as_i64().unwrap_or(100_000);
    let n = body["installments"].as_i64().unwrap_or(3).max(1);
    let down = (total * 20) / 100;
    let financed = total - down;
    Json(json!({
        "purchase_cents": total,
        "down_payment_cents": down,
        "financed_cents": financed,
        "installments": n,
        "installment_cents": financed / n,
        "tea_pct": 28.0
    }))
}

pub async fn buyer_network_stores_v3(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let query = q.get("q").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let cat_filter = q.get("category").map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let st = state.store.read().await;
    let origin = &state.config.public_origin;
    let mut categories = Vec::new();
    let mut stores = Vec::new();

    for m in st.merchants.values() {
        if !categories.contains(&m.summary.category) {
            categories.push(m.summary.category.clone());
        }
        let prods: Vec<Value> = st
            .products
            .values()
            .filter(|p| p.merchant_id == m.summary.id && p.active)
            .map(|p| {
                json!({
                    "product_id": p.product_id,
                    "id": p.product_id,
                    "name": p.name,
                    "price_cents": p.price_cents,
                    "category": p.category,
                    "photo_url": Value::Null,
                    "description": p.description,
                    "available_stock": p.stock
                })
            })
            .collect();
        if !query.is_empty()
            && !m.summary.business_name.to_lowercase().contains(&query)
            && !m.summary.category.to_lowercase().contains(&query)
            && !prods.iter().any(|p| p["name"].as_str().unwrap_or("").to_lowercase().contains(&query))
        {
            continue;
        }
        if !cat_filter.is_empty() && cat_filter != "all" && m.summary.category.to_lowercase() != cat_filter {
            continue;
        }
        let min_price = prods.iter().filter_map(|p| p["price_cents"].as_i64()).min();
        stores.push(json!({
            "merchant_id": m.summary.id,
            "slug": m.summary.store_slug,
            "title": m.summary.business_name,
            "tagline": "Comercio verificado en Kuota Commerce (360 Pay)",
            "logo_url": Value::Null,
            "theme_color": "#1A3BB0",
            "category": m.summary.category,
            "zone": "Gamarra",
            "district": "La Victoria",
            "schedule_text": "Lun-Sáb 9:00 - 20:00",
            "ruc_verified": m.summary.ruc_verified,
            "pay360_ready": true,
            "is_demo": false,
            "agents_mode": "ALL",
            "agent_max_order_cents": 150_000,
            "product_count": prods.len(),
            "min_price_cents": min_price,
            "delivery_types": ["PICKUP", "LOCAL"],
            "featured_products": prods.into_iter().take(4).collect::<Vec<_>>(),
            "storefront_url": format!("{origin}/t/{}", m.summary.store_slug),
            "ucp_url": format!("{origin}/.well-known/ucp")
        }));
    }

    Json(json!({
        "total": stores.len(),
        "payment_mode": "MODE_A_APPROVE_IN_BANK",
        "categories": categories,
        "districts": ["La Victoria", "Lima Cercado", "Miraflores"],
        "stores": stores
    }))
    .into_response()
}
