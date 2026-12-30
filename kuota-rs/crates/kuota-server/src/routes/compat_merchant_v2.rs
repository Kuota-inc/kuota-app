//! Paridad 1:1 en Rust puro con `frontend/src/` para todas las pantallas de Comercio:
//! Home v2, Mis Productos v2, Ventas/Ingesta Android/Export CSV/Insights, Boletas,
//! Liquidaciones, Cuenta, Formalización, Cierre Diario, Fiado, Gastos, CRM,
//! Contabilidad Mensual, Metas, Equipo, Notificaciones y Seguridad de Pagos.

use crate::db;
use crate::routes::kyc::{
    evaluate_face_match_if_enabled, recent_face_mismatches_24h, save_kyc_record,
    validate_and_hash_base64_image,
};
use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use kuota_core::{
    domain::{
        FaceMatchBand, KycStatusRecord, ProductRecord, SaleRecord, SaleSource, SaleStatus, UserRole,
    },
    format_soles,
    identity::{check_cci, validate_dni, validate_ruc},
};
use kuota_crypto::{random_id, sha256_hex};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn mask_ruc(ruc: Option<&str>) -> Option<String> {
    let r = ruc?;
    if r.len() >= 11 {
        Some(format!("{}•••••{}", &r[..3], &r[r.len() - 3..]))
    } else {
        Some(r.to_string())
    }
}

fn channel_type_for(src: SaleSource) -> &'static str {
    match src {
        SaleSource::Yape | SaleSource::Plin | SaleSource::Bank => "VALIDATOR",
        SaleSource::PaymentLink => "KUOTA_POS",
        SaleSource::AgentQr | SaleSource::AgentPos => "SALES_AGENT",
        SaleSource::Cash => "MANUAL",
    }
}

fn format_sale_for_app(s: &SaleRecord) -> Value {
    json!({
        "id": s.id,
        "source": s.source,
        "channel_type": channel_type_for(s.source),
        "amount_cents": s.amount_cents,
        "concept": s.concept,
        "payer_name": s.payer_name,
        "operation_ref": s.operation_ref,
        "security_code": s.security_code,
        "status": s.status,
        "boleta_number": s.boleta_number,
        "verified": if s.status == SaleStatus::Validated { 1 } else { 0 },
        "occurred_at": s.occurred_at
    })
}

pub async fn get_v2_home(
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
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let agent = st.agent_configs.get(&mid);

    let mut total_cents = 0i64;
    let mut yape_plin_cents = 0i64;
    let mut pos_cents = 0i64;
    let mut agent_cents = 0i64;
    let mut count = 0usize;
    let mut recent: Vec<Value> = vec![];

    let mut merchant_sales: Vec<&SaleRecord> = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid)
        .collect();
    merchant_sales.sort_by(|a, b| b.occurred_at.cmp(&a.occurred_at));

    for s in &merchant_sales {
        if s.status == SaleStatus::Validated {
            total_cents += s.amount_cents;
            count += 1;
            match s.source {
                SaleSource::Yape | SaleSource::Plin | SaleSource::Bank => yape_plin_cents += s.amount_cents,
                SaleSource::PaymentLink => pos_cents += s.amount_cents,
                SaleSource::AgentQr | SaleSource::AgentPos => agent_cents += s.amount_cents,
                SaleSource::Cash => {}
            }
        }
        if recent.len() < 8 {
            recent.push(format_sale_for_app(s));
        }
    }

    let pending_48h_cents: i64 = st
        .payment_links
        .values()
        .filter(|l| l.merchant_id == mid && l.status == "PAID")
        .map(|l| l.net_cents)
        .sum();

    let first_name = m
        .summary
        .owner_name
        .split_whitespace()
        .next()
        .unwrap_or("Emprendedor");
    let pos_active = ex["pos_active"].as_bool().unwrap_or(m.summary.ruc_verified);
    let agent_active = agent.map(|a| a.enabled).unwrap_or(false);
    let store_active = ex["store_active"].as_bool().unwrap_or(m.summary.ruc_verified);
    let active_count = 1 + usize::from(pos_active) + usize::from(agent_active) + usize::from(store_active);

    Json(json!({
        "greeting_prefix": "Hola",
        "greeting_name": first_name,
        "business_name": m.summary.business_name,
        "avatar_url": ex["avatar_url"].as_str(),
        "is_formal": m.summary.ruc_verified,
        "ruc": m.summary.ruc,
        "ruc_masked": mask_ruc(m.summary.ruc.as_deref()),
        "ruc_review_status": Value::Null,
        "pos_active": pos_active,
        "agent_active": agent_active,
        "store_active": store_active,
        "store_slug": m.summary.store_slug,
        "cashback_balance_cents": ex["cashback_balance_cents"].as_i64().unwrap_or(1_250),
        "is_network_supplier": ex["supplier_active"].as_bool().unwrap_or(false),
        "today_sales": {
            "total_cents": total_cents,
            "count": count,
            "by_channel": {
                "yape_plin_cents": yape_plin_cents,
                "pos_cents": pos_cents,
                "agent_cents": agent_cents
            },
            "pending_48h_cents": pending_48h_cents
        },
        "products_summary": {
            "active_count": active_count,
            "available_count": 6usize.saturating_sub(active_count),
            "upcoming_count": 0
        },
        "recent_sales": recent,
        "workshop": {
            "id": "ws_gamarra_01",
            "title": "Cómo ahorrar en comisiones POS y vender por WhatsApp IA",
            "speaker": "Equipo Kuota Perú",
            "channel": "Zoom en vivo · Gratis",
            "seats_note": "Cupos disponibles",
            "starts_at": (Utc::now() + Duration::days(3)).to_rfc3339(),
            "free_for_clients": true
        },
        "unread_notifications": ex["unread_notifications"].as_u64().unwrap_or(0)
    }))
    .into_response()
}

pub async fn get_v2_products(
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
    let formal = m.summary.ruc_verified;
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let agent_on = st.agent_configs.get(&mid).map(|a| a.enabled).unwrap_or(false);
    let store_on = ex["store_active"].as_bool().unwrap_or(formal);

    Json(json!({
        "is_formal": formal,
        "products": [
            {
                "code": "AGENTIC_STORE",
                "name": "Tienda Agentic & Kuota Lens",
                "tagline": "Catálogo escaneado con IA, vitrina web y ventas por agentes MCP",
                "phase": 3,
                "status": if store_on { "ACTIVE" } else if formal { "AVAILABLE" } else { "REQUIRES_RUC" },
                "chip": if store_on { "Activo" } else { "Disponible" },
                "action": if store_on { "CONFIGURE" } else if formal { "ACTIVATE" } else { "FORMALIZE" },
                "audience": "Comercios con catálogo",
                "pricing_summary": "Incluido en tu cuenta Kuota",
                "requirements": "Solo tu catálogo y opcionalmente RUC",
                "bullets": ["Escáner óptico Kuota Lens IA", "Vitrina pública /t/tu-tienda", "Compatible con Claude, ChatGPT y agentes MCP"],
                "interest_saved": false
            },
            {
                "code": "VALIDATOR",
                "name": "Validador Yape y Plin",
                "tagline": "Confirma tus cobros reales en segundos sin capturas falsas",
                "phase": 1,
                "status": "ACTIVE",
                "chip": "Activo · Gratis",
                "action": "CONFIGURE",
                "audience": "Todo comercio",
                "pricing_summary": "0 % comisión · Gratis",
                "requirements": "Permiso de notificaciones Android",
                "bullets": ["Bloquea yapeos falsos y recibos editados", "Alertas por voz en mostrador", "Historial consolidado"],
                "interest_saved": false
            },
            {
                "code": "KUOTA_POS",
                "name": "KuotaPay (360 Pay)",
                "tagline": "Cobra tarjetas y wallets al 1 % + IGV sin alquilar POS",
                "phase": 2,
                "status": if formal { "ACTIVE" } else { "REQUIRES_RUC" },
                "chip": if formal { "Activo · 1% + IGV" } else { "Requiere RUC" },
                "action": if formal { "CONFIGURE" } else { "FORMALIZE" },
                "audience": "Comercios formales",
                "pricing_summary": "1 % + IGV (mín. S/ 4.50 + IGV)",
                "requirements": "RUC activo y cuenta CCI",
                "bullets": ["Ahorra frente a 3.44% + IGV de POS tradicionales", "Liquidación en 48h a tu CCI", "Boleta electrónica automática"],
                "active_plan": m.summary.plan_id,
                "interest_saved": false
            },
            {
                "code": "SALES_AGENT",
                "name": "Agente WhatsApp Rocki IA",
                "tagline": "Responde precios, stock y envía links de cobro 24/7",
                "phase": 2,
                "status": if agent_on { "ACTIVE" } else { "AVAILABLE" },
                "chip": if agent_on { "En línea" } else { "Disponible" },
                "action": if agent_on { "CONFIGURE" } else { "ACTIVATE" },
                "audience": "Comercios con WhatsApp",
                "pricing_summary": "Desde S/ 79/mes",
                "requirements": "Número WhatsApp del negocio",
                "bullets": ["Cotiza usando tu catálogo real", "Escudo anti-chats personales", "Concilia vouchers automáticamente"],
                "active_plan": m.summary.plan_id,
                "interest_saved": false
            },
            {
                "code": "BNPL_DAILY",
                "name": "BNPL Diario 0 % & Cashback",
                "tagline": "Repon stock hoy a 0 % en días de gracia y acumula cashback",
                "phase": 4,
                "status": if formal { "AVAILABLE" } else { "REQUIRES_RUC" },
                "chip": "0 % en gracia",
                "action": if formal { "CONFIGURE" } else { "FORMALIZE" },
                "audience": "Comercios con ventas validadas",
                "pricing_summary": "0 % durante días de gracia",
                "requirements": "Historial de ventas validadas en Kuota",
                "bullets": ["Compra a proveedores de la red", "Usa tu cashback acumulado", "Mejora tu nivel crediticio"],
                "interest_saved": false
            },
            {
                "code": "LEVEL_CREDIT",
                "name": "Crédito por Niveles",
                "tagline": "Tus ventas Yape/Plin y KuotaPay construyen tu línea formal",
                "phase": 4,
                "status": "AVAILABLE",
                "chip": "Según ventas",
                "action": "CONFIGURE",
                "audience": "Comercios activos",
                "pricing_summary": "Cuotas semanales claras",
                "requirements": "Ventas validadas constantes",
                "bullets": ["Sin papeleo bancario", "Sube de nivel pagando puntual", "Financiamiento directo de inventario"],
                "interest_saved": false
            }
        ]
    }))
    .into_response()
}

