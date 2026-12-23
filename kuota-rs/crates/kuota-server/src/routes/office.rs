//! Superficie dedicada `kuota-office` 100 % Rust (Backoffice Operativo & Cumplimiento):
//! - Directorio de comercios con gestión de planes (FREEMIUM / BASIC / PRO) y aprobación KYC manual.
//! - Bandeja del Libro de Reclamaciones INDECOPI con resolución auditada por HMAC-SHA256.
//! - Monitor Go-Live Readiness (8 controles productivos) y compatibilidad con rutas Growth leads.

use crate::routes::growth;
use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::domain::{
    GoLiveCheck, KycStatusRecord, OfficeMerchantRow, OfficeOverview, SaleStatus,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

fn build_readiness_checks(
    state: &AppState,
    audit_ok: bool,
    migrations_count: usize,
) -> Vec<GoLiveCheck> {
    vec![
        GoLiveCheck {
            key: "postgres".into(),
            label: "Base de datos PostgreSQL + 65 migraciones".into(),
            ok: state.pg_pool.is_some(),
            provider: state.storage_mode.clone(),
            detail: format!("{migrations_count} migraciones aplicadas"),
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
            detail: if state.config.sandbox {
                "En modo SANDBOX".into()
            } else {
                "Producción activa".into()
            },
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
    let migrations_count = state.current_migrations_applied().await;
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
    let open_complaints = st.complaints.iter().filter(|c| c.status != "RESOLVED").count();
    let audit_ok = st.audit_chain.verify(&state.config.audit_secret);
    let checks = build_readiness_checks(&state, audit_ok, migrations_count);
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
        open_complaints,
        leads_count: st.growth_leads.len(),
        active_leads_count,
        readiness_score_pct,
        checks,
        leads: st.growth_leads.clone(),
    })
}

pub async fn get_golive_readiness(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let migrations_count = state.current_migrations_applied().await;
    let st = state.store.read().await;
    let audit_ok = st.audit_chain.verify(&state.config.audit_secret);
    let checks = build_readiness_checks(&state, audit_ok, migrations_count);
    let passed = checks.iter().filter(|c| c.ok).count();
    Json(json!({
        "passed": passed,
        "total": checks.len(),
        "ready_for_production": passed == checks.len(),
        "checks": checks
    }))
}

pub async fn list_merchants(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let st = state.store.read().await;
    let items: Vec<OfficeMerchantRow> = st
        .merchants
        .values()
        .map(|m| {
            let kyc_status = st
                .kyc_by_merchant
                .get(&m.summary.id)
                .map(|k| k.status.clone())
                .unwrap_or_else(|| "NOT_STARTED".into());
            OfficeMerchantRow {
                id: m.summary.id.clone(),
                business_name: m.summary.business_name.clone(),
                owner_name: m.summary.owner_name.clone(),
                phone: m.summary.phone.clone(),
                district: m.summary.district.clone(),
                plan_id: m.summary.plan_id.clone(),
                ruc: m.summary.ruc.clone(),
                kyc_status,
                store_slug: m.summary.store_slug.clone(),
            }
        })
        .collect();
    Json(json!({ "items": items }))
}

#[derive(Debug, Deserialize)]
pub struct UpdateMerchantPlanPayload {
    pub plan_id: String,
}

pub async fn update_merchant_plan(
    State(state): State<Arc<AppState>>,
    Path(merchant_id): Path<String>,
    Json(payload): Json<UpdateMerchantPlanPayload>,
) -> Response {
    let plan = payload.plan_id.trim().to_uppercase();
    if !matches!(plan.as_str(), "FREEMIUM" | "BASIC" | "PRO") {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_PLAN",
            "Plan inválido (FREEMIUM, BASIC o PRO).",
        );
    }
    let now_iso = Utc::now().to_rfc3339();
    let updated = {
        let mut st = state.store.write().await;
        let Some(m) = st.merchants.get_mut(&merchant_id) else {
            return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
        };
        m.summary.plan_id = plan.clone();
        let summary = m.summary.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "OFFICE_OPS",
            "admin",
            &format!("PLAN_CHANGED_{plan}"),
            &merchant_id,
            now_iso,
        );
        summary
    };
    Json(updated).into_response()
}

pub async fn approve_merchant_kyc(
    State(state): State<Arc<AppState>>,
    Path(merchant_id): Path<String>,
) -> Response {
    let now_iso = Utc::now().to_rfc3339();
    let rec = {
        let mut st = state.store.write().await;
        let Some(m) = st.merchants.get(&merchant_id) else {
            return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
        };
        let dni = m.summary.dni.clone();
        let owner = m.summary.owner_name.clone();
        let k = KycStatusRecord {
            merchant_id: merchant_id.clone(),
            status: "APPROVED".into(),
            provider: "OFFICE_VERIFIED".into(),
            session_id: Some(format!("office_kyc_{merchant_id}")),
            verification_url: None,
            decision_reason: Some("APPROVED_BY_KUOTA_OFFICE".into()),
            verified_dni: Some(dni),
            verified_name: Some(owner),
            updated_at: now_iso.clone(),
        };
        st.kyc_by_merchant.insert(merchant_id.clone(), k.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "OFFICE_OPS",
            "admin",
            "KYC_APPROVED_OFFICE",
            &merchant_id,
            now_iso,
        );
        k
    };
    Json(rec).into_response()
}

#[derive(Debug, Deserialize)]
pub struct ResolveComplaintPayload {
    pub resolution_note: String,
}

pub async fn resolve_complaint(
    State(state): State<Arc<AppState>>,
    Path(sheet_number): Path<String>,
    Json(payload): Json<ResolveComplaintPayload>,
) -> Response {
    let note = payload.resolution_note.trim();
    if note.len() < 4 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RESOLUTION_REQUIRED",
            "Escribe la nota de respuesta oficial al cliente.",
        );
    }
    let now_iso = Utc::now().to_rfc3339();
    let updated = {
        let mut st = state.store.write().await;
        let Some(c) = st
            .complaints
            .iter_mut()
            .find(|c| c.sheet_number.eq_ignore_ascii_case(&sheet_number))
        else {
            return api_error(
                StatusCode::NOT_FOUND,
                "COMPLAINT_NOT_FOUND",
                "Hoja de reclamación no encontrada.",
            );
        };
        c.status = "RESOLVED".into();
        c.resolution_note = Some(note.to_string());
        let cloned = c.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "OFFICE_OPS",
            "admin",
            "COMPLAINT_RESOLVED",
            &cloned.sheet_number,
            now_iso,
        );
        cloned
    };
    state
        .persist_doc("complaints", &updated.sheet_number, &updated)
        .await;
    Json(updated).into_response()
}

// Re-export delegados de compatibilidad para /api/v1/office/leads
pub use growth::{create_lead, update_lead_stage};
