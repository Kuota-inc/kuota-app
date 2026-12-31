//! Contrato C1 — Riel de pagos, estados `ST-01..ST-07`, webhooks e idempotencia.
//!
//! Fuente canónica: `docs/auditoria-archify/04-estados-y-riel-de-pagos.md`.
//! Regla invariante: todo monto se expresa en **céntimos enteros (`i64`)**, moneda `PEN`.

use serde::{Deserialize, Serialize};

/// Estados canónicos del riel de pagos y liquidación (`ST-01..ST-07`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PaymentRailState {
    /// `ST-01`: link emitido (`ACTIVE`), cliente aún no pagó. Vence a las 48 h.
    #[serde(rename = "ST-01")]
    St01Pending,
    /// `ST-02`: pago recibido (`PAID`, `settled_at IS NULL`). Fondos en custodia 360 Pay.
    #[serde(rename = "ST-02")]
    St02PendingSettlement,
    /// `ST-03`: fondos transferidos a la cuenta CCI del comercio (`PAID`, `settled_at IS NOT NULL`).
    /// En comercio peruano se etiqueta "Cancelado" (saldado) o "Cobrado", nunca "Anulado".
    #[serde(rename = "ST-03")]
    St03Settled,
    /// `ST-04`: venció sin pago (`EXPIRED`). Terminal.
    #[serde(rename = "ST-04")]
    St04Expired,
    /// `ST-05`: rechazo bancario o fallo de pasarela (`FAILED`). Terminal.
    #[serde(rename = "ST-05")]
    St05Failed,
    /// `ST-06`: anulado por el comercio antes del pago (`CANCELLED`). Terminal.
    #[serde(rename = "ST-06")]
    St06Cancelled,
    /// `ST-07`: pedido mayorista bajo crédito aKuotas! (`AKUOTAS_PENDING`), aislado del riel de pagos.
    #[serde(rename = "ST-07")]
    St07AkuotasPending,
}

impl PaymentRailState {
    pub const fn code(self) -> &'static str {
        match self {
            Self::St01Pending => "ST-01",
            Self::St02PendingSettlement => "ST-02",
            Self::St03Settled => "ST-03",
            Self::St04Expired => "ST-04",
            Self::St05Failed => "ST-05",
            Self::St06Cancelled => "ST-06",
            Self::St07AkuotasPending => "ST-07",
        }
    }

    pub const fn db_status(self) -> &'static str {
        match self {
            Self::St01Pending => "ACTIVE",
            Self::St02PendingSettlement | Self::St03Settled => "PAID",
            Self::St04Expired => "EXPIRED",
            Self::St05Failed => "FAILED",
            Self::St06Cancelled => "CANCELLED",
            Self::St07AkuotasPending => "AKUOTAS_PENDING",
        }
    }

    pub const fn ui_label_es(self) -> &'static str {
        match self {
            Self::St01Pending => "Pendiente de pago",
            Self::St02PendingSettlement => "Por confirmar",
            Self::St03Settled => "Cancelado",
            Self::St04Expired => "Vencido",
            Self::St05Failed => "Fallido",
            Self::St06Cancelled => "Anulado",
            Self::St07AkuotasPending => "Por cobrar",
        }
    }

    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::St03Settled | Self::St04Expired | Self::St05Failed | Self::St06Cancelled
        )
    }

    /// Máquina de estados explícita (`ST-01..ST-07`).
    pub const fn can_transition_to(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::St01Pending, Self::St02PendingSettlement)
                | (Self::St01Pending, Self::St04Expired)
                | (Self::St01Pending, Self::St05Failed)
                | (Self::St01Pending, Self::St06Cancelled)
                | (Self::St02PendingSettlement, Self::St03Settled)
        )
    }
}

