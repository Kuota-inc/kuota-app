//! Contrato C5 — Implementaciones falsas deterministas (`Fake*`) de C1 y C2.
//!
//! - Sin red, sin reloj de sistema, aptas para tests unitarios, E2E y `wasm32`.
//! - No incluye `FakeBsale` (**PENDIENTE DE DECISIÓN**: S9 no tiene mocks de Bsale en el repo).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

use crate::pricing::{DEFAULT_FEE_BPS, compute_fees};

use super::credit::{CreditError, CreditErrorCode, CreditScoring, ScoringDecision, ScoringInput};
use super::payments::{
    ChargeRequest, ChargeResult, ChargeStatus, PaymentGateway, PaymentGatewayError,
    PaymentGatewayErrorCode, PaymentRailState, PaymentWebhookEvent, RefundRequest, RefundResult,
    SettlementEvidenceSource, SettlementRecord, proportional_fee_reversal_cents,
};

#[derive(Debug, Clone)]
struct FakeChargeEntry {
    merchant_id: String,
    amount_cents: i64,
    fee_base_cents: i64,
    fee_igv_cents: i64,
    fee_cents: i64,
    net_cents: i64,
    refunded_cents: i64,
    state: PaymentRailState,
    created_at: String,
    paid_at: Option<String>,
    settled_at: Option<String>,
    evidence_source: Option<SettlementEvidenceSource>,
}

#[derive(Debug, Default)]
struct FakeGatewayState {
    seq: u64,
    charges: BTreeMap<String, FakeChargeEntry>,
    by_idempotency: BTreeMap<String, String>,
    processed_events: BTreeSet<String>,
    refunds: Vec<RefundResult>,
    refunds_by_idempotency: BTreeMap<String, RefundResult>,
}

/// Implementación en memoria, determinista y sin red de `PaymentGateway` (C1).
#[derive(Debug, Default)]
pub struct FakePaymentGateway {
    state: Mutex<FakeGatewayState>,
}

impl FakePaymentGateway {
    pub fn new() -> Self {
        Self::default()
    }

    /// Aplica un evento de webhook falso con idempotencia estricta por `event_id`.
    /// Devuelve `Ok(true)` si aplicó la transición, `Ok(false)` si fue duplicado idempotente.
    pub fn apply_webhook_event(
        &self,
        event: &PaymentWebhookEvent,
    ) -> Result<bool, PaymentGatewayError> {
        if !event.signature_valid {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidSignature,
                "Firma de webhook inválida.",
            ));
        }
        let mut st = self.state.lock().map_err(|_| {
            PaymentGatewayError::new(
                PaymentGatewayErrorCode::Pay360Unavailable,
                "Estado interno no disponible.",
            )
        })?;
        if st.processed_events.contains(&event.event_id) {
            return Ok(false);
        }
        let entry = st.charges.get_mut(&event.gateway_ref).ok_or_else(|| {
            PaymentGatewayError::new(PaymentGatewayErrorCode::NotFound, "Cobro no encontrado.")
        })?;
        if event.amount_cents != entry.amount_cents {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidAmount,
                format!(
                    "Monto de webhook ({}) no coincide con cobro ({}).",
                    event.amount_cents, entry.amount_cents
                ),
            ));
        }
        if let Some(target) = event.event_type.target_state() {
            if !entry.state.can_transition_to(target) {
                return Err(PaymentGatewayError::new(
                    PaymentGatewayErrorCode::InvalidStateTransition,
                    format!("Transición inválida {:?} -> {:?}", entry.state, target),
                ));
            }
            entry.state = target;
            if target == PaymentRailState::St02PendingSettlement {
                entry.paid_at = Some(event.occurred_at.clone());
            } else if target == PaymentRailState::St03Settled {
                entry.settled_at = Some(event.occurred_at.clone());
                entry.evidence_source = Some(SettlementEvidenceSource::SandboxSimulated);
            }
        }
        st.processed_events.insert(event.event_id.clone());
        Ok(true)
    }
}

