//! Contrato C2 — Crédito aKuotas!: línea, compra financiada, cuotas, TEA/TCEA, tope BCRP y scoring.
//!
//! Constantes tomadas sin modificación de `backend/src/routes/credit.routes.ts`.
//! Reglas comerciales abiertas (`JUZ-22`, `JUZ-24`, `JUZ-25`, `JUZ-26`, `JUZ-27`, `JUZ-129`)
//! permanecen como **PENDIENTE DE DECISIÓN** del dueño y regulación UIF/SBS.

use serde::{Deserialize, Serialize};

/// Interés plano actual (5.50 % = 550 bps), reutilizado de `credit.routes.ts` (`INTEREST_RATE = 0.055`).
pub const FLAT_INTEREST_BPS: i64 = 550;
/// Tope de TEA publicado por BCRP (nov 2026: 114.68 % = 11468 bps), reutilizado de `credit.routes.ts`.
pub const BCRP_TEA_CAP_BPS: i64 = 11_468;
/// Periodicidad actual del cronograma (14 días = quincenal). PENDIENTE DE DECISIÓN (`JUZ-25`).
pub const DEFAULT_PERIOD_DAYS: u32 = 14;
/// Tope de compra financiada en céntimos (S/ 1,000,000.00).
pub const MAX_PURCHASE_CENTS: i64 = 100_000_000;
/// Tope de cuotas permitido.
pub const MAX_INSTALLMENTS: u32 = 12;

/// Estado canónico de cada cuota de aKuotas!.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum InstallmentStatus {
    Pendiente,
    Pagada,
    Vencida,
    Reprogramada,
}