/// Eventos de webhook soportados por el riel de pagos.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PaymentWebhookEventType {
    #[serde(rename = "ticket.pending")]
    TicketPending,
    #[serde(rename = "ticket.paid")]
    TicketPaid,
    #[serde(rename = "ticket.expired")]
    TicketExpired,
    #[serde(rename = "ticket.failed")]
    TicketFailed,
    #[serde(rename = "ticket.cancelled")]
    TicketCancelled,
    #[serde(rename = "settlement.completed")]
    SettlementCompleted,
    #[serde(rename = "refund.completed")]
    RefundCompleted,
    #[serde(rename = "dispute.opened")]
    DisputeOpened,
}

impl PaymentWebhookEventType {
    pub const fn target_state(self) -> Option<PaymentRailState> {
        match self {
            Self::TicketPending => Some(PaymentRailState::St01Pending),
            Self::TicketPaid => Some(PaymentRailState::St02PendingSettlement),
            Self::TicketExpired => Some(PaymentRailState::St04Expired),
            Self::TicketFailed => Some(PaymentRailState::St05Failed),
            Self::TicketCancelled => Some(PaymentRailState::St06Cancelled),
            Self::SettlementCompleted => Some(PaymentRailState::St03Settled),
            Self::RefundCompleted | Self::DisputeOpened => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SettlementEvidenceSource {
    /// Evidencia formal de 360 Pay (webhook o extracto/API de corte).
    #[serde(rename = "GATEWAY_360_PAY")]
    Gateway360Pay,
    /// Archivo de conciliación bancaria / extracto CCI verificado.
    BankStatement,
    /// Simulación de entorno sandbox (prohibido en producción).
    SandboxSimulated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChargeRequest {
    pub merchant_id: String,
    pub link_id: String,
    /// Monto bruto en céntimos enteros (`> 0`).
    pub amount_cents: i64,
    pub currency: String,
    pub concept: String,
    pub pos_label: Option<String>,
    pub customer_phone: Option<String>,
    pub expires_at: String,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChargeResult {
    pub gateway_ref: String,
    pub payment_code: String,
    pub checkout_url: Option<String>,
    pub state: PaymentRailState,
    pub amount_cents: i64,
    pub fee_base_cents: i64,
    pub fee_igv_cents: i64,
    pub net_cents: i64,
    pub simulated: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChargeStatus {
    pub gateway_ref: String,
    pub state: PaymentRailState,
    pub amount_cents: i64,
    pub paid_at: Option<String>,
    pub settled_at: Option<String>,
    pub simulated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefundRequest {
    pub gateway_ref: String,
    /// Monto a reembolsar en céntimos enteros (`> 0` y `<= amount_cents`).
    pub amount_cents: i64,
    pub reason: String,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefundResult {
    pub refund_id: String,
    pub gateway_ref: String,
    pub refunded_cents: i64,
    pub reversed_fee_cents: i64,
    pub status: String,
    pub simulated: bool,
    pub processed_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettlementRecord {
    pub settlement_id: String,
    pub gateway_ref: String,
    pub merchant_id: String,
    pub gross_cents: i64,
    pub fee_cents: i64,
    pub net_cents: i64,
    pub settled_at: Option<String>,
    pub evidence_source: Option<SettlementEvidenceSource>,
    pub simulated: bool,
}

/// Evento de webhook normalizado con deduplicación obligatoria por `event_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaymentWebhookEvent {
    pub event_id: String,
    pub gateway: String,
    pub event_type: PaymentWebhookEventType,
    pub gateway_ref: String,
    pub amount_cents: i64,
    pub occurred_at: String,
    pub signature_valid: bool,
    pub idempotency_key: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PaymentGatewayErrorCode {
    SandboxBlockedInProduction,
    PaymentGatewayRequired,
    Pay360Unavailable,
    InvalidAmount,
    InvalidCurrency,
    InvalidStateTransition,
    DuplicateEvent,
    InvalidSignature,
    NotFound,
    RefundExceedsAmount,
}

impl PaymentGatewayErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SandboxBlockedInProduction => "SANDBOX_BLOCKED_IN_PRODUCTION",
            Self::PaymentGatewayRequired => "PAYMENT_GATEWAY_REQUIRED",
            Self::Pay360Unavailable => "PAY360_UNAVAILABLE",
            Self::InvalidAmount => "INVALID_AMOUNT",
            Self::InvalidCurrency => "INVALID_CURRENCY",
            Self::InvalidStateTransition => "INVALID_STATE_TRANSITION",
            Self::DuplicateEvent => "DUPLICATE_EVENT",
            Self::InvalidSignature => "INVALID_SIGNATURE",
            Self::NotFound => "NOT_FOUND",
            Self::RefundExceedsAmount => "REFUND_EXCEEDS_AMOUNT",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaymentGatewayError {
    pub code: PaymentGatewayErrorCode,
    pub message: String,
}

impl PaymentGatewayError {
    pub fn new(code: PaymentGatewayErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Interfaz canónica del riel de pagos (síncrona para compatibilidad con `wasm32`;
/// los adaptadores HTTP en `kuota-server` S1 se envuelven dentro de Tokio).
pub trait PaymentGateway: Send + Sync {
    fn create_charge(&self, req: &ChargeRequest) -> Result<ChargeResult, PaymentGatewayError>;
    fn get_status(&self, gateway_ref: &str) -> Result<ChargeStatus, PaymentGatewayError>;
    fn refund(&self, req: &RefundRequest) -> Result<RefundResult, PaymentGatewayError>;
    fn get_settlement(&self, gateway_ref: &str) -> Result<SettlementRecord, PaymentGatewayError>;
}

/// Calcula la reversión proporcional de comisión en céntimos enteros (`floor`), sin `float`.
pub fn proportional_fee_reversal_cents(
    refund_amount_cents: i64,
    original_amount_cents: i64,
    original_fee_cents: i64,
) -> i64 {
    if refund_amount_cents <= 0 || original_amount_cents <= 0 || original_fee_cents <= 0 {
        return 0;
    }
    let clamped = refund_amount_cents.min(original_amount_cents) as i128;
    ((clamped * original_fee_cents as i128) / original_amount_cents as i128) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_payment_rail_state_machine() {
        assert!(PaymentRailState::St01Pending.can_transition_to(PaymentRailState::St02PendingSettlement));
        assert!(PaymentRailState::St01Pending.can_transition_to(PaymentRailState::St04Expired));
        assert!(PaymentRailState::St01Pending.can_transition_to(PaymentRailState::St05Failed));
        assert!(PaymentRailState::St01Pending.can_transition_to(PaymentRailState::St06Cancelled));
        assert!(PaymentRailState::St02PendingSettlement.can_transition_to(PaymentRailState::St03Settled));

        assert!(!PaymentRailState::St01Pending.can_transition_to(PaymentRailState::St03Settled));
        assert!(!PaymentRailState::St03Settled.can_transition_to(PaymentRailState::St06Cancelled));
        assert!(!PaymentRailState::St04Expired.can_transition_to(PaymentRailState::St02PendingSettlement));
        assert!(!PaymentRailState::St07AkuotasPending.can_transition_to(PaymentRailState::St03Settled));
        assert_eq!(PaymentRailState::St03Settled.ui_label_es(), "Cancelado");
        assert_eq!(PaymentRailState::St06Cancelled.ui_label_es(), "Anulado");
        assert_eq!(PaymentRailState::St02PendingSettlement.ui_label_es(), "Por confirmar");
    }

    #[test]
    fn computes_integer_proportional_fee_reversal() {
        assert_eq!(proportional_fee_reversal_cents(50_000, 100_000, 1_180), 590);
        assert_eq!(proportional_fee_reversal_cents(100_000, 100_000, 1_180), 1_180);
        assert_eq!(proportional_fee_reversal_cents(0, 100_000, 1_180), 0);
        assert_eq!(proportional_fee_reversal_cents(1, 3, 10), 3);
    }
}