impl PaymentGateway for FakePaymentGateway {
    fn create_charge(&self, req: &ChargeRequest) -> Result<ChargeResult, PaymentGatewayError> {
        if req.amount_cents <= 0 {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidAmount,
                "El monto debe ser entero positivo en céntimos.",
            ));
        }
        if req.currency != "PEN" {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidCurrency,
                "Solo se admite moneda PEN.",
            ));
        }
        let mut st = self.state.lock().map_err(|_| {
            PaymentGatewayError::new(
                PaymentGatewayErrorCode::Pay360Unavailable,
                "Estado interno no disponible.",
            )
        })?;
        if let Some(existing_ref) = st.by_idempotency.get(&req.idempotency_key).cloned() {
            let entry = &st.charges[&existing_ref];
            return Ok(ChargeResult {
                gateway_ref: existing_ref.clone(),
                payment_code: format!(
                    "FAKE-{}",
                    &existing_ref[existing_ref.len().saturating_sub(4)..]
                ),
                checkout_url: None,
                state: entry.state,
                amount_cents: entry.amount_cents,
                fee_base_cents: entry.fee_base_cents,
                fee_igv_cents: entry.fee_igv_cents,
                net_cents: entry.net_cents,
                simulated: true,
                created_at: entry.created_at.clone(),
            });
        }
        let fees = compute_fees(req.amount_cents, DEFAULT_FEE_BPS);
        st.seq += 1;
        let gateway_ref = format!("fake_chg_{:04}", st.seq);
        let payment_code = format!("FAKE-{:04}", st.seq);
        let created_at = "2026-12-31T00:00:00Z".to_string();
        st.charges.insert(
            gateway_ref.clone(),
            FakeChargeEntry {
                merchant_id: req.merchant_id.clone(),
                amount_cents: req.amount_cents,
                fee_base_cents: fees.base_cents,
                fee_igv_cents: fees.igv_cents,
                fee_cents: fees.total_fee_cents,
                net_cents: fees.net_cents,
                refunded_cents: 0,
                state: PaymentRailState::St01Pending,
                created_at: created_at.clone(),
                paid_at: None,
                settled_at: None,
                evidence_source: None,
            },
        );
        st.by_idempotency
            .insert(req.idempotency_key.clone(), gateway_ref.clone());
        Ok(ChargeResult {
            gateway_ref,
            payment_code,
            checkout_url: None,
            state: PaymentRailState::St01Pending,
            amount_cents: req.amount_cents,
            fee_base_cents: fees.base_cents,
            fee_igv_cents: fees.igv_cents,
            net_cents: fees.net_cents,
            simulated: true,
            created_at,
        })
    }

    fn get_status(&self, gateway_ref: &str) -> Result<ChargeStatus, PaymentGatewayError> {
        let st = self.state.lock().map_err(|_| {
            PaymentGatewayError::new(
                PaymentGatewayErrorCode::Pay360Unavailable,
                "Estado interno no disponible.",
            )
        })?;
        let entry = st.charges.get(gateway_ref).ok_or_else(|| {
            PaymentGatewayError::new(PaymentGatewayErrorCode::NotFound, "Cobro no encontrado.")
        })?;
        Ok(ChargeStatus {
            gateway_ref: gateway_ref.to_string(),
            state: entry.state,
            amount_cents: entry.amount_cents,
            paid_at: entry.paid_at.clone(),
            settled_at: entry.settled_at.clone(),
            simulated: true,
        })
    }

    fn refund(&self, req: &RefundRequest) -> Result<RefundResult, PaymentGatewayError> {
        if req.amount_cents <= 0 {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidAmount,
                "El reembolso debe ser entero positivo en céntimos.",
            ));
        }
        let mut st = self.state.lock().map_err(|_| {
            PaymentGatewayError::new(
                PaymentGatewayErrorCode::Pay360Unavailable,
                "Estado interno no disponible.",
            )
        })?;
        if let Some(existing) = st.refunds_by_idempotency.get(&req.idempotency_key).cloned() {
            return Ok(existing);
        }
        let entry = st.charges.get_mut(&req.gateway_ref).ok_or_else(|| {
            PaymentGatewayError::new(PaymentGatewayErrorCode::NotFound, "Cobro no encontrado.")
        })?;
        if !matches!(
            entry.state,
            PaymentRailState::St02PendingSettlement | PaymentRailState::St03Settled
        ) {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::InvalidStateTransition,
                "Solo se puede reembolsar un cobro pagado (ST-02 o ST-03).",
            ));
        }
        if entry.refunded_cents.saturating_add(req.amount_cents) > entry.amount_cents {
            return Err(PaymentGatewayError::new(
                PaymentGatewayErrorCode::RefundExceedsAmount,
                "El monto a reembolsar supera el saldo disponible del cobro.",
            ));
        }
        entry.refunded_cents = entry.refunded_cents.saturating_add(req.amount_cents);
        let reversed_fee = proportional_fee_reversal_cents(
            req.amount_cents,
            entry.amount_cents,
            entry.fee_cents,
        );
        let refund_id = format!("fake_ref_{:04}", st.refunds.len() + 1);
        let result = RefundResult {
            refund_id,
            gateway_ref: req.gateway_ref.clone(),
            refunded_cents: req.amount_cents,
            reversed_fee_cents: reversed_fee,
            status: "SIMULATED_APPROVED".to_string(),
            simulated: true,
            processed_at: "2026-12-31T00:05:00Z".to_string(),
        };
        st.refunds_by_idempotency
            .insert(req.idempotency_key.clone(), result.clone());
        st.refunds.push(result.clone());
        Ok(result)
    }

    fn get_settlement(&self, gateway_ref: &str) -> Result<SettlementRecord, PaymentGatewayError> {
        let st = self.state.lock().map_err(|_| {
            PaymentGatewayError::new(
                PaymentGatewayErrorCode::Pay360Unavailable,
                "Estado interno no disponible.",
            )
        })?;
        let entry = st.charges.get(gateway_ref).ok_or_else(|| {
            PaymentGatewayError::new(PaymentGatewayErrorCode::NotFound, "Cobro no encontrado.")
        })?;
        Ok(SettlementRecord {
            settlement_id: format!("fake_stl_{gateway_ref}"),
            gateway_ref: gateway_ref.to_string(),
            merchant_id: entry.merchant_id.clone(),
            gross_cents: entry.amount_cents,
            fee_cents: entry.fee_cents,
            net_cents: entry.net_cents,
            settled_at: entry.settled_at.clone(),
            evidence_source: entry.evidence_source,
            simulated: true,
        })
    }
}

