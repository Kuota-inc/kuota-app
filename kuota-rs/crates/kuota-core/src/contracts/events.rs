//! Contrato C4 — Catálogo de eventos de dominio y analítica.
//!
//! Todos los importes monetarios en `amount_cents` / `fee_cents` son enteros (`i64`) en `PEN`.
//! Los costos de proveedores (`usage_counters`) se expresan en microdólares enteros (`cost_usd_micros`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DomainEventName {
    SaleRecorded,
    SaleVoided,
    ChargeCreated,
    ChargePaid,
    ChargeRefunded,
    ChargeDisputed,
    SettlementConfirmed,
    CreditPurchaseApproved,
    InstallmentDue,
    InstallmentPaid,
    InstallmentOverdue,
    InstallmentRescheduled,
    MerchantActivated,
    ProviderActivated,
    UsageQuotaConsumed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EventDestination {
    Ledger,
    AuditWorm,
    AnalyticsOffice,
    GrowthCrm,
    Notifications,
    Reconciliation,
    CostTracker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DomainEventPayload {
    Sale {
        sale_id: String,
        source: String,
        amount_cents: i64,
        pos_label: Option<String>,
    },
    Charge {
        link_id: String,
        gateway_ref: Option<String>,
        amount_cents: i64,
        fee_cents: i64,
        rail_state: String,
    },
    Settlement {
        settlement_id: String,
        gateway_ref: String,
        gross_cents: i64,
        fee_cents: i64,
        net_cents: i64,
        evidence_source: String,
    },
    Credit {
        purchase_id: String,
        installment_id: Option<String>,
        amount_cents: i64,
        installment_status: Option<String>,
    },
    Activation {
        profile_kind: String,
        identity_level: u8,
        plan_id: String,
    },
    UsageQuota {
        service: String,
        day: String,
        delta_count: u32,
        cost_usd_micros: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DomainEvent {
    pub event_id: String,
    pub event_name: DomainEventName,
    pub tenant_id: String,
    pub actor_id: String,
    pub currency: String,
    pub source_service: String,
    pub destinations: Vec<EventDestination>,
    pub occurred_at: String,
    pub idempotency_key: String,
    pub payload: DomainEventPayload,
}

impl DomainEventName {
    pub const fn default_destinations(self) -> &'static [EventDestination] {
        match self {
            Self::SaleRecorded | Self::SaleVoided => &[
                EventDestination::AuditWorm,
                EventDestination::AnalyticsOffice,
                EventDestination::Notifications,
            ],
            Self::ChargeCreated | Self::ChargeDisputed => &[
                EventDestination::AuditWorm,
                EventDestination::AnalyticsOffice,
                EventDestination::Notifications,
            ],
            Self::ChargePaid | Self::ChargeRefunded => &[
                EventDestination::Ledger,
                EventDestination::AuditWorm,
                EventDestination::AnalyticsOffice,
                EventDestination::Reconciliation,
                EventDestination::Notifications,
            ],
            Self::SettlementConfirmed => &[
                EventDestination::Ledger,
                EventDestination::AuditWorm,
                EventDestination::AnalyticsOffice,
                EventDestination::Reconciliation,
                EventDestination::Notifications,
            ],
            Self::CreditPurchaseApproved
            | Self::InstallmentPaid
            | Self::InstallmentRescheduled => &[
                EventDestination::Ledger,
                EventDestination::AuditWorm,
                EventDestination::AnalyticsOffice,
                EventDestination::Notifications,
            ],
            Self::InstallmentDue | Self::InstallmentOverdue => {
                &[EventDestination::AnalyticsOffice, EventDestination::Notifications]
            }
            Self::MerchantActivated | Self::ProviderActivated => {
                &[EventDestination::AnalyticsOffice, EventDestination::GrowthCrm]
            }
            Self::UsageQuotaConsumed => &[EventDestination::CostTracker, EventDestination::AnalyticsOffice],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_events_always_route_to_ledger_and_audit() {
        for ev in [
            DomainEventName::ChargePaid,
            DomainEventName::ChargeRefunded,
            DomainEventName::SettlementConfirmed,
        ] {
            let d = ev.default_destinations();
            assert!(d.contains(&EventDestination::Ledger));
            assert!(d.contains(&EventDestination::AuditWorm));
            assert!(d.contains(&EventDestination::Reconciliation));
        }
        assert!(DomainEventName::UsageQuotaConsumed
            .default_destinations()
            .contains(&EventDestination::CostTracker));
    }
}
