//! Límites de cobro y acceso a crédito en dos niveles de identidad (`identity_level`: 0, 1 o 2).
//!
//! El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.

use crate::db;
use crate::security::api_error;
use crate::state::AppState;
use axum::{http::StatusCode, response::Response};
use chrono::{DateTime, Duration, Utc};
use kuota_core::{format_soles, identity::validate_ruc};
use serde::{Deserialize, Serialize};

pub const LEVEL_1_HONEST_LIMIT_TEXT: &str = "El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IdentityTier {
    Unverified,
    Basic,
    Extended,
}

impl IdentityTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Unverified => "UNVERIFIED",
            Self::Basic => "BASIC",
            Self::Extended => "EXTENDED",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierSpec {
    pub identity_level: u8,
    pub tier: IdentityTier,
    pub label: &'static str,
    pub per_tx_cents: i64,
    pub daily_cents: i64,
    pub daily_count: usize,
    pub step_up_over_cents: i64,
    pub credit_eligible: bool,
}

pub const TIER_UNVERIFIED: TierSpec = TierSpec {
    identity_level: 0,
    tier: IdentityTier::Unverified,
    label: "Sin verificar",
    per_tx_cents: 0,
    daily_cents: 0,
    daily_count: 0,
    step_up_over_cents: 0,
    credit_eligible: false,
};

pub const TIER_BASIC: TierSpec = TierSpec {
    identity_level: 1,
    tier: IdentityTier::Basic,
    label: "Básico",
    per_tx_cents: 100_000,   // S/ 1,000 por operación
    daily_cents: 300_000,    // S/ 3,000 al día
    daily_count: 50,
    step_up_over_cents: 50_000,
    credit_eligible: false,
};

pub const TIER_EXTENDED: TierSpec = TierSpec {
    identity_level: 2,
    tier: IdentityTier::Extended,
    label: "Ampliado",
    per_tx_cents: 500_000,   // S/ 5,000 por operación
    daily_cents: 2_000_000,  // S/ 20,000 al día
    daily_count: 200,
    step_up_over_cents: 200_000,
    credit_eligible: true,
};

pub fn normalize_identity_level(raw: u8) -> u8 {
    if raw >= 2 {
        2
    } else if raw == 1 {
        1
    } else {
        0
    }
}

