//! Superficie 2 del Ecosistema Rust: Kuota Office & Growth CRM (`kuota-growth-office`).
//! - Métricas reales de comercios, MRR por plan, GMV diario, Go-Live Readiness 8 puntos y pipeline Gamarra/Lima.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::domain::{GoLiveCheck, GrowthLeadRecord, OfficeOverview, SaleStatus};
use kuota_crypto::random_id;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

fn build_readiness_checks(state: &AppState, audit_ok: bool) -> Vec<GoLiveCheck> {
    vec![
        GoLiveCheck {
            key: "postgres".into(),
            label: "Base de datos PostgreSQL + 64 migraciones".into(),
            ok: state.pg_pool.is_some(),
            provider: state.storage_mode.clone(),
            detail: format!("{} migraciones aplicadas", state.migrations_applied.load(std::sync::atomic::Ordering::Relaxed)),
        },
        GoLiveCheck {
            key: "reniec".into(),
            label: "RENIEC / SUNAT en vivo".into(),
            ok: state.config.reniec_api_token.is_some(),
            provider: state.config.reniec_provider.clone(),
            detail: "Consulta DNI/RUC oficial".into(),
        },
        GoLiveCheck {
            key: "didit".into(),
            label: "KYC Biométrico Didit v3".into(),
            ok: state.config.didit_live(),
            provider: "DIDIT".into(),
            detail: "Liveness + anti-suplantación DNI".into(),
        },
        GoLiveCheck {
            key: "gemini".into(),
            label: "Kuota Lens IA / Gemini Vision".into(),
            ok: state.config.gemini_api_key.is_some(),
            provider: "GEMINI_2_5_FLASH".into(),
            detail: "Escáner GS1 + visión óptica".into(),
        },
        GoLiveCheck {
            key: "whatsapp".into(),
            label: "Meta WhatsApp Cloud API v21".into(),
            ok: state.config.whatsapp_live(),
            provider: "META_GRAPH_V21".into(),
            detail: "Rocki IA + captura de vouchers".into(),
        },
        GoLiveCheck {
            key: "pay360".into(),
            label: "360 Pay Producción".into(),
            ok: state.config.pay360_api_key.is_some() && !state.config.sandbox,
            provider: "360PAY".into(),
            detail: if state.config.sandbox { "En modo SANDBOX".into() } else { "Producción activa".into() },
        },
        GoLiveCheck {
            key: "livekit".into(),
            label: "Kuota CX LiveKit VoIP".into(),
            ok: state.config.livekit_live(),
            provider: "LIVEKIT_JWT".into(),
            detail: state.config.livekit_url.clone(),
        },
        GoLiveCheck {
            key: "audit_hmac".into(),
            label: "Bitácora HMAC-SHA256 encadenada".into(),
            ok: audit_ok,
            provider: "KUOTA_CRYPTO_RUST".into(),
            detail: "Integridad criptográfica verificada".into(),
        },
    ]
}

pub async fn get_overview(State(state): State<Arc<AppState>>) -> Json<OfficeOverview> {
    let st = state.store.read().await;
    let total_merchants = st.merchants.len();
    let verified_ruc_count = st.merchants.values().filter(|m| m.summary.ruc_verified).count();
    let total_buyers = st.buyers.len();

    let mrr_cents: i64 = st
        .merchants
        .values()
        .map(|m| match m.summary.plan_id.as_str() {
            "PRO" => 12_900,
            "BASIC" => 7_900,
            _ => 0,
        })
        .sum();

    let gmv_today_cents: i64 = st
        .sales
        .iter()
        .filter(|s| s.status == SaleStatus::Validated)
        .map(|s| s.amount_cents)
        .sum();

    let active_products = st.products.values().filter(|p| p.active).count();
    let audit_ok = st.audit_chain.verify(&state.config.audit_secret);
    let checks = build_readiness_checks(&state, audit_ok);
    let ok_count = checks.iter().filter(|c| c.ok).count();
    let readiness_score_pct = ((ok_count * 100) / checks.len().max(1)) as u8;
    let active_leads_count = st.growth_leads.iter().filter(|l| l.stage == "ACTIVE").count();

    Json(OfficeOverview {
        total_merchants,
        verified_ruc_count,
        total_buyers,
        mrr_cents,
        gmv_today_cents,
        active_products,
        open_complaints: st.complaints.len(),
        leads_count: st.growth_leads.len(),
        active_leads_count,
        readiness_score_pct,
        checks,
        leads: st.growth_leads.clone(),
    })
}

pub async fn get_golive_readiness(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let st = state.store.read().await;
    let audit_ok = st.audit_chain.verify(&state.config.audit_secret);
    let checks = build_readiness_checks(&state, audit_ok);
    let passed = checks.iter().filter(|c| c.ok).count();
    Json(json!({
        "passed": passed,
        "total": checks.len(),
        "ready_for_production": passed == checks.len(),
        "checks": checks
    }))
}

#[derive(Debug, Deserialize)]
pub struct CreateLeadPayload {
    pub business_name: String,
    pub owner_name: String,
    pub phone: String,
    pub district: Option<String>,
    pub category: Option<String>,
    pub weekly_volume_cents: Option<i64>,
    pub assigned_to: Option<String>,
    pub notes: Option<String>,
}

pub async fn create_lead(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateLeadPayload>,
) -> Response {
    if payload.business_name.trim().len() < 2 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "LEAD_INVALID",
            "El nombre del negocio es obligatorio.",
        );
    }
    let now_iso = Utc::now().to_rfc3339();
    let lead = GrowthLeadRecord {
        id: random_id("lead", 5),
        business_name: payload.business_name.trim().to_string(),
        owner_name: payload.owner_name.trim().to_string(),
        phone: payload.phone.trim().to_string(),
        district: payload.district.unwrap_or_else(|| "La Victoria · Gamarra".into()),
        category: payload.category.unwrap_or_else(|| "Comercio MYPE".into()),
        weekly_volume_cents: payload.weekly_volume_cents.unwrap_or(1_000_000),
        stage: "NEW".into(),
        assigned_to: payload.assigned_to.unwrap_or_else(|| "Josué Lovatón".into()),
        notes: payload.notes.unwrap_or_default(),
        created_at: now_iso.clone(),
    };
    {
        let mut st = state.store.write().await;
        st.growth_leads.insert(0, lead.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "OFFICE",
            &lead.assigned_to,
            "GROWTH_LEAD_CREATED",
            &lead.id,
            now_iso,
        );
    }
    (StatusCode::CREATED, Json(lead)).into_response()
}

#[derive(Debug, Deserialize)]
pub struct UpdateLeadStagePayload {
    pub stage: String,
}

pub async fn update_lead_stage(
    State(state): State<Arc<AppState>>,
    Path(lead_id): Path<String>,
    Json(payload): Json<UpdateLeadStagePayload>,
) -> Response {
    let stage = payload.stage.trim().to_uppercase();
    if !matches!(stage.as_str(), "NEW" | "CONTACTED" | "DEMO" | "ACTIVE" | "LOST") {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_STAGE",
            "Etapa inválida (usa NEW, CONTACTED, DEMO, ACTIVE o LOST).",
        );
    }
    let mut st = state.store.write().await;
    let Some(lead) = st.growth_leads.iter_mut().find(|l| l.id == lead_id) else {
        return api_error(StatusCode::NOT_FOUND, "LEAD_NOT_FOUND", "Lead no encontrado.");
    };
    lead.stage = stage;
    Json(lead.clone()).into_response()
}