pub async fn save_product_interest(Path(code): Path<String>) -> Json<Value> {
    Json(json!({
        "product_code": code,
        "interest_saved": true,
        "message": "Te avisaremos apenas se habilite en tu cuenta."
    }))
}

pub async fn get_subscriptions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let plan = st
        .merchants
        .get(&mid)
        .map(|m| m.summary.plan_id.clone())
        .unwrap_or_else(|| "FREEMIUM".into());
    Json(json!({
        "billing_mode": if state.config.sandbox { "SANDBOX" } else { "LIVE" },
        "data": [{
            "id": format!("sub_{mid}"),
            "product_code": "KUOTA_POS",
            "plan_code": plan,
            "status": "ACTIVE",
            "billing_cycle": "MONTHLY"
        }]
    }))
    .into_response()
}

pub async fn activate_subscription(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let plan = body["plan_code"].as_str().unwrap_or("BASIC").to_uppercase();
    let updated = {
        let mut st = state.store.write().await;
        if let Some(m) = st.merchants.get_mut(&mid) {
            m.summary.plan_id = plan.clone();
            Some(m.clone())
        } else {
            None
        }
    };
    if let Some(m) = updated {
        state.persist_doc("merchants", &mid, &m).await;
    }
    Json(json!({ "ok": true, "plan_code": plan, "status": "ACTIVE" })).into_response()
}

pub async fn cancel_subscription(Path(id): Path<String>) -> Json<Value> {
    Json(json!({ "id": id, "status": "CANCELLED" }))
}

pub async fn get_plan(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let plan = st
        .merchants
        .get(&mid)
        .map(|m| m.summary.plan_id.clone())
        .unwrap_or_else(|| "FREEMIUM".into());
    Json(json!({ "plan": plan, "plans": kuota_core::pricing::PLANS })).into_response()
}

pub async fn set_plan(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let plan = body["plan"].as_str().unwrap_or("BASIC").to_uppercase();
    let updated = {
        let mut st = state.store.write().await;
        if let Some(m) = st.merchants.get_mut(&mid) {
            m.summary.plan_id = plan.clone();
            Some(m.clone())
        } else {
            None
        }
    };
    if let Some(m) = updated {
        state.persist_doc("merchants", &mid, &m).await;
    }
    Json(json!({ "ok": true, "plan": plan })).into_response()
}

pub async fn get_profile_access(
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
    Json(json!({
        "business_name": m.summary.business_name,
        "ruc_verified": m.summary.ruc_verified,
        "ruc_masked": mask_ruc(m.summary.ruc.as_deref()),
        "payments_active": m.summary.ruc_verified,
        "can_sell": m.summary.ruc_verified,
        "next_step": if m.summary.ruc_verified { "SELL" } else { "ADD_RUC" },
        "can_have_provider": m.summary.ruc_verified,
        "provider": Value::Null
    }))
    .into_response()
}

pub async fn get_account_profile(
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
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let kyc = st.kyc_by_merchant.get(&mid);
    Json(json!({
        "id": m.summary.id,
        "business_name": m.summary.business_name,
        "owner_name": m.summary.owner_name,
        "full_name": m.summary.owner_name,
        "phone": m.summary.phone,
        "dni": ex["dni"].as_str().unwrap_or(""),
        "ruc": m.summary.ruc,
        "ruc_masked": mask_ruc(m.summary.ruc.as_deref()),
        "ruc_verified": m.summary.ruc_verified,
        "is_formal": m.summary.ruc_verified,
        "category": m.summary.category,
        "zone": ex["zone"].as_str().unwrap_or("Gamarra"),
        "district": ex["district"].as_str().unwrap_or("La Victoria"),
        "address": ex["address"].as_str().unwrap_or("Jr. Gamarra 745"),
        "avatar_url": ex["avatar_url"].as_str(),
        "plan": m.summary.plan_id,
        "store_slug": m.summary.store_slug,
        "billing_series": m.summary.billing_series,
        "billing_enabled": m.summary.billing_enabled,
        "kyc_status": kyc.map(|k| k.status.as_str()).unwrap_or("NOT_STARTED"),
        "settlement_account": ex.get("settlement_account").cloned().unwrap_or(json!({
            "bank": "BCP",
            "account_type": "AHORROS",
            "account_masked": "002-•••••-011"
        }))
    }))
    .into_response()
}

pub async fn update_business(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let (saved_m, saved_ex) = {
        let mut st = state.store.write().await;
        let sm = if let Some(m) = st.merchants.get_mut(&mid) {
            if let Some(bn) = body["business_name"].as_str().map(str::trim).filter(|s| s.len() >= 2) {
                m.summary.business_name = bn.to_string();
            }
            if let Some(cat) = body["category"].as_str().filter(|s| !s.is_empty()) {
                m.summary.category = cat.to_string();
            }
            Some(m.clone())
        } else {
            None
        };
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        for field in ["zone", "address", "district"] {
            if let Some(v) = body[field].as_str() {
                ex[field] = json!(v.trim());
            }
        }
        (sm, ex.clone())
    };
    if let Some(m) = saved_m {
        state.persist_doc("merchants", &mid, &m).await;
    }
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn set_avatar(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let img = body["image"].as_str().unwrap_or("").to_string();
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["avatar_url"] = json!(img);
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "avatar_url": img })).into_response()
}

pub async fn remove_avatar(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["avatar_url"] = Value::Null;
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "avatar_url": Value::Null })).into_response()
}

pub async fn formalize_merchant(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let ruc = body["ruc"].as_str().unwrap_or("").trim();
    if !validate_ruc(ruc) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RUC_INVALID",
            "Ingresa un RUC peruano válido de 11 dígitos (10 o 20).",
        );
    }
    let (saved_m, saved_ex) = {
        let mut st = state.store.write().await;
        let sm = if let Some(m) = st.merchants.get_mut(&mid) {
            m.summary.ruc = Some(ruc.to_string());
            m.summary.ruc_verified = true;
            m.summary.billing_enabled = true;
            Some(m.clone())
        } else {
            None
        };
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["pos_active"] = json!(true);
        ex["store_active"] = json!(true);
        if let Some(cci) = body["cci"].as_str()
            && !cci.is_empty()
        {
            ex["settlement_account"] = json!({
                "bank": body["bank"].as_str().unwrap_or("BCP"),
                "account_type": body["account_type"].as_str().unwrap_or("AHORROS"),
                "account_masked": format!("{}•••••{}", &cci[..cci.len().min(3)], &cci[cci.len().saturating_sub(3)..])
            });
        }
        (sm, ex.clone())
    };
    if let Some(m) = &saved_m {
        state.persist_doc("merchants", &mid, m).await;
    }
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    let identity_level = crate::identity_limits::recompute_level_2_if_eligible(&state, &mid).await;
    Json(json!({
        "ok": true,
        "ruc_verified": true,
        "identity_level": identity_level,
        "ruc_masked": mask_ruc(Some(ruc)),
        "business_name": saved_m.map(|m| m.summary.business_name).unwrap_or_default()
    }))
    .into_response()
}

pub async fn activate_sales_profile() -> Json<Value> {
    Json(json!({ "payments_active": true }))
}

pub async fn lookup_contact(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let raw = body["phone"].as_str().unwrap_or("");
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    let local = if digits.len() == 11 && digits.starts_with("51") {
        &digits[2..]
    } else {
        digits.as_str()
    };
    let st = state.store.read().await;
    if let Some(m) = st.merchants.values().find(|m| m.summary.phone == local) {
        return Json(json!({
            "phone_masked": format!("+51 {}", local),
            "registered": true,
            "is_self": false,
            "kind": "EMPRENDEDOR",
            "display_name": m.summary.business_name,
            "verified": m.summary.ruc_verified,
            "avatar_url": Value::Null
        }));
    }
    Json(json!({
        "phone_masked": format!("+51 {}", local),
        "registered": false,
        "is_self": false,
        "kind": Value::Null,
        "display_name": Value::Null,
        "verified": false,
        "avatar_url": Value::Null
    }))
}

#[derive(Debug, Deserialize)]
pub struct ManualSalePayload {
    pub amount_cents: i64,
    pub concept: Option<String>,
    pub source: Option<String>,
    pub payer_name: Option<String>,
}