impl InstallmentStatus {
    pub const fn can_transition_to(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Pendiente, Self::Pagada)
                | (Self::Pendiente, Self::Vencida)
                | (Self::Pendiente, Self::Reprogramada)
                | (Self::Vencida, Self::Pagada)
                | (Self::Vencida, Self::Reprogramada)
                | (Self::Reprogramada, Self::Pagada)
                | (Self::Reprogramada, Self::Vencida)
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditLine {
    pub id: String,
    pub merchant_id: String,
    pub status: String,
    pub level: u8,
    pub level_name: String,
    pub total_limit_cents: i64,
    pub used_cents: i64,
    pub available_cents: i64,
    pub down_payment_pct: u8,
    pub consecutive_on_time: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Installment {
    pub id: String,
    pub purchase_id: String,
    pub number: u32,
    pub due_date: String,
    pub amount_cents: i64,
    pub status: InstallmentStatus,
    pub paid_at: Option<String>,
    pub rescheduled_from: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditPurchase {
    pub id: String,
    pub merchant_id: String,
    pub provider_id: String,
    pub total_cents: i64,
    pub down_payment_cents: i64,
    pub down_payment_pct: u8,
    pub financed_cents: i64,
    pub interest_cents: i64,
    pub total_repayment_cents: i64,
    pub installments_count: u32,
    pub period_days: u32,
    /// TEA anual en puntos básicos (ej. 10200 = 102.0 %). Nunca representa un monto en soles.
    pub tea_bps: Option<i64>,
    /// TCEA anual en puntos básicos (sin comisiones ni seguros, TCEA = TEA).
    pub tcea_bps: Option<i64>,
    pub status: String,
    pub idempotency_key: String,
    pub schedule: Vec<Installment>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditSimulationInput {
    pub purchase_cents: i64,
    pub down_payment_pct: u8,
    pub installments_count: u32,
    pub period_days: u32,
    pub flat_interest_bps: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditSimulationOutput {
    pub purchase_cents: i64,
    pub down_payment_cents: i64,
    pub financed_cents: i64,
    pub interest_cents: i64,
    pub total_repayment_cents: i64,
    pub installment_amounts_cents: Vec<i64>,
    pub tea_pct_tenths: Option<i64>,
    pub tcea_pct_tenths: Option<i64>,
    pub within_bcrp_cap: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScoringInput {
    pub merchant_id: String,
    /// Debe ser 2 para crédito (`IDENTITY_LEVEL_2_REQUIRED`).
    pub identity_level: u8,
    pub ruc_verified: bool,
    pub validated_sales_90d_cents: i64,
    pub on_time_installments: u32,
    pub overdue_installments: u32,
    pub account_age_days: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScoringDecision {
    pub merchant_id: String,
    /// Puntaje único en escala `300..=900` (paridad con `computeScore`).
    pub score: u16,
    pub approved_level: u8,
    pub suggested_limit_cents: i64,
    pub max_down_payment_pct: u8,
    pub model_version: String,
    pub simulated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CreditErrorCode {
    #[serde(rename = "IDENTITY_LEVEL_2_REQUIRED")]
    IdentityLevel2Required,
    PaymentGatewayRequired,
    TeaCapExceeded,
    AmountInvalid,
    InstallmentsInvalid,
    InsufficientLine,
    InvalidStateTransition,
    #[serde(rename = "FEATURE_OFF")]
    CreditFeatureOff,
}

impl CreditErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IdentityLevel2Required => "IDENTITY_LEVEL_2_REQUIRED",
            Self::PaymentGatewayRequired => "PAYMENT_GATEWAY_REQUIRED",
            Self::TeaCapExceeded => "TEA_CAP_EXCEEDED",
            Self::AmountInvalid => "AMOUNT_INVALID",
            Self::InstallmentsInvalid => "INSTALLMENTS_INVALID",
            Self::InsufficientLine => "INSUFFICIENT_LINE",
            Self::InvalidStateTransition => "INVALID_STATE_TRANSITION",
            Self::CreditFeatureOff => "FEATURE_OFF",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreditError {
    pub code: CreditErrorCode,
    pub message: String,
}

impl CreditError {
    pub fn new(code: CreditErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Interface canónica del motor de scoring crediticio.
pub trait CreditScoring: Send + Sync {
    fn score(&self, input: &ScoringInput) -> Result<ScoringDecision, CreditError>;
}

/// Equivalente 1:1 de `effectiveAnnualRatePct` en `backend/src/routes/credit.routes.ts`.
///
/// Calcula la TEA implícita por bisección (200 iteraciones) resolviendo la tasa por periodo que iguala
/// el capital financiado con el valor presente de las cuotas, y la anualiza sobre 365 días.
/// Usa `f64` exclusivamente para exponenciación de tasa (nunca para acumular montos monetarios).
pub fn effective_annual_rate_pct(
    financed_cents: i64,
    installment_amounts: &[i64],
    period_days: u32,
) -> Option<f64> {
    if financed_cents <= 0 || installment_amounts.is_empty() || period_days == 0 {
        return None;
    }
    let financed = financed_cents as f64;
    let pv = |r: f64| -> f64 {
        installment_amounts
            .iter()
            .enumerate()
            .map(|(i, &a)| (a as f64) / (1.0 + r).powi((i as i32) + 1))
            .sum()
    };
    if pv(0.0) <= financed {
        return Some(0.0);
    }
    let mut lo = 0.0_f64;
    let mut hi = 1.0_f64;
    while pv(hi) > financed && hi < 1e6 {
        hi *= 2.0;
    }
    for _ in 0..200 {
        let mid = (lo + hi) / 2.0;
        if pv(mid) > financed {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let annual = (1.0 + (lo + hi) / 2.0).powf(365.0 / (period_days as f64)) - 1.0;
    Some((annual * 1000.0).round() / 10.0)
}

/// Devuelve `true` si la TEA en porcentaje supera el tope BCRP vigente (`114.68 %`).
pub fn exceeds_bcrp_tea_cap(tea_pct: f64) -> bool {
    tea_pct * 100.0 > BCRP_TEA_CAP_BPS as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_credit_routes_tea_and_bcrp_cap() {
        // S/ 100.00 financiado con 5.5% plano = S/ 105.50 en 3 cuotas quincenales (3517, 3517, 3516).
        let tea = effective_annual_rate_pct(10_000, &[3_517, 3_517, 3_516], 14).unwrap();
        assert!((tea - 101.8).abs() <= 0.5, "unexpected TEA: {tea}");
        assert!(!exceeds_bcrp_tea_cap(tea));
        assert!(exceeds_bcrp_tea_cap(114.7));
        assert_eq!(effective_annual_rate_pct(0, &[1_000], 14), None);
        assert_eq!(effective_annual_rate_pct(10_000, &[], 14), None);
        assert_eq!(effective_annual_rate_pct(10_000, &[5_000, 5_000], 14), Some(0.0));
    }

    #[test]
    fn enforces_installment_transitions() {
        assert!(InstallmentStatus::Pendiente.can_transition_to(InstallmentStatus::Pagada));
        assert!(InstallmentStatus::Pendiente.can_transition_to(InstallmentStatus::Vencida));
        assert!(InstallmentStatus::Pendiente.can_transition_to(InstallmentStatus::Reprogramada));
        assert!(InstallmentStatus::Vencida.can_transition_to(InstallmentStatus::Reprogramada));
        assert!(!InstallmentStatus::Pagada.can_transition_to(InstallmentStatus::Pendiente));
        assert!(!InstallmentStatus::Pagada.can_transition_to(InstallmentStatus::Vencida));
    }
}
