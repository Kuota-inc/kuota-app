//! Superficie dedicada `kuota-growth` 100 % Rust:
//! - Motor de adquisición MYPE (Gamarra / Lima), embudo por etapas (`NEW -> CONTACTED -> DEMO -> ACTIVE`),
//!   campañas de referidos/cupones, volumen semanal proyectado y tasa de conversión en tiempo real.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::domain::{GrowthCampaignRecord, GrowthLeadRecord, GrowthOverview};
use kuota_crypto::random_id;
use serde::Deserialize;
use std::sync::Arc;

pub async fn get_overview(State(state): State<Arc<AppState>>) -> Json<GrowthOverview> {
    let st = state.store.read().await;
    let total_leads = st.growth_leads.len();
    let new_leads = st.growth_leads.iter().filter(|l| l.stage == "NEW").count();
    let contacted_leads = st.growth_leads.iter().filter(|l| l.stage == "CONTACTED").count();
    let demo_leads = st.growth_leads.iter().filter(|l| l.stage == "DEMO").count();
    let active_leads = st.growth_leads.iter().filter(|l| l.stage == "ACTIVE").count();
    let conversion_rate_pct = if total_leads == 0 {
        0
    } else {
        ((active_leads * 100) / total_leads) as u8
    };
    let weekly_pipeline_gmv_cents: i64 = st
        .growth_leads
        .iter()
        .filter(|l| l.stage != "LOST")
        .map(|l| l.weekly_volume_cents)
        .sum();
    let active_campaigns = st.growth_campaigns.iter().filter(|c| c.active).count();
    let total_redemptions: u32 = st.growth_campaigns.iter().map(|c| c.redemptions).sum();

    Json(GrowthOverview {
        total_leads,
        new_leads,
        contacted_leads,
        demo_leads,
        active_leads,
        conversion_rate_pct,
        weekly_pipeline_gmv_cents,
        active_campaigns,
        total_redemptions,
        campaigns: st.growth_campaigns.clone(),
        leads: st.growth_leads.clone(),
    })
}

#[derive(Debug, Deserialize)]
pub struct CreateCampaignPayload {
    pub code: String,
    pub name: String,
    pub channel: Option<String>,
    pub incentive: String,
    pub target_signups: Option<u32>,
}

pub async fn create_campaign(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateCampaignPayload>,
) -> Response {
    let code: String = payload
        .code
        .trim()
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if code.len() < 3 || payload.name.trim().len() < 3 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "CAMPAIGN_INVALID",
            "El código (mín. 3 caracteres) y nombre de campaña son obligatorios.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    let camp = GrowthCampaignRecord {
        id: random_id("cmp", 5),
        code,
        name: payload.name.trim().to_string(),
        channel: payload
            .channel
            .unwrap_or_else(|| "CAMPO_GAMARRA".into())
            .to_uppercase(),
        incentive: payload.incentive.trim().to_string(),
        redemptions: 0,
        target_signups: payload.target_signups.unwrap_or(100),
        active: true,
        created_at: now_iso.clone(),
    };
    {
        let mut st = state.store.write().await;
        st.growth_campaigns.insert(0, camp.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "GROWTH",
            "campaigns",
            "GROWTH_CAMPAIGN_CREATED",
            &camp.code,
            now_iso,
        );
    }
    state.persist_doc("growth_campaigns", &camp.id, &camp).await;
    (StatusCode::CREATED, Json(camp)).into_response()
}

pub async fn redeem_campaign(
    State(state): State<Arc<AppState>>,
    Path(campaign_id): Path<String>,
) -> Response {
    let updated = {
        let mut st = state.store.write().await;
        let Some(c) = st
            .growth_campaigns
            .iter_mut()
            .find(|c| c.id == campaign_id || c.code.eq_ignore_ascii_case(&campaign_id))
        else {
            return api_error(StatusCode::NOT_FOUND, "CAMPAIGN_NOT_FOUND", "Campaña no encontrada.");
        };
        c.redemptions += 1;
        c.clone()
    };
    state
        .persist_doc("growth_campaigns", &updated.id, &updated)
        .await;
    Json(updated).into_response()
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
            "GROWTH",
            &lead.assigned_to,
            "GROWTH_LEAD_CREATED",
            &lead.id,
            now_iso,
        );
    }
    state.persist_doc("growth_leads", &lead.id, &lead).await;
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
            "Etapa inválida (NEW, CONTACTED, DEMO, ACTIVE o LOST).",
        );
    }
    let updated = {
        let mut st = state.store.write().await;
        let Some(lead) = st.growth_leads.iter_mut().find(|l| l.id == lead_id) else {
            return api_error(StatusCode::NOT_FOUND, "LEAD_NOT_FOUND", "Lead no encontrado.");
        };
        lead.stage = stage;
        lead.clone()
    };
    state.persist_doc("growth_leads", &updated.id, &updated).await;
    Json(updated).into_response()
}