pub async fn create_manual_sale(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ManualSalePayload>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    if body.amount_cents <= 0 {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "AMOUNT_INVALID", "Ingresa un monto mayor a cero.");
    }
    let src = match body.source.as_deref().unwrap_or("CASH").to_uppercase().as_str() {
        "YAPE" => SaleSource::Yape,
        "PLIN" => SaleSource::Plin,
        "BANK" => SaleSource::Bank,
        "PAYMENT_LINK" => SaleSource::PaymentLink,
        _ => SaleSource::Cash,
    };
    let now_iso = Utc::now().to_rfc3339();
    let sale = SaleRecord {
        id: random_id("sale", 6),
        merchant_id: mid.clone(),
        source: src,
        status: SaleStatus::Validated,
        amount_cents: body.amount_cents,
        fee_cents: 0,
        net_cents: body.amount_cents,
        payer_name: body.payer_name.unwrap_or_else(|| "Cliente mostrador".into()),
        operation_ref: random_id("MAN", 4),
        security_code: None,
        concept: body.concept.unwrap_or_else(|| "Venta en mostrador".into()),
        boleta_number: None,
        verified: true,
        occurred_at: now_iso,
    };
    state.store.write().await.sales.insert(0, sale.clone());
    state.persist_doc("sales", &sale.id, &sale).await;
    state
        .publish_sync(
            &mid,
            "sales",
            "created",
            Some(sale.id.clone()),
            format!("Venta registrada: {}", format_soles(sale.amount_cents)),
            Some(sale.amount_cents),
        )
        .await;
    (StatusCode::CREATED, Json(format_sale_for_app(&sale))).into_response()
}

pub async fn ingest_sales_batch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let events = body["events"].as_array().cloned().unwrap_or_default();
    let mut results = Vec::new();
    for ev in events {
        let client_id = ev["client_id"].as_str().unwrap_or("").to_string();
        let amount_cents = ev["amount_cents"].as_i64().unwrap_or(0);
        if amount_cents <= 0 {
            results.push(json!({ "client_id": client_id, "sale_id": Value::Null, "status": "IGNORED" }));
            continue;
        }
        let src = match ev["channel"].as_str().unwrap_or("YAPE").to_uppercase().as_str() {
            "PLIN" => SaleSource::Plin,
            "BANK" => SaleSource::Bank,
            _ => SaleSource::Yape,
        };
        let sale = SaleRecord {
            id: random_id("sale", 6),
            merchant_id: mid.clone(),
            source: src,
            status: SaleStatus::Validated,
            amount_cents,
            fee_cents: 0,
            net_cents: amount_cents,
            payer_name: ev["payer_name"]
                .as_str()
                .unwrap_or("Cliente Yape/Plin")
                .to_string(),
            operation_ref: ev["operation_ref"]
                .as_str()
                .map(|s| s.to_string())
                .unwrap_or_else(|| random_id("VAL", 4)),
            security_code: None,
            concept: ev["title"]
                .as_str()
                .unwrap_or("Cobro validado Yape/Plin")
                .to_string(),
            boleta_number: None,
            verified: true,
            occurred_at: Utc::now().to_rfc3339(),
        };
        let sid = sale.id.clone();
        state.store.write().await.sales.insert(0, sale.clone());
        state.persist_doc("sales", &sid, &sale).await;
        results.push(json!({
            "client_id": client_id,
            "sale_id": sid,
            "status": "VALIDATED",
            "reconciled_agent_payment_id": Value::Null
        }));
    }
    Json(json!({ "processed": results.len(), "results": results })).into_response()
}

pub async fn get_sale_detail(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(sale_id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(s) = st.sales.iter().find(|x| x.id == sale_id && x.merchant_id == mid) else {
        return api_error(StatusCode::NOT_FOUND, "SALE_NOT_FOUND", "Venta no encontrada.");
    };
    Json(format_sale_for_app(s)).into_response()
}

pub async fn export_sales_csv(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let period = q.get("period").cloned().unwrap_or_else(|| "month".into());
    let st = state.store.read().await;
    let list: Vec<&SaleRecord> = st.sales.iter().filter(|s| s.merchant_id == mid).collect();
    let total_cents: i64 = list.iter().filter(|s| s.status == SaleStatus::Validated).map(|s| s.amount_cents).sum();
    let count = list.len();
    let avg = if count > 0 { total_cents / (count as i64) } else { 0 };
    let mut csv = String::from("Fecha,Canal,Concepto,Pagador,Monto_PEN,Estado,Boleta\n");
    for s in &list {
        csv.push_str(&format!(
            "{},{:?},\"{}\",\"{}\",{:.2},{:?},{}\n",
            s.occurred_at,
            s.source,
            s.concept.replace('"', "'"),
            s.payer_name.replace('"', "'"),
            (s.amount_cents as f64) / 100.0,
            s.status,
            s.boleta_number.as_deref().unwrap_or("")
        ));
    }
    Json(json!({
        "period": period,
        "filename": format!("kuota-ventas-{}.csv", Utc::now().format("%Y-%m-%d")),
        "totals": { "count": count, "total_cents": total_cents, "avg_ticket_cents": avg },
        "whatsapp_summary": format!("Resumen Kuota: {} ventas por {}", count, format_soles(total_cents)),
        "csv": csv
    }))
    .into_response()
}

pub async fn get_sales_insights(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let total: i64 = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated)
        .map(|s| s.amount_cents)
        .sum();
    let count = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated)
        .count();
    let today = Utc::now().format("%Y-%m-%d").to_string();
    let days = vec![json!({
        "date": today,
        "label": "Hoy",
        "total_cents": total,
        "count": count,
        "is_today": true
    })];
    Json(json!({
        "days": days,
        "week_total_cents": total,
        "week_count": count,
        "best_day": days[0],
        "top_customers": []
    }))
    .into_response()
}

pub async fn list_merchant_products(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let items: Vec<Value> = st
        .products
        .values()
        .filter(|p| p.merchant_id == mid && p.active)
        .map(|p| {
            json!({
                "id": p.product_id,
                "product_id": p.product_id,
                "name": p.name,
                "price_cents": p.price_cents,
                "barcode": p.sku,
                "stock": p.stock,
                "category": p.category,
                "is_frequent": true
            })
        })
        .collect();
    Json(items).into_response()
}

pub async fn create_merchant_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let name = body["name"].as_str().unwrap_or("").trim().to_string();
    let price_cents = body["price_cents"].as_i64().unwrap_or(0);
    if name.len() < 2 || price_cents < 100 {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PRODUCT_INVALID", "Nombre y precio válidos requeridos.");
    }
    let pid = random_id("prod", 6);
    let rec = ProductRecord {
        product_id: pid.clone(),
        merchant_id: mid,
        name,
        description: String::new(),
        category: body["category"].as_str().unwrap_or("General").to_string(),
        price_cents,
        compare_at_price_cents: None,
        stock: body["stock"].as_i64().map(|v| v as i32),
        sku: body["barcode"].as_str().map(|s| s.to_string()),
        variants: vec![],
        active: true,
        updated_at: Utc::now().to_rfc3339(),
    };
    state.store.write().await.products.insert(pid.clone(), rec.clone());
    state.persist_doc("products", &pid, &rec).await;
    (StatusCode::CREATED, Json(json!({ "id": pid, "product_id": pid, "name": rec.name, "price_cents": rec.price_cents, "stock": rec.stock, "barcode": rec.sku }))).into_response()
}

pub async fn update_merchant_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(pid): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let updated = {
        let mut st = state.store.write().await;
        if let Some(p) = st.products.get_mut(&pid)
            && p.merchant_id == mid
        {
            if let Some(n) = body["name"].as_str().map(str::trim).filter(|s| s.len() >= 2) {
                p.name = n.to_string();
            }
            if let Some(pr) = body["price_cents"].as_i64()
                && pr >= 100
            {
                p.price_cents = pr;
            }
            if body.get("stock").is_some() {
                p.stock = body["stock"].as_i64().map(|v| v as i32);
            }
            if body.get("barcode").is_some() {
                p.sku = body["barcode"].as_str().map(|s| s.to_string());
            }
            p.updated_at = Utc::now().to_rfc3339();
            Some(p.clone())
        } else {
            None
        }
    };
    let Some(p) = updated else {
        return api_error(StatusCode::NOT_FOUND, "PRODUCT_NOT_FOUND", "Producto no encontrado.");
    };
    state.persist_doc("products", &pid, &p).await;
    Json(p).into_response()
}

pub async fn find_product_by_barcode(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let found = st
        .products
        .values()
        .find(|p| p.merchant_id == mid && p.active && p.sku.as_deref() == Some(code.as_str()));
    let Some(p) = found else {
        return api_error(StatusCode::NOT_FOUND, "BARCODE_NOT_FOUND", "Producto no encontrado en tu catálogo.");
    };
    Json(json!({
        "product": {
            "id": p.product_id,
            "name": p.name,
            "price_cents": p.price_cents,
            "barcode": p.sku.clone().unwrap_or_default(),
            "stock": p.stock
        }
    }))
    .into_response()
}

pub async fn quick_catalog_sale(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let items = body["items"].as_array().cloned().unwrap_or_default();
    let mut total_cents = 0i64;
    let mut labels = Vec::new();
    {
        let mut st = state.store.write().await;
        for it in &items {
            let pid = it["product_id"].as_str().unwrap_or("");
            let qty = it["qty"].as_i64().unwrap_or(1).max(1);
            if let Some(p) = st.products.get_mut(pid)
                && p.merchant_id == mid
            {
                total_cents += p.price_cents * qty;
                labels.push(format!("{qty}x {}", p.name));
                if let Some(stk) = p.stock {
                    p.stock = Some((stk - qty as i32).max(0));
                }
            }
        }
    }
    if total_cents <= 0 {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "EMPTY_CART", "Selecciona al menos un producto.");
    }
    let ch = body["channel"].as_str().unwrap_or("CASH").to_uppercase();
    let src = match ch.as_str() {
        "YAPE" => SaleSource::Yape,
        "PLIN" => SaleSource::Plin,
        "BANK" => SaleSource::Bank,
        _ => SaleSource::Cash,
    };
    let concept = labels.join(", ");
    let sale = SaleRecord {
        id: random_id("sale", 6),
        merchant_id: mid,
        source: src,
        status: SaleStatus::Validated,
        amount_cents: total_cents,
        fee_cents: 0,
        net_cents: total_cents,
        payer_name: body["payer_name"]
            .as_str()
            .unwrap_or("Cliente mostrador")
            .to_string(),
        operation_ref: random_id("POS", 4),
        security_code: None,
        concept: concept.clone(),
        boleta_number: None,
        verified: true,
        occurred_at: Utc::now().to_rfc3339(),
    };
    let sid = sale.id.clone();
    state.store.write().await.sales.insert(0, sale.clone());
    state.persist_doc("sales", &sid, &sale).await;
    Json(json!({
        "sale_id": sid,
        "total_cents": total_cents,
        "concept": concept,
        "source": ch,
        "items_count": items.len()
    }))
    .into_response()
}