/// Decide el nivel de límites exclusivamente a partir de `identity_level` (nunca desde `kyc_status`).
pub fn tier_of(identity_level: u8) -> TierSpec {
    match normalize_identity_level(identity_level) {
        2 => TIER_EXTENDED,
        1 => TIER_BASIC,
        _ => TIER_UNVERIFIED,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EffectiveLimitsSnapshot {
    pub identity_level: u8,
    pub credit_eligible: bool,
    pub tier: &'static str,
    pub tier_label: &'static str,
    pub tier_max_per_tx_cents: i64,
    pub tier_max_daily_cents: i64,
    pub tier_max_daily_count: usize,
    pub per_tx_cents: i64,
    pub daily_cents: i64,
    pub daily_count: usize,
    pub step_up_over_cents: i64,
    pub usage_today_count: usize,
    pub usage_today_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChargeLimitViolation {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

/// Inicio del día actual en zona horaria de Lima (UTC-5) expresado en UTC.
fn lima_day_start_utc(now: DateTime<Utc>) -> DateTime<Utc> {
    let lima_now = now - Duration::hours(5);
    let lima_midnight = lima_now
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("00:00:00 válido")
        .and_utc();
    lima_midnight + Duration::hours(5)
}

pub async fn merchant_identity_level(state: &AppState, merchant_id: &str) -> u8 {
    let st = state.store.read().await;
    st.merchants
        .get(merchant_id)
        .map(|m| normalize_identity_level(m.summary.identity_level))
        .unwrap_or(0)
}

pub async fn effective_limits(state: &AppState, merchant_id: &str) -> EffectiveLimitsSnapshot {
    let now = Utc::now();
    let day_start = lima_day_start_utc(now);
    let st = state.store.read().await;

    let level = st
        .merchants
        .get(merchant_id)
        .map(|m| normalize_identity_level(m.summary.identity_level))
        .unwrap_or(0);
    let spec = tier_of(level);

    let custom = st
        .merchant_extras
        .get(merchant_id)
        .and_then(|ex| ex.get("custom_limits"));
    let own_per_tx = custom
        .and_then(|c| c["per_tx_cents"].as_i64())
        .filter(|&v| v > 0)
        .unwrap_or(spec.per_tx_cents);
    let own_daily = custom
        .and_then(|c| c["daily_cents"].as_i64())
        .filter(|&v| v > 0)
        .unwrap_or(spec.daily_cents);
    let own_count = custom
        .and_then(|c| c["daily_count"].as_u64())
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .unwrap_or(spec.daily_count);

    let per_tx_cents = spec.per_tx_cents.min(own_per_tx);
    let daily_cents = spec.daily_cents.min(own_daily);
    let daily_count = spec.daily_count.min(own_count);

    let mut usage_today_count = 0usize;
    let mut usage_today_cents = 0i64;
    for lnk in st.payment_links.values() {
        if lnk.merchant_id != merchant_id || lnk.status == "CANCELLED" {
            continue;
        }
        let created_today = DateTime::parse_from_rfc3339(&lnk.created_at)
            .map(|dt| dt.with_timezone(&Utc) >= day_start)
            .unwrap_or(false);
        if created_today {
            usage_today_count += 1;
            usage_today_cents += lnk.amount_cents;
        }
    }

    EffectiveLimitsSnapshot {
        identity_level: spec.identity_level,
        credit_eligible: spec.credit_eligible,
        tier: spec.tier.as_str(),
        tier_label: spec.label,
        tier_max_per_tx_cents: spec.per_tx_cents,
        tier_max_daily_cents: spec.daily_cents,
        tier_max_daily_count: spec.daily_count,
        per_tx_cents,
        daily_cents,
        daily_count,
        step_up_over_cents: spec.step_up_over_cents.min(per_tx_cents),
        usage_today_count,
        usage_today_cents,
    }
}

/// Evalúa si un comercio puede emitir un cobro por `amount_cents` respetando su `identity_level`.
pub fn evaluate_charge_limit(
    limits: &EffectiveLimitsSnapshot,
    amount_cents: i64,
) -> Result<(), ChargeLimitViolation> {
    if limits.identity_level < 1 {
        return Err(ChargeLimitViolation {
            status: StatusCode::FORBIDDEN,
            code: "IDENTITY_LEVEL_REQUIRED",
            message: "Tu cuenta aún no está verificada (Nivel 0). Completa la verificación de identidad Nivel 1 para cobrar con links.".into(),
        });
    }
    if amount_cents > limits.per_tx_cents {
        return Err(ChargeLimitViolation {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "LIMIT_PER_TX",
            message: format!(
                "El monto supera tu límite por cobro de {} (Nivel {} · {}).",
                format_soles(limits.per_tx_cents),
                limits.identity_level,
                limits.tier_label
            ),
        });
    }
    if limits.usage_today_cents + amount_cents > limits.daily_cents {
        let left = (limits.daily_cents - limits.usage_today_cents).max(0);
        return Err(ChargeLimitViolation {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "LIMIT_DAILY_AMOUNT",
            message: format!(
                "Superarías tu límite diario de {}. Hoy puedes cobrar hasta {} más.",
                format_soles(limits.daily_cents),
                format_soles(left)
            ),
        });
    }
    if limits.usage_today_count + 1 > limits.daily_count {
        return Err(ChargeLimitViolation {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            code: "LIMIT_DAILY_COUNT",
            message: format!(
                "Llegaste a tu máximo de {} cobros por día.",
                limits.daily_count
            ),
        });
    }
    Ok(())
}

pub async fn check_charge_limits(
    state: &AppState,
    merchant_id: &str,
    amount_cents: i64,
) -> Result<EffectiveLimitsSnapshot, Response> {
    let limits = effective_limits(state, merchant_id).await;
    if let Err(v) = evaluate_charge_limit(&limits, amount_cents) {
        return Err(api_error(v.status, v.code, v.message));
    }
    Ok(limits)
}

/// Exige `identity_level = 2` (Didit con prueba de vida aprobada, RUC validado y cuenta de abono titular)
/// para otorgar crédito o BNPL.
pub async fn require_credit_identity_level_2(
    state: &AppState,
    merchant_id: &str,
) -> Result<(), Response> {
    let level = merchant_identity_level(state, merchant_id).await;
    if level < 2 {
        let now_iso = Utc::now().to_rfc3339();
        state.store.write().await.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            merchant_id,
            "CREDIT_DENIED_IDENTITY_LEVEL",
            &format!("level_{level}"),
            now_iso,
        );
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "IDENTITY_LEVEL_2_REQUIRED",
            "Se requiere verificación de identidad Nivel 2 (Didit con prueba de vida aprobada, RUC validado y cuenta de abono titular) para acceder a crédito.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
pub struct Level1Signals {
    pub dni_reniec_validated: bool,
    pub ocr_document_ok: bool,
    pub selfie_passive_anti_spoof_ok: bool,
    pub ley_29733_consent_accepted: bool,
}

impl Level1Signals {
    pub fn all_satisfied(&self) -> bool {
        self.dni_reniec_validated
            && self.ocr_document_ok
            && self.selfie_passive_anti_spoof_ok
            && self.ley_29733_consent_accepted
    }
}

/// Promueve a Nivel 1 cuando se cumplen las 4 evidencias de Nivel 1 (nunca degrada Nivel 2).
pub async fn promote_to_level_1_if_eligible(
    state: &AppState,
    merchant_id: &str,
    signals: Level1Signals,
) -> u8 {
    let current = merchant_identity_level(state, merchant_id).await;
    if current >= 1 || !signals.all_satisfied() {
        return current;
    }
    set_identity_level_monotonic(state, merchant_id, 1, "IDENTITY_LEVEL_1_GRANTED").await
}

/// Reevalúa si el comercio cumple los 3 requisitos de Nivel 2:
/// 1) KYC Didit con prueba de vida aprobada (`status == "APPROVED"`),
/// 2) RUC validado (`ruc_verified == true` con RUC SUNAT válido),
/// 3) Titularidad de la cuenta de abono (`settlement_account` registrado).
/// Si solo tiene Didit aprobado sin RUC/cuenta aún, garantiza al menos Nivel 1.
pub async fn recompute_level_2_if_eligible(state: &AppState, merchant_id: &str) -> u8 {
    let (current, kyc_approved, ruc_ok, settlement_ok) = {
        let st = state.store.read().await;
        let Some(m) = st.merchants.get(merchant_id) else {
            return 0;
        };
        let cur = normalize_identity_level(m.summary.identity_level);
        let approved = st
            .kyc_by_merchant
            .get(merchant_id)
            .is_some_and(|k| k.status == "APPROVED");
        let ruc_ok = m.summary.ruc_verified
            && m.summary
                .ruc
                .as_deref()
                .is_some_and(validate_ruc);
        let settlement_ok = st
            .merchant_extras
            .get(merchant_id)
            .and_then(|ex| ex.get("settlement_account"))
            .is_some_and(|sa| !sa.is_null());
        (cur, approved, ruc_ok, settlement_ok)
    };

    if current >= 2 {
        return 2;
    }
    if kyc_approved && ruc_ok && settlement_ok {
        return set_identity_level_monotonic(state, merchant_id, 2, "IDENTITY_LEVEL_2_GRANTED")
            .await;
    }
    if kyc_approved && current < 1 {
        return set_identity_level_monotonic(
            state,
            merchant_id,
            1,
            "IDENTITY_LEVEL_1_FROM_KYC_APPROVED",
        )
        .await;
    }
    current
}

async fn set_identity_level_monotonic(
    state: &AppState,
    merchant_id: &str,
    target_level: u8,
    audit_action: &str,
) -> u8 {
    let target = normalize_identity_level(target_level);
    let now_iso = Utc::now().to_rfc3339();
    let updated_merchant = {
        let mut st = state.store.write().await;
        let Some(m) = st.merchants.get_mut(merchant_id) else {
            return 0;
        };
        if m.summary.identity_level >= target {
            return normalize_identity_level(m.summary.identity_level);
        }
        m.summary.identity_level = target;
        let cloned = m.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "SYSTEM",
            merchant_id,
            audit_action,
            &format!("identity_level={target}"),
            now_iso.clone(),
        );
        cloned
    };

    state
        .persist_doc("merchants", merchant_id, &updated_merchant)
        .await;
    if let Some(ref pool) = state.pg_pool {
        db::update_merchant_identity_level(pool, merchant_id, target, &now_iso).await;
    }
    target
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tier_of_respects_two_identity_levels_strictly() {
        let t0 = tier_of(0);
        assert_eq!(t0.tier, IdentityTier::Unverified);
        assert_eq!(t0.per_tx_cents, 0);
        assert_eq!(t0.daily_cents, 0);
        assert!(!t0.credit_eligible);

        let t1 = tier_of(1);
        assert_eq!(t1.tier, IdentityTier::Basic);
        assert_eq!(t1.per_tx_cents, 100_000);
        assert_eq!(t1.daily_cents, 300_000);
        assert!(!t1.credit_eligible);

        let t2 = tier_of(2);
        assert_eq!(t2.tier, IdentityTier::Extended);
        assert_eq!(t2.per_tx_cents, 500_000);
        assert_eq!(t2.daily_cents, 2_000_000);
        assert!(t2.credit_eligible);
    }

    #[test]
    fn charge_limits_block_level_0_cap_level_1_and_allow_level_2() {
        let snap0 = EffectiveLimitsSnapshot {
            identity_level: 0,
            credit_eligible: false,
            tier: "UNVERIFIED",
            tier_label: "Sin verificar",
            tier_max_per_tx_cents: 0,
            tier_max_daily_cents: 0,
            tier_max_daily_count: 0,
            per_tx_cents: 0,
            daily_cents: 0,
            daily_count: 0,
            step_up_over_cents: 0,
            usage_today_count: 0,
            usage_today_cents: 0,
        };
        let err0 = evaluate_charge_limit(&snap0, 1_000).unwrap_err();
        assert_eq!(err0.status, StatusCode::FORBIDDEN);
        assert_eq!(err0.code, "IDENTITY_LEVEL_REQUIRED");

        let mut snap1 = EffectiveLimitsSnapshot {
            identity_level: 1,
            credit_eligible: false,
            tier: "BASIC",
            tier_label: "Básico",
            tier_max_per_tx_cents: 100_000,
            tier_max_daily_cents: 300_000,
            tier_max_daily_count: 50,
            per_tx_cents: 100_000,
            daily_cents: 300_000,
            daily_count: 50,
            step_up_over_cents: 50_000,
            usage_today_count: 0,
            usage_today_cents: 0,
        };
        assert!(evaluate_charge_limit(&snap1, 100_000).is_ok());
        assert_eq!(
            evaluate_charge_limit(&snap1, 100_001).unwrap_err().code,
            "LIMIT_PER_TX"
        );
        snap1.usage_today_cents = 250_000;
        assert_eq!(
            evaluate_charge_limit(&snap1, 50_001).unwrap_err().code,
            "LIMIT_DAILY_AMOUNT"
        );

        let snap2 = EffectiveLimitsSnapshot {
            identity_level: 2,
            credit_eligible: true,
            tier: "EXTENDED",
            tier_label: "Ampliado",
            tier_max_per_tx_cents: 500_000,
            tier_max_daily_cents: 2_000_000,
            tier_max_daily_count: 200,
            per_tx_cents: 500_000,
            daily_cents: 2_000_000,
            daily_count: 200,
            step_up_over_cents: 200_000,
            usage_today_count: 0,
            usage_today_cents: 0,
        };
        assert!(evaluate_charge_limit(&snap2, 500_000).is_ok());
    }

    #[test]
    fn honest_limit_statement_matches_exact_text() {
        assert_eq!(
            LEVEL_1_HONEST_LIMIT_TEXT,
            "El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos."
        );
    }
}