/// Implementación determinista y sin red de `CreditScoring` (C2).
#[derive(Debug, Default)]
pub struct FakeCreditScoring;

impl FakeCreditScoring {
    pub fn new() -> Self {
        Self
    }
}

impl CreditScoring for FakeCreditScoring {
    fn score(&self, input: &ScoringInput) -> Result<ScoringDecision, CreditError> {
        if input.identity_level < 2 {
            return Err(CreditError::new(
                CreditErrorCode::IdentityLevel2Required,
                "Se requiere identidad Nivel 2 para evaluar crédito.",
            ));
        }
        let mut pts: i32 = 300;
        if input.ruc_verified {
            pts += 100;
        }
        // Hasta +200 por ventas validadas de los últimos 90 días (S/ 500 = +10 pts).
        let sales_bonus = (input.validated_sales_90d_cents / 50_000).clamp(0, 20) as i32 * 10;
        pts += sales_bonus;
        pts += (input.on_time_installments.min(10) as i32) * 20;
        pts += (input.account_age_days / 30).min(10) as i32 * 10;
        pts -= (input.overdue_installments.min(10) as i32) * 40;
        let score = pts.clamp(300, 900) as u16;

        let (approved_level, suggested_limit_cents, max_down_payment_pct) = match score {
            750..=900 => (4, 500_000, 20),
            650..=749 => (3, 300_000, 30),
            550..=649 => (2, 200_000, 40),
            _ => (1, 140_000, 50),
        };
        Ok(ScoringDecision {
            merchant_id: input.merchant_id.clone(),
            score,
            approved_level,
            suggested_limit_cents,
            max_down_payment_pct,
            model_version: "fake-v1".to_string(),
            simulated: true,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::payments::PaymentWebhookEventType;

    #[test]
    fn fake_gateway_is_deterministic_idempotent_and_checks_transitions() {
        let gw = FakePaymentGateway::new();
        let req = ChargeRequest {
            merchant_id: "mer_test_01".into(),
            link_id: "lnk_001".into(),
            amount_cents: 100_000,
            currency: "PEN".into(),
            concept: "Venta prueba".into(),
            pos_label: Some("Caja 1".into()),
            customer_phone: None,
            expires_at: "2027-01-02T00:00:00Z".into(),
            idempotency_key: "idem_001".into(),
        };
        let c1 = gw.create_charge(&req).unwrap();
        let mut req_diff_amount = req.clone();
        req_diff_amount.amount_cents = 500_000;
        let c2 = gw.create_charge(&req_diff_amount).unwrap();
        assert_eq!(c1.gateway_ref, c2.gateway_ref);
        assert_eq!(c2.amount_cents, 100_000);
        assert_eq!(c2.fee_base_cents, 1_000);
        assert_eq!(c2.fee_igv_cents, 180);
        assert_eq!(c2.net_cents, 98_820);
        assert_eq!(c2.amount_cents - c2.fee_base_cents - c2.fee_igv_cents, c2.net_cents);
        assert_eq!(c1.state, PaymentRailState::St01Pending);

        let paid_ev = PaymentWebhookEvent {
            event_id: "evt_001".into(),
            gateway: "fake".into(),
            event_type: PaymentWebhookEventType::TicketPaid,
            gateway_ref: c1.gateway_ref.clone(),
            amount_cents: 100_000,
            occurred_at: "2026-12-31T00:01:00Z".into(),
            signature_valid: true,
            idempotency_key: "evt_001".into(),
        };
        assert!(gw.apply_webhook_event(&paid_ev).unwrap());
        assert!(!gw.apply_webhook_event(&paid_ev).unwrap());

        let refund = gw
            .refund(&RefundRequest {
                gateway_ref: c1.gateway_ref.clone(),
                amount_cents: 50_000,
                reason: "Parcial".into(),
                idempotency_key: "ref_001".into(),
            })
            .unwrap();
        assert_eq!(refund.refunded_cents, 50_000);
        assert_eq!(refund.reversed_fee_cents, 590);
        // Replay idempotente con la misma clave no aplica doble reembolso
        let refund_replay = gw
            .refund(&RefundRequest {
                gateway_ref: c1.gateway_ref.clone(),
                amount_cents: 50_000,
                reason: "Parcial".into(),
                idempotency_key: "ref_001".into(),
            })
            .unwrap();
        assert_eq!(refund_replay.refund_id, refund.refund_id);
        let refund_mismatch = gw.apply_webhook_event(&PaymentWebhookEvent {
            event_id: "evt_bad_amount".into(),
            gateway: "fake".into(),
            event_type: PaymentWebhookEventType::SettlementCompleted,
            gateway_ref: c1.gateway_ref.clone(),
            amount_cents: 999,
            occurred_at: "2026-12-31T00:06:00Z".into(),
            signature_valid: true,
            idempotency_key: "evt_bad_amount".into(),
        });
        assert_eq!(
            refund_mismatch.unwrap_err().code,
            PaymentGatewayErrorCode::InvalidAmount
        );

        let stl_ev = PaymentWebhookEvent {
            event_id: "evt_002".into(),
            gateway: "fake".into(),
            event_type: PaymentWebhookEventType::SettlementCompleted,
            gateway_ref: c1.gateway_ref.clone(),
            amount_cents: 100_000,
            occurred_at: "2026-12-31T00:06:00Z".into(),
            signature_valid: true,
            idempotency_key: "evt_002".into(),
        };
        assert!(gw.apply_webhook_event(&stl_ev).unwrap());
        let stl = gw.get_settlement(&c1.gateway_ref).unwrap();
        assert_eq!(stl.net_cents, 98_820);
        assert_eq!(stl.evidence_source, Some(SettlementEvidenceSource::SandboxSimulated));
    }

    #[test]
    fn fake_scoring_requires_level_2_and_is_deterministic() {
        let scoring = FakeCreditScoring::new();
        let err = scoring
            .score(&ScoringInput {
                merchant_id: "mer_1".into(),
                identity_level: 1,
                ruc_verified: true,
                validated_sales_90d_cents: 500_000,
                on_time_installments: 3,
                overdue_installments: 0,
                account_age_days: 90,
            })
            .unwrap_err();
        assert_eq!(err.code, CreditErrorCode::IdentityLevel2Required);

        let ok = scoring
            .score(&ScoringInput {
                merchant_id: "mer_2".into(),
                identity_level: 2,
                ruc_verified: true,
                validated_sales_90d_cents: 500_000,
                on_time_installments: 3,
                overdue_installments: 0,
                account_age_days: 90,
            })
            .unwrap();
        assert_eq!(ok.score, 590);
        assert_eq!(ok.approved_level, 2);
        assert!(ok.simulated);
    }
}