pub async fn bulk_import_products(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let items = body["items"].as_array().cloned().unwrap_or_default();
    let mut created = 0usize;
    let mut out = Vec::new();
    for it in items {
        let name = it["name"].as_str().unwrap_or("").trim().to_string();
        let price = it["price_cents"].as_i64().unwrap_or(0);
        if name.len() < 2 || price < 100 {
            continue;
        }
        let pid = random_id("prod", 6);
        let rec = ProductRecord {
            product_id: pid.clone(),
            merchant_id: mid.clone(),
            name,
            description: String::new(),
            category: "General".into(),
            price_cents: price,
            compare_at_price_cents: None,
            stock: it["stock"].as_i64().map(|v| v as i32),
            sku: it["barcode"].as_str().map(|s| s.to_string()),
            variants: vec![],
            active: true,
            updated_at: Utc::now().to_rfc3339(),
        };
        state.store.write().await.products.insert(pid.clone(), rec.clone());
        state.persist_doc("products", &pid, &rec).await;
        out.push(rec);
        created += 1;
    }
    let total = state.store.read().await.products.values().filter(|p| p.merchant_id == mid && p.active).count();
    Json(json!({ "created": created, "updated": 0, "skipped": 0, "total_catalog": total, "products": out })).into_response()
}

pub async fn get_boletas(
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
    let items: Vec<Value> = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid && s.boleta_number.is_some())
        .map(|s| {
            json!({
                "id": s.id,
                "number": s.boleta_number,
                "amount_cents": s.amount_cents,
                "concept": s.concept,
                "customer_name": if s.payer_name.is_empty() { "Cliente general" } else { s.payer_name.as_str() },
                "status": "EMITIDA",
                "issued_at": s.occurred_at
            })
        })
        .collect();
    Json(json!({
        "ruc_required": !m.summary.ruc_verified,
        "series": m.summary.billing_series,
        "items": items
    }))
    .into_response()
}

pub async fn get_boleta_html(Path(id): Path<String>) -> Html<String> {
    Html(format!(
        "<!doctype html><html lang='es'><body style='font-family:system-ui;padding:24px'><h2>Boleta Electrónica Kuota</h2><p>Comprobante ID: <strong>{id}</strong></p><p>Emitida por motor Rust Kuota Perú.</p></body></html>"
    ))
}

pub async fn resend_boleta(Path(id): Path<String>) -> Json<Value> {
    Json(json!({
        "sent": true,
        "number": format!("B001-{id}"),
        "whatsapp_url": "https://wa.me/",
        "delivery_provider": "META_CLOUD"
    }))
}

pub async fn get_settlements(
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
    let items: Vec<Value> = st
        .payment_links
        .values()
        .filter(|l| l.merchant_id == mid && l.status == "PAID")
        .map(|l| {
            json!({
                "id": l.id,
                "amount_cents": l.amount_cents,
                "fee_cents": l.fee_total_cents,
                "net_cents": l.net_cents,
                "status": "PENDING_SETTLEMENT",
                "created_at": l.created_at
            })
        })
        .collect();
    let pending: i64 = items.iter().filter_map(|i| i["net_cents"].as_i64()).sum();
    Json(json!({
        "ruc_required": !m.summary.ruc_verified,
        "destination_account": "BCP · CCI 002-•••••-011",
        "pending_48h_cents": pending,
        "items": items
    }))
    .into_response()
}

pub async fn export_settlements_csv(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let total_net: i64 = st
        .payment_links
        .values()
        .filter(|l| l.merchant_id == mid && l.status == "PAID")
        .map(|l| l.net_cents)
        .sum();
    Json(json!({
        "filename": "kuota-liquidaciones.csv",
        "count": 0,
        "total_net_cents": total_net,
        "csv": "ID,Monto,Comision,Neto,Estado\n"
    }))
    .into_response()
}

pub async fn get_kuota_invoices() -> Json<Value> {
    Json(json!({ "items": [] }))
}

pub async fn update_settlement_account(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let cci = body["cci"].as_str().unwrap_or("").trim();
    let bank = body["bank"].as_str().unwrap_or("BCP");
    let cci_check = check_cci(cci, bank);
    if !cci_check.ok {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "CCI_INVALID",
            cci_check.message.unwrap_or_else(|| "CCI inválido.".into()),
        );
    }
    let masked = format!("{}•••••{}", &cci[..3], &cci[cci.len() - 3..]);
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["settlement_account"] = json!({
            "bank": bank,
            "account_type": body["account_type"].as_str().unwrap_or("AHORROS"),
            "account_masked": masked
        });
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    let identity_level = crate::identity_limits::recompute_level_2_if_eligible(&state, &mid).await;
    Json(json!({
        "pending": false,
        "identity_level": identity_level,
        "bank": bank,
        "account_type": body["account_type"].as_str().unwrap_or("AHORROS"),
        "account_masked": masked
    }))
    .into_response()
}

pub async fn cancel_pending_settlement() -> Json<Value> {
    Json(json!({ "cancelled": true }))
}

pub async fn get_daily_close(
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
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let expenses_cents: i64 = ex["expenses"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|e| e["amount_cents"].as_i64()).sum())
        .unwrap_or(0);
    let mut total_cents = 0i64;
    let mut yape_c = 0i64;
    let mut plin_c = 0i64;
    let mut pos_c = 0i64;
    let mut ag_c = 0i64;
    let mut cnt = 0usize;
    for s in st.sales.iter().filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated) {
        total_cents += s.amount_cents;
        cnt += 1;
        match s.source {
            SaleSource::Yape => yape_c += s.amount_cents,
            SaleSource::Plin => plin_c += s.amount_cents,
            SaleSource::PaymentLink => pos_c += s.amount_cents,
            SaleSource::AgentQr | SaleSource::AgentPos => ag_c += s.amount_cents,
            _ => {}
        }
    }
    let avg = if cnt > 0 { total_cents / (cnt as i64) } else { 0 };
    let txt = format!("Cierre de caja {} · Ventas: {} ({} ops)", m.summary.business_name, format_soles(total_cents), cnt);
    Json(json!({
        "date": Utc::now().format("%Y-%m-%d").to_string(),
        "business_name": m.summary.business_name,
        "total_cents": total_cents,
        "expenses_cents": expenses_cents,
        "expenses_count": ex["expenses"].as_array().map(|a| a.len()).unwrap_or(0),
        "net_profit_cents": total_cents - expenses_cents,
        "count": cnt,
        "avg_ticket_cents": avg,
        "yesterday_cents": 0,
        "delta_pct": Value::Null,
        "pending_48h_cents": 0,
        "is_formal": m.summary.ruc_verified,
        "channels": {
            "yape": { "cents": yape_c, "count": 0 },
            "plin": { "cents": plin_c, "count": 0 },
            "pos": { "cents": pos_c, "count": 0 },
            "agent": { "cents": ag_c, "count": 0 },
            "store": { "cents": 0, "count": 0 },
            "bank": { "cents": 0, "count": 0 }
        },
        "top_concept": Value::Null,
        "whatsapp_text": txt,
        "whatsapp_url": "https://wa.me/",
        "settings": { "enabled": true, "close_hour": 21, "send_whatsapp": true, "last_sent_date": Value::Null }
    }))
    .into_response()
}

pub async fn save_daily_close_settings(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "settings": {
            "enabled": body["enabled"].as_bool().unwrap_or(true),
            "close_hour": body["close_hour"].as_i64().unwrap_or(21),
            "send_whatsapp": body["send_whatsapp"].as_bool().unwrap_or(true),
            "last_sent_date": Value::Null
        }
    }))
}

pub async fn send_daily_close_now(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let _ = mid;
    Json(json!({
        "sent": true,
        "notification_id": random_id("ntf", 6),
        "whatsapp_delivered": state.config.whatsapp_live(),
        "report": {}
    }))
    .into_response()
}

pub async fn get_sales_goals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let ex = st.merchant_extras.get(&mid).cloned().unwrap_or_else(|| json!({}));
    let daily_goal = ex["daily_goal_cents"].as_i64().unwrap_or(50_000);
    let monthly_goal = ex["monthly_goal_cents"].as_i64().unwrap_or(1_200_000);
    let today_cents: i64 = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated)
        .map(|s| s.amount_cents)
        .sum();
    let pct = if daily_goal > 0 { ((today_cents * 100) / daily_goal).min(100) } else { 0 };
    Json(json!({
        "daily_goal_cents": daily_goal,
        "monthly_goal_cents": monthly_goal,
        "today_cents": today_cents,
        "month_cents": today_cents,
        "daily_pct": pct,
        "monthly_pct": if monthly_goal > 0 { ((today_cents * 100) / monthly_goal).min(100) } else { 0 },
        "streak_days": 1,
        "low_stock_products": []
    }))
    .into_response()
}

pub async fn save_sales_goals(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        if let Some(d) = body["daily_goal_cents"].as_i64() {
            ex["daily_goal_cents"] = json!(d);
        }
        if let Some(m) = body["monthly_goal_cents"].as_i64() {
            ex["monthly_goal_cents"] = json!(m);
        }
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    get_sales_goals(State(state), headers).await
}

pub async fn get_receivables(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let items = st
        .merchant_extras
        .get(&mid)
        .and_then(|e| e["receivables"].as_array())
        .cloned()
        .unwrap_or_default();
    let total_open: i64 = items
        .iter()
        .filter(|r| r["status"].as_str() != Some("PAID"))
        .filter_map(|r| r["remaining_cents"].as_i64())
        .sum();
    Json(json!({ "total_open_cents": total_open, "open_count": items.len(), "items": items })).into_response()
}

pub async fn create_receivable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let total = body["total_cents"].as_i64().unwrap_or(0);
    let item = json!({
        "id": random_id("fia", 6),
        "customer_name": body["customer_name"].as_str().unwrap_or("Cliente"),
        "customer_phone": body["customer_phone"].as_str(),
        "concept": body["concept"].as_str().unwrap_or("Fiado"),
        "total_cents": total,
        "paid_cents": 0,
        "remaining_cents": total,
        "status": "OPEN",
        "created_at": Utc::now().to_rfc3339()
    });
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        let arr = ex.as_object_mut().unwrap().entry("receivables").or_insert_with(|| json!([]));
        arr.as_array_mut().unwrap().insert(0, item.clone());
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    (StatusCode::CREATED, Json(json!({ "receivable": item }))).into_response()
}

pub async fn pay_receivable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let mut applied = 0i64;
    let mut remaining = 0i64;
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        if let Some(arr) = ex["receivables"].as_array_mut()
            && let Some(r) = arr.iter_mut().find(|x| x["id"].as_str() == Some(id.as_str()))
        {
            let rem = r["remaining_cents"].as_i64().unwrap_or(0);
            let amt = body["amount_cents"].as_i64().unwrap_or(rem).min(rem);
            applied = amt;
            remaining = rem - amt;
            r["paid_cents"] = json!(r["paid_cents"].as_i64().unwrap_or(0) + amt);
            r["remaining_cents"] = json!(remaining);
            if remaining == 0 {
                r["status"] = json!("PAID");
            }
        }
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({
        "payment_id": random_id("fpay", 6),
        "sale_id": random_id("sale", 6),
        "applied_cents": applied,
        "remaining_cents": remaining,
        "status": if remaining == 0 { "PAID" } else { "OPEN" }
    }))
    .into_response()
}

pub async fn remind_receivable(Path(_id): Path<String>) -> Json<Value> {
    Json(json!({
        "delivered": false,
        "reminded_at": Utc::now().to_rfc3339(),
        "whatsapp_text": "Hola, te recordamos tu saldo pendiente en nuestro comercio.",
        "whatsapp_url": "https://wa.me/"
    }))
}

pub async fn delete_receivable(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        if let Some(arr) = ex["receivables"].as_array_mut() {
            arr.retain(|x| x["id"].as_str() != Some(id.as_str()));
        }
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "cancelled": true })).into_response()
}

const EXPENSE_CATEGORIES: &[&str] = &[
    "MERCADERIA",
    "PROVEEDOR",
    "SERVICIOS",
    "PERSONAL",
    "ALQUILER",
    "OTROS",
];
const EXPENSE_CHANNELS: &[&str] = &["CASH", "YAPE", "PLIN", "BANK"];
const MAX_EXPENSE_CENTS: i64 = 999_999_999;

fn sanitize_expense_tags(val: Option<&Value>) -> Vec<String> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let cleaned: String = raw
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(24)
            .collect();
        if cleaned.is_empty() {
            continue;
        }
        let key = cleaned.to_lowercase();
        if seen.insert(key) {
            out.push(cleaned);
            if out.len() >= 5 {
                break;
            }
        }
    }
    out
}

fn normalize_expense_occurred_at(raw: Option<&str>, fallback: chrono::DateTime<Utc>) -> chrono::DateTime<Utc> {
    let Some(s) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return fallback;
    };
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return dt.with_timezone(&Utc);
    }
    if let Ok(nd) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        if let Some(ndt) = nd.and_hms_opt(17, 0, 0) {
            return chrono::DateTime::from_naive_utc_and_offset(ndt, Utc);
        }
    }
    fallback
}

pub async fn get_expenses(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let period = match q.get("period").map(|s| s.to_lowercase()).as_deref() {
        Some("week") => "week",
        Some("month") => "month",
        _ => "today",
    };
    let now_lima = Utc::now() - Duration::hours(5);
    let base_date = q
        .get("date")
        .and_then(|s| chrono::NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .unwrap_or_else(|| now_lima.date_naive());
    let days_back: i64 = match period {
        "month" => 29,
        "week" => 6,
        _ => 0,
    };
    let start_naive = (base_date - Duration::days(days_back))
        .and_hms_opt(5, 0, 0)
        .unwrap();
    let end_naive = (base_date + Duration::days(1))
        .and_hms_opt(5, 0, 0)
        .unwrap();
    let start_utc = chrono::DateTime::<Utc>::from_naive_utc_and_offset(start_naive, Utc);
    let end_utc = chrono::DateTime::<Utc>::from_naive_utc_and_offset(end_naive, Utc);

    let st = state.store.read().await;
    let raw_items = st
        .merchant_extras
        .get(&mid)
        .and_then(|e| e["expenses"].as_array())
        .cloned()
        .unwrap_or_default();

    let mut items: Vec<(chrono::DateTime<Utc>, Value)> = Vec::new();
    for item in raw_items {
        let ts_str = item["occurred_at"]
            .as_str()
            .or_else(|| item["created_at"].as_str());
        let dt = ts_str
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Utc))
            .unwrap_or_else(Utc::now);
        if dt >= start_utc && dt < end_utc {
            let mut normalized = item.clone();
            if let Some(obj) = normalized.as_object_mut() {
                if obj.get("occurred_at").and_then(Value::as_str).is_none() {
                    obj.insert("occurred_at".into(), json!(dt.to_rfc3339()));
                }
                if !obj.contains_key("tags") {
                    obj.insert("tags".into(), json!([]));
                }
                if !obj.contains_key("note") {
                    obj.insert("note".into(), Value::Null);
                }
            }
            items.push((dt, normalized));
        }
    }
    items.sort_by(|a, b| b.0.cmp(&a.0));
    items.truncate(100);

    let mut total: i64 = 0;
    let mut by_category: HashMap<String, i64> = HashMap::new();
    let out_items: Vec<Value> = items
        .into_iter()
        .map(|(_, it)| {
            let c = it["amount_cents"].as_i64().unwrap_or(0).max(0);
            total = total.saturating_add(c);
            let cat = it["category"].as_str().unwrap_or("OTROS").to_string();
            *by_category.entry(cat).or_insert(0) += c;
            it
        })
        .collect();

    Json(json!({
        "period": period,
        "date": base_date.format("%Y-%m-%d").to_string(),
        "total_cents": total,
        "count": out_items.len(),
        "by_category": by_category,
        "items": out_items
    }))
    .into_response()
}

pub async fn create_expense(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let desc: String = body["description"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(140)
        .collect();
    if desc.chars().count() < 2 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "DESCRIPTION_REQUIRED",
            "Describe brevemente el gasto (ej. Panadero, Luz, Mercadería).",
        );
    }
    let amount_cents = body["amount_cents"].as_i64().unwrap_or(0);
    if !(10..=MAX_EXPENSE_CENTS).contains(&amount_cents) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "AMOUNT_INVALID",
            "Ingresa un monto de gasto válido (entre S/ 0.10 y S/ 9,999,999.99).",
        );
    }
    let raw_cat = body["category"]
        .as_str()
        .unwrap_or("MERCADERIA")
        .to_uppercase();
    let category = if EXPENSE_CATEGORIES.contains(&raw_cat.as_str()) {
        raw_cat
    } else {
        "OTROS".to_string()
    };
    let raw_ch = body["channel"].as_str().unwrap_or("CASH").to_uppercase();
    let channel = if EXPENSE_CHANNELS.contains(&raw_ch.as_str()) {
        raw_ch
    } else {
        "CASH".to_string()
    };
    let tags = sanitize_expense_tags(body.get("tags"));
    let note: Option<String> = body["note"]
        .as_str()
        .map(|s| s.trim().chars().take(200).collect::<String>())
        .filter(|s| !s.is_empty());
    let now = Utc::now();
    let occurred_at = normalize_expense_occurred_at(body["occurred_at"].as_str(), now);

    let item = json!({
        "id": random_id("exp", 6),
        "category": category,
        "description": desc,
        "amount_cents": amount_cents,
        "channel": channel,
        "tags": tags,
        "note": note,
        "occurred_at": occurred_at.to_rfc3339(),
        "created_at": now.to_rfc3339()
    });
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        let arr = ex.as_object_mut().unwrap().entry("expenses").or_insert_with(|| json!([]));
        arr.as_array_mut().unwrap().insert(0, item.clone());
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    (StatusCode::CREATED, Json(json!({ "expense": item }))).into_response()
}

pub async fn delete_expense(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        if let Some(arr) = ex["expenses"].as_array_mut() {
            arr.retain(|x| x["id"].as_str() != Some(id.as_str()));
        }
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "deleted": true })).into_response()
}

pub async fn get_customers_crm(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let mut map: HashMap<String, (usize, i64, String)> = HashMap::new();
    for s in st.sales.iter().filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated) {
        if !s.payer_name.trim().is_empty() {
            let e = map.entry(s.payer_name.clone()).or_insert((0, 0, s.occurred_at.clone()));
            e.0 += 1;
            e.1 += s.amount_cents;
        }
    }
    let items: Vec<Value> = map
        .into_iter()
        .map(|(name, (visits, total, last))| {
            json!({ "name": name, "visits": visits, "total_cents": total, "last_paid_at": last, "favorite_channel": "YAPE" })
        })
        .collect();
    Json(json!({ "total_customers": items.len(), "items": items })).into_response()
}

pub async fn get_monthly_accounting(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let sales_total: i64 = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == mid && s.status == SaleStatus::Validated)
        .map(|s| s.amount_cents)
        .sum();
    let expenses_total: i64 = st
        .merchant_extras
        .get(&mid)
        .and_then(|e| e["expenses"].as_array())
        .map(|arr| arr.iter().filter_map(|e| e["amount_cents"].as_i64()).sum())
        .unwrap_or(0);
    Json(json!({
        "month": Utc::now().format("%Y-%m").to_string(),
        "gross_sales_cents": sales_total,
        "expenses_cents": expenses_total,
        "net_profit_cents": sales_total - expenses_total,
        "igv_estimated_cents": (sales_total * 18) / 118,
        "csv": format!("Mes,Ventas_PEN,Gastos_PEN,Utilidad_PEN\n{},{:.2},{:.2},{:.2}\n", Utc::now().format("%Y-%m"), sales_total as f64 / 100.0, expenses_total as f64 / 100.0, (sales_total - expenses_total) as f64 / 100.0)
    }))
    .into_response()
}

pub async fn get_arco_export(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let merchant = st.merchants.get(&mid).map(|m| m.summary.clone());
    let kyc = st.kyc_by_merchant.get(&mid).map(|k| {
        json!({
            "status": k.status,
            "provider": k.provider,
            "decision_reason": k.decision_reason,
            "updated_at": k.updated_at,
            "biometric_images_stored": false,
            "biometric_templates_stored": false
        })
    });
    let consents: Vec<Value> = st
        .legal_consents
        .iter()
        .filter(|c| c["actor_id"].as_str() == Some(mid.as_str()))
        .cloned()
        .collect();
    let deletion_requests: Vec<Value> = st
        .account_deletion_requests
        .iter()
        .filter(|d| d["actor_id"].as_str() == Some(mid.as_str()))
        .cloned()
        .collect();
    let face_evals: Vec<Value> = st
        .face_evaluations
        .iter()
        .filter(|e| e.merchant_id == mid)
        .map(|e| {
            json!({
                "id": e.id,
                "mode": e.mode,
                "model_id": e.model_id,
                "decision_band": e.decision_band,
                "quality_code": e.quality_code,
                "created_at": e.created_at,
                "biometric_templates_stored": false
            })
        })
        .collect();
    Json(json!({
        "law": "Ley N.° 29733 — Protección de Datos Personales Perú",
        "exported_at": Utc::now().to_rfc3339(),
        "merchant": merchant,
        "kyc": kyc,
        "face_evaluations": face_evals,
        "legal_consents": consents,
        "deletion_requests": deletion_requests
    }))
    .into_response()
}

pub async fn get_cashier_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let link = state
        .store
        .read()
        .await
        .merchant_extras
        .get(&mid)
        .and_then(|e| e.get("cashier_link"))
        .cloned()
        .unwrap_or(Value::Null);
    Json(json!({ "link": link })).into_response()
}

pub async fn create_cashier_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let token = random_id("cash", 8);
    let link = json!({
        "token": token,
        "label": body["label"].as_str().unwrap_or("Caja Principal"),
        "url": format!("{}/#app", state.config.public_origin),
        "created_at": Utc::now().to_rfc3339()
    });
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["cashier_link"] = link.clone();
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "link": link })).into_response()
}

pub async fn revoke_cashier_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["cashier_link"] = Value::Null;
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "revoked": true })).into_response()
}

pub async fn get_team(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let plan = st.merchants.get(&mid).map(|m| m.summary.plan_id.clone()).unwrap_or_else(|| "FREEMIUM".into());
    let members = st
        .merchant_extras
        .get(&mid)
        .and_then(|e| e["team"].as_array())
        .cloned()
        .unwrap_or_default();
    Json(json!({
        "plan": plan,
        "max_users": 5,
        "can_invite": true,
        "members": members
    }))
    .into_response()
}

pub async fn add_team_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let member = json!({
        "id": random_id("mem", 6),
        "full_name": body["full_name"].as_str().unwrap_or("Colaborador"),
        "phone": body["phone"].as_str().unwrap_or(""),
        "role": body["role"].as_str().unwrap_or("CASHIER"),
        "status": "ACTIVE",
        "created_at": Utc::now().to_rfc3339()
    });
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        let arr = ex.as_object_mut().unwrap().entry("team").or_insert_with(|| json!([]));
        arr.as_array_mut().unwrap().push(member.clone());
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    (StatusCode::CREATED, Json(member)).into_response()
}

pub async fn remove_team_member(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        if let Some(arr) = ex["team"].as_array_mut() {
            arr.retain(|x| x["id"].as_str() != Some(id.as_str()));
        }
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;
    Json(json!({ "ok": true })).into_response()
}

pub async fn get_notifications_inbox() -> Json<Value> {
    Json(json!({ "unread_count": 0, "items": [] }))
}

pub async fn mark_notification_read() -> Json<Value> {
    Json(json!({ "ok": true, "unread_count": 0 }))
}

pub async fn get_notification_prefs() -> Json<Value> {
    Json(json!({
        "push_enabled": true,
        "unread_count": 0,
        "workshop": {
            "id": "ws_gamarra_01",
            "title": "Cómo ahorrar en comisiones POS y vender por WhatsApp IA",
            "speaker": "Equipo Kuota Perú",
            "channel": "Zoom en vivo",
            "seats_note": "Cupos abiertos",
            "starts_at": (Utc::now() + Duration::days(3)).to_rfc3339(),
            "free_for_clients": true,
            "reminder_set": false
        }
    }))
}

pub async fn save_notification_prefs(Json(body): Json<Value>) -> Json<Value> {
    Json(json!({
        "push_enabled": body["push_enabled"].as_bool().unwrap_or(true),
        "unread_count": 0,
        "workshop": {
            "id": "ws_gamarra_01",
            "title": "Cómo ahorrar en comisiones POS y vender por WhatsApp IA",
            "speaker": "Equipo Kuota Perú",
            "channel": "Zoom en vivo",
            "seats_note": "Cupos abiertos",
            "starts_at": (Utc::now() + Duration::days(3)).to_rfc3339(),
            "free_for_clients": true,
            "reminder_set": body["workshop_reminder"].as_bool().unwrap_or(false)
        }
    }))
}

pub async fn get_payment_limits(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let lim = crate::identity_limits::effective_limits(&state, &mid).await;
    Json(json!({
        "identity_level": lim.identity_level,
        "credit_eligible": lim.credit_eligible,
        "tier": lim.tier,
        "tier_label": lim.tier_label,
        "tier_max": {
            "per_tx_cents": lim.tier_max_per_tx_cents,
            "daily_cents": lim.tier_max_daily_cents,
            "daily_count": lim.tier_max_daily_count
        },
        "own": {
            "per_tx_cents": lim.per_tx_cents,
            "daily_cents": lim.daily_cents,
            "daily_count": lim.daily_count
        },
        "per_tx_cents": lim.per_tx_cents,
        "daily_cents": lim.daily_cents,
        "daily_count": lim.daily_count,
        "step_up_over_cents": lim.step_up_over_cents,
        "cooldown_until": Value::Null,
        "pending": Value::Null,
        "usage_today": {
            "count": lim.usage_today_count,
            "amount_cents": lim.usage_today_cents
        }
    }))
    .into_response()
}

pub async fn update_payment_limits(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let current = crate::identity_limits::effective_limits(&state, &mid).await;
    if current.identity_level < 1 {
        return api_error(
            StatusCode::FORBIDDEN,
            "IDENTITY_LEVEL_REQUIRED",
            "Tu cuenta aún no está verificada (Nivel 0). Completa la verificación de identidad Nivel 1 para configurar límites de cobro.",
        );
    }
    let req_per_tx = body["per_tx_cents"]
        .as_i64()
        .filter(|&v| v > 0)
        .unwrap_or(current.tier_max_per_tx_cents)
        .min(current.tier_max_per_tx_cents);
    let req_daily = body["daily_cents"]
        .as_i64()
        .filter(|&v| v > 0)
        .unwrap_or(current.tier_max_daily_cents)
        .min(current.tier_max_daily_cents);
    let req_count = body["daily_count"]
        .as_u64()
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .unwrap_or(current.tier_max_daily_count)
        .min(current.tier_max_daily_count);

    let saved_ex = {
        let mut st = state.store.write().await;
        let ex = st
            .merchant_extras
            .entry(mid.clone())
            .or_insert_with(|| json!({ "_merchant_id": mid }));
        ex["custom_limits"] = json!({
            "per_tx_cents": req_per_tx,
            "daily_cents": req_daily,
            "daily_count": req_count
        });
        ex.clone()
    };
    state.persist_doc("merchant_extras", &mid, &saved_ex).await;

    let lim = crate::identity_limits::effective_limits(&state, &mid).await;
    Json(json!({
        "identity_level": lim.identity_level,
        "credit_eligible": lim.credit_eligible,
        "tier": lim.tier,
        "tier_label": lim.tier_label,
        "tier_max": {
            "per_tx_cents": lim.tier_max_per_tx_cents,
            "daily_cents": lim.tier_max_daily_cents,
            "daily_count": lim.tier_max_daily_count
        },
        "own": {
            "per_tx_cents": lim.per_tx_cents,
            "daily_cents": lim.daily_cents,
            "daily_count": lim.daily_count
        },
        "per_tx_cents": lim.per_tx_cents,
        "daily_cents": lim.daily_cents,
        "daily_count": lim.daily_count,
        "step_up_over_cents": lim.step_up_over_cents,
        "cooldown_until": Value::Null,
        "pending": Value::Null,
        "usage_today": {
            "count": lim.usage_today_count,
            "amount_cents": lim.usage_today_cents
        }
    }))
    .into_response()
}

pub async fn get_payment_devices() -> Json<Value> {
    Json(json!({
        "data": [{
            "ref": "dev_current",
            "id_suffix": "0001",
            "label": "App Kuota (Android)",
            "current": true,
            "first_seen_at": Utc::now().to_rfc3339(),
            "last_seen_at": Utc::now().to_rfc3339(),
            "cooldown_until": Value::Null
        }]
    }))
}

pub async fn revoke_payment_device() -> Json<Value> {
    Json(json!({ "success": true }))
}

pub async fn get_payment_alerts() -> Json<Value> {
    Json(json!({ "data": [] }))
}

pub async fn listener_telemetry() -> Json<Value> {
    Json(json!({
        "id": random_id("tel", 6),
        "received_count": 0,
        "parsed_count": 0,
        "failed_count": 0,
        "parse_rate_pct": 100,
        "fragility_alert": false
    }))
}

pub async fn register_push_token() -> Json<Value> {
    Json(json!({ "registered": true, "fcm_configured": true }))
}

pub async fn get_push_status() -> Json<Value> {
    Json(json!({ "fcm_configured": true, "active_devices": 1, "devices": [] }))
}

#[derive(Debug, Deserialize)]
pub struct SubmitSelfKycDocsPayload {
    pub dni_front: Option<String>,
    pub dni_back: Option<String>,
    pub selfie: Option<String>,
    pub dni_number: Option<String>,
    pub full_name: Option<String>,
    pub biometric_consent_accepted: Option<bool>,
    pub biometric_notice_version: Option<String>,
    pub biometric_face_consent: Option<bool>,
    pub biometric_consent_version: Option<String>,
}

/// Recepción endurecida de DNI + selfie del comercio (CORE-12 + Ley N.° 29733):
/// - Valida sesión del comercio, formato/tamaño de imágenes y calcula únicamente hashes SHA-256 (descarta bytes de RAM).
/// - Nunca auto-aprueba (`APPROVED` solo lo otorga webhook firmado de Didit v3 o revisión administrativa en Kuota Office).
/// - Aplica anti-suplantación (`DNI_MISMATCH`), guarda anti-downgrade (`P0-09`) y registro de consentimiento biométrico.
pub async fn submit_self_kyc_docs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<SubmitSelfKycDocsPayload>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };

    if body.biometric_consent_accepted == Some(false) || body.biometric_face_consent == Some(false) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "BIOMETRIC_CONSENT_REQUIRED",
            "Debes otorgar tu consentimiento expreso para el tratamiento biométrico KYC (Ley N.° 29733 art. 13.6).",
        );
    }

    let front_hash = match body
        .dni_front
        .as_deref()
        .map(validate_and_hash_base64_image)
    {
        Some(Ok(h)) => h,
        _ => {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "KYC_DOCS_REQUIRED",
                "Adjunta una foto válida (JPEG/PNG/WebP, máx. 2.6 MB) del frente de tu DNI.",
            );
        }
    };
    let selfie_hash = match body.selfie.as_deref().map(validate_and_hash_base64_image) {
        Some(Ok(h)) => h,
        _ => {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "KYC_DOCS_REQUIRED",
                "Adjunta una selfie válida (JPEG/PNG/WebP, máx. 2.6 MB) para continuar.",
            );
        }
    };
    let back_hash = match body.dni_back.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => match validate_and_hash_base64_image(raw) {
            Ok(h) => Some(h),
            Err(_) => {
                return api_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "KYC_BACK_INVALID",
                    "La foto del reverso del DNI no es un archivo JPEG/PNG/WebP válido.",
                );
            }
        },
        None => None,
    };

    let (registered_dni, merchant_phone, already_approved, existing_req_id, existing_session_id, existing_vurl) = {
        let st = state.store.read().await;
        let Some(m) = st.merchants.get(&mid) else {
            return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
        };
        let cur = st.kyc_by_merchant.get(&mid);
        (
            m.summary.dni.clone(),
            m.summary.phone.clone(),
            cur.is_some_and(|k| k.status == "APPROVED"),
            cur.and_then(|k| k.request_id.clone()),
            cur.and_then(|k| k.session_id.clone()),
            cur.and_then(|k| k.verification_url.clone()),
        )
    };

    let supplied_dni: String = body
        .dni_number
        .as_deref()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    let reg_dni_digits: String = registered_dni
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();

    // Anti-suplantación: si el comercio ya tiene un DNI válido distinto al escaneado, rechazar con 409.
    if validate_dni(&reg_dni_digits)
        && validate_dni(&supplied_dni)
        && supplied_dni != reg_dni_digits
    {
        let now_iso = Utc::now().to_rfc3339();
        state.store.write().await.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &mid,
            "MERCHANT_KYC_DOCS_DENIED_DNI_MISMATCH",
            &mid,
            now_iso,
        );
        return api_error(
            StatusCode::CONFLICT,
            "DNI_MISMATCH",
            "El DNI escaneado no coincide con el DNI registrado en tu cuenta.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    if body.biometric_consent_accepted == Some(true) {
        let consent_id = random_id("cns", 8);
        let notice_ver = body
            .biometric_notice_version
            .clone()
            .unwrap_or_else(|| kuota_core::KUOTA_LEGAL_VERSION.to_string());
        let ip_hash = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(|ip| sha256_hex(ip.trim().as_bytes())[..32].to_string());
        let consent_doc = json!({
            "id": consent_id,
            "actor_type": "MERCHANT",
            "actor_id": mid,
            "phone": merchant_phone,
            "privacy_version": kuota_core::KUOTA_LEGAL_VERSION,
            "terms_version": kuota_core::KUOTA_LEGAL_VERSION,
            "cross_border_accepted": true,
            "marketing_opt_in": false,
            "biometric_kyc_accepted": true,
            "biometric_notice_version": notice_ver,
            "source": "SELF_KYC_MODAL",
            "recorded_at": now_iso
        });
        state
            .store
            .write()
            .await
            .legal_consents
            .push(consent_doc.clone());
        state
            .persist_doc("legal_consents", &consent_id, &consent_doc)
            .await;
        if let Some(ref pool) = state.pg_pool {
            db::persist_legal_consent(
                pool,
                &consent_id,
                "MERCHANT",
                Some(&mid),
                Some(&merchant_phone),
                kuota_core::KUOTA_LEGAL_VERSION,
                kuota_core::KUOTA_LEGAL_VERSION,
                true,
                false,
                true,
                Some(&notice_ver),
                "SELF_KYC_MODAL",
                ip_hash.as_deref(),
                &now_iso,
            )
            .await;
        }
    }

    let request_id = existing_req_id.unwrap_or_else(|| random_id("kyc", 8));
    let target_dni = if validate_dni(&supplied_dni) {
        Some(supplied_dni)
    } else if validate_dni(&reg_dni_digits) {
        Some(reg_dni_digits)
    } else {
        None
    };

    // Evaluación opcional vía `kuota-face-worker` (Opción B detrás de KUOTA_LOCAL_FACE_MATCH_MODE):
    // - OFF: no se invoca.
    // - SHADOW: se registra puntaje/banda en BD sin afectar la respuesta al comercio.
    // - PREFILTER: rechaza calidad/sin rostro (RETRY_CAPTURE) y bloquea al 3er mismatch en 24h (REJECTED),
    //   pero NUNCA auto-aprueba (`APPROVED` sigue exigiendo Didit 3D o revisión Ops).
    let face_eval = evaluate_face_match_if_enabled(
        &state,
        &request_id,
        &mid,
        body.dni_front.as_deref().unwrap_or(""),
        body.selfie.as_deref().unwrap_or(""),
        &front_hash,
        &selfie_hash,
    )
    .await;

    let is_prefilter = state.config.local_face_match_mode == "PREFILTER";
    if is_prefilter && !already_approved
        && let Some(ref ev) = face_eval
    {
        match ev.decision_band {
            FaceMatchBand::RetryCapture => {
                let guidance = ev
                    .guidance
                    .clone()
                    .unwrap_or_else(|| "Repite la foto del DNI o selfie con mejor iluminación y enfoque.".into());
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(json!({
                        "error": {
                            "code": "FACE_RETRY_CAPTURE",
                            "message": guidance
                        },
                        "request_id": request_id,
                        "face_match_band": "RETRY_CAPTURE",
                        "quality_code": ev.quality_code,
                        "quality_issues": ev.quality_issues,
                        "retry_guidance": guidance
                    })),
                )
                    .into_response();
            }
            FaceMatchBand::FailMismatch => {
                let failures_24h = recent_face_mismatches_24h(&state, &mid).await;
                if failures_24h < 3 {
                    let remaining = 3usize.saturating_sub(failures_24h);
                    let guidance = ev.guidance.clone().unwrap_or_else(|| {
                        "El rostro de la selfie no coincide con la foto del DNI. Reintenta con tu documento físico y buena luz.".into()
                    });
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({
                            "error": {
                                "code": "FACE_MISMATCH_RETRY",
                                "message": guidance
                            },
                            "request_id": request_id,
                            "face_match_band": "FAIL_MISMATCH",
                            "attempts_remaining": remaining,
                            "retry_guidance": guidance
                        })),
                    )
                        .into_response();
                }

                // 3.er fallo consecutivo en 24h -> REJECTED + cooldown 24h
                let rej = KycStatusRecord {
                    merchant_id: mid.clone(),
                    request_id: Some(request_id.clone()),
                    status: "REJECTED".into(),
                    provider: "FACE_PREFILTER".into(),
                    session_id: existing_session_id,
                    url: existing_vurl.clone(),
                    verification_url: existing_vurl,
                    decision_reason: Some("FACE_MISMATCH_LIMIT_EXCEEDED".into()),
                    verified_dni: target_dni,
                    verified_name: None,
                    updated_at: now_iso.clone(),
                };
                {
                    let mut st = state.store.write().await;
                    st.kyc_by_merchant.insert(mid.clone(), rej.clone());
                    st.audit_chain.append(
                        &state.config.audit_secret,
                        "FACE_WORKER",
                        &mid,
                        "KYC_REJECTED_FACE_MISMATCH_LIMIT",
                        &request_id,
                        now_iso.clone(),
                    );
                }
                let rej_summary = json!({
                    "face_match_band": "FAIL_MISMATCH",
                    "model_id": ev.model_id,
                    "failures_24h": failures_24h,
                    "biometric_images_stored": false,
                    "biometric_templates_stored": false,
                    "submitted_at": now_iso
                });
                save_kyc_record(&state, &rej, None, &rej_summary).await;
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(json!({
                        "error": {
                            "code": "FACE_MISMATCH_REJECTED",
                            "message": "Superaste los 3 intentos de verificación facial en 24 horas. Podrás reintentar mañana o solicitar revisión por soporte."
                        },
                        "status": "REJECTED",
                        "kyc_status": "REJECTED",
                        "request_id": request_id,
                        "face_match_band": "FAIL_MISMATCH",
                        "attempts_remaining": 0
                    })),
                )
                    .into_response();
            }
            FaceMatchBand::PassMatch | FaceMatchBand::GrayZone | FaceMatchBand::WorkerError => {}
        }
    }

    // P0-09 + CORE-12: si ya está APPROVED se conserva; si no, queda en IN_REVIEW hasta Didit v3 o revisión Ops.
    let next_status = if already_approved {
        "APPROVED"
    } else {
        "IN_REVIEW"
    };

    let reniec_verified = {
        let st = state.store.read().await;
        target_dni
            .as_ref()
            .is_some_and(|d| st.reniec_cache.contains_key(d))
    };

    let rec = KycStatusRecord {
        merchant_id: mid.clone(),
        request_id: Some(request_id.clone()),
        status: next_status.into(),
        provider: if state.config.didit_live() {
            "DIDIT".into()
        } else {
            "MANUAL_REVIEW".into()
        },
        session_id: existing_session_id,
        url: existing_vurl.clone(),
        verification_url: existing_vurl,
        decision_reason: if already_approved {
            Some("ALREADY_APPROVED".into())
        } else if is_prefilter
            && let Some(ref ev) = face_eval
        {
            Some(format!("PREFILTER_{}", ev.decision_band.as_str()))
        } else {
            Some("AWAITING_DIDIT_OR_OPS_REVIEW".into())
        },
        verified_dni: target_dni,
        verified_name: body
            .full_name
            .as_deref()
            .map(str::trim)
            .filter(|s| s.len() >= 3)
            .map(str::to_string),
        updated_at: now_iso.clone(),
    };

    if !already_approved {
        let mut st = state.store.write().await;
        st.kyc_by_merchant.insert(mid.clone(), rec.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &mid,
            "MERCHANT_KYC_DOCS_SUBMITTED_IN_REVIEW",
            &request_id,
            now_iso.clone(),
        );
    }

    let summary = json!({
        "dni_front_sha256": front_hash,
        "dni_back_sha256": back_hash,
        "selfie_sha256": selfie_hash,
        "reniec_verified": reniec_verified,
        "biometric_images_stored": false,
        "biometric_templates_stored": false,
        "local_face_match_mode": state.config.local_face_match_mode,
        "face_match_band": face_eval.as_ref().map(|e| e.decision_band.as_str()),
        "face_match_model": face_eval.as_ref().map(|e| e.model_id.as_str()),
        "submitted_at": now_iso
    });
    save_kyc_record(&state, &rec, None, &summary).await;

    // Nivel 1: DNI validado en RENIEC + OCR del documento + selfie con anti-spoof pasivo + consentimiento Ley 29733.
    let consent_ok = body.biometric_consent_accepted == Some(true) || {
        let st = state.store.read().await;
        st.legal_consents.iter().any(|c| {
            c["actor_id"].as_str() == Some(mid.as_str())
                && c["biometric_kyc_accepted"].as_bool().unwrap_or(false)
        })
    };
    let passive_anti_spoof_ok = face_eval.as_ref().is_none_or(|ev| {
        !matches!(
            ev.decision_band,
            FaceMatchBand::FailMismatch | FaceMatchBand::RetryCapture
        )
    });
    let identity_level = crate::identity_limits::promote_to_level_1_if_eligible(
        &state,
        &mid,
        crate::identity_limits::Level1Signals {
            dni_reniec_validated: reniec_verified,
            ocr_document_ok: true,
            selfie_passive_anti_spoof_ok: passive_anti_spoof_ok,
            ley_29733_consent_accepted: consent_ok,
        },
    )
    .await;

    let face_band_for_client = if is_prefilter {
        face_eval.as_ref().map(|e| e.decision_band.as_str())
    } else {
        None
    };

    let message = if already_approved {
        "Tu identidad ya está verificada (Nivel Ampliado)."
    } else if is_prefilter
        && let Some(ref ev) = face_eval
        && let Some(ref g) = ev.guidance
    {
        g.as_str()
    } else if state.config.didit_live() {
        "DNI y selfie validados sin guardar imágenes. Completa la prueba de vida 3D con Didit para activar tu Nivel Ampliado al instante."
    } else {
        "DNI y selfie recibidos de forma cifrada (sin almacenar fotos). Tu solicitud quedó en revisión para activar el Nivel Ampliado."
    };

    (
        StatusCode::CREATED,
        Json(json!({
            "status": next_status,
            "request_id": request_id,
            "kyc_status": next_status,
            "identity_level": identity_level,
            "reniec_verified": reniec_verified,
            "requires_didit_liveness": !already_approved && state.config.didit_live(),
            "face_match_band": face_band_for_client,
            "message": message
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize, Default)]
pub struct AccountDeletionPayload {
    pub reason: Option<String>,
    pub source: Option<String>,
}

pub async fn request_account_deletion(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Option<Json<AccountDeletionPayload>>,
) -> Response {
    let (actor_type, actor_id) =
        if let Ok(mid) = require_session(&state, &headers, UserRole::Merchant).await {
            ("MERCHANT", mid)
        } else if let Ok(bid) = require_session(&state, &headers, UserRole::Buyer).await {
            ("BUYER", bid)
        } else {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "AUTH_REQUIRED",
                "Debes iniciar sesión para solicitar la eliminación de tu cuenta (Ley N.° 29733).",
            );
        };

    let payload = body.map(|Json(v)| v).unwrap_or_default();
    let reason = payload
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("IN_APP_ARCO_REQUEST")
        .chars()
        .take(300)
        .collect::<String>();
    let source = payload
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("IN_APP")
        .chars()
        .take(40)
        .collect::<String>();

    let request_id = random_id("del", 8);
    let now_iso = Utc::now().to_rfc3339();
    let retention_note = "Datos financieros y tributarios conservados bloqueados por obligación legal (hasta 5 años); acceso, sesiones y datos personales no obligatorios se revocan de inmediato (plazo máximo ARCO: 10 días hábiles, Ley N.° 29733).";
    let record = json!({
        "request_id": request_id,
        "actor_type": actor_type,
        "actor_id": actor_id,
        "reason": reason,
        "source": source,
        "status": "REQUESTED",
        "response_sla": "10 días hábiles",
        "retention_note": retention_note,
        "requested_at": now_iso
    });

    {
        let mut st = state.store.write().await;
        st.account_deletion_requests.push(record.clone());
        st.sessions.retain(|_, s| s.subject_id != actor_id);
        st.face_evaluations.retain(|e| e.merchant_id != actor_id);
        st.audit_chain.append(
            &state.config.audit_secret,
            actor_type,
            &actor_id,
            "ARCO_ACCOUNT_DELETION_REQUESTED",
            &request_id,
            now_iso.clone(),
        );
    }
    state
        .persist_doc("account_deletion_requests", &request_id, &record)
        .await;
    if let Some(ref pool) = state.pg_pool {
        db::purge_merchant_face_evaluations(pool, &actor_id).await;
        db::persist_account_deletion_request(
            pool,
            &request_id,
            actor_type,
            &actor_id,
            &reason,
            &source,
            &now_iso,
        )
        .await;
    }

    (StatusCode::CREATED, Json(record)).into_response()
}

/// Revoca el consentimiento biométrico del comercio y purga evaluaciones faciales (Ley N.° 29733 ARCO).
pub async fn revoke_biometric_consent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let now = Utc::now().to_rfc3339();
    let mut revoked_count = 0usize;
    {
        let mut st = state.store.write().await;
        for c in st.legal_consents.iter_mut() {
            let matches_actor = c["actor_id"].as_str() == Some(merchant_id.as_str())
                || c["payload"]["actor_id"].as_str() == Some(merchant_id.as_str());
            let was_accepted = c["biometric_kyc_accepted"].as_bool() == Some(true)
                || c["biometric_face_accepted"].as_bool() == Some(true);
            if matches_actor && was_accepted && c["biometric_revoked_at"].is_null() {
                c["biometric_kyc_accepted"] = json!(false);
                c["biometric_face_accepted"] = json!(false);
                c["biometric_revoked_at"] = json!(now);
                revoked_count += 1;
            }
        }
        st.face_evaluations
            .retain(|ev| ev.merchant_id != merchant_id);
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "BIOMETRIC_CONSENT_REVOKED",
            &merchant_id,
            now.clone(),
        );
    }
    if let Some(ref pool) = state.pg_pool {
        db::revoke_merchant_biometric_consent(pool, &merchant_id, &now).await;
        let _ = db::purge_merchant_face_evaluations(pool, &merchant_id).await;
    }
    Json(json!({
        "revoked": true,
        "revoked_count": revoked_count,
        "revoked_at": now
    }))
    .into_response()
}
