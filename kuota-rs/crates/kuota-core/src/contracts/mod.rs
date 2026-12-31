//! Contratos canónicos de Fase 1 (C1–C5) compartidos entre `kuota-server`, `kuota-web` (WASM)
//! y `kuota-android-jni`.
//!
//! Solo define tipos, invariantes, máquinas de estado, traits y fakes deterministas sin red.
//! No altera lógica de negocio ni UI.

pub mod credit;
pub mod events;
pub mod fakes;
pub mod identity;
pub mod payments;

#[cfg(test)]
mod wire_parity_tests {
    use super::credit::{CreditErrorCode, InstallmentStatus};
    use super::events::{DomainEventName, EventDestination};
    use super::identity::{DelegatedRole, IdentityErrorCode, IdentityLevel, Permission};
    use super::payments::{
        PaymentGatewayErrorCode, PaymentRailState, PaymentWebhookEventType,
        SettlementEvidenceSource,
    };

    #[test]
    fn c1_to_c4_wire_json_matches_typescript_contracts() {
        // C1: PaymentRailState
        for (st, expected) in [
            (PaymentRailState::St01Pending, "\"ST-01\""),
            (PaymentRailState::St02PendingSettlement, "\"ST-02\""),
            (PaymentRailState::St03Settled, "\"ST-03\""),
            (PaymentRailState::St04Expired, "\"ST-04\""),
            (PaymentRailState::St05Failed, "\"ST-05\""),
            (PaymentRailState::St06Cancelled, "\"ST-06\""),
            (PaymentRailState::St07AkuotasPending, "\"ST-07\""),
        ] {
            let s = serde_json::to_string(&st).unwrap();
            assert_eq!(s, expected);
            assert_eq!(serde_json::from_str::<PaymentRailState>(&s).unwrap(), st);
        }
        // C1: PaymentWebhookEventType
        for (ev, expected) in [
            (PaymentWebhookEventType::TicketPending, "\"ticket.pending\""),
            (PaymentWebhookEventType::TicketPaid, "\"ticket.paid\""),
            (PaymentWebhookEventType::TicketExpired, "\"ticket.expired\""),
            (PaymentWebhookEventType::TicketFailed, "\"ticket.failed\""),
            (PaymentWebhookEventType::TicketCancelled, "\"ticket.cancelled\""),
            (PaymentWebhookEventType::SettlementCompleted, "\"settlement.completed\""),
            (PaymentWebhookEventType::RefundCompleted, "\"refund.completed\""),
            (PaymentWebhookEventType::DisputeOpened, "\"dispute.opened\""),
        ] {
            let s = serde_json::to_string(&ev).unwrap();
            assert_eq!(s, expected);
            assert_eq!(serde_json::from_str::<PaymentWebhookEventType>(&s).unwrap(), ev);
        }
        // C1: SettlementEvidenceSource & PaymentGatewayErrorCode
        assert_eq!(serde_json::to_string(&SettlementEvidenceSource::Gateway360Pay).unwrap(), "\"GATEWAY_360_PAY\"");
        assert_eq!(serde_json::to_string(&SettlementEvidenceSource::BankStatement).unwrap(), "\"BANK_STATEMENT\"");
        assert_eq!(serde_json::to_string(&SettlementEvidenceSource::SandboxSimulated).unwrap(), "\"SANDBOX_SIMULATED\"");
        assert_eq!(serde_json::to_string(&PaymentGatewayErrorCode::SandboxBlockedInProduction).unwrap(), format!("\"{}\"", PaymentGatewayErrorCode::SandboxBlockedInProduction.as_str()));

        // C2: CreditErrorCode & InstallmentStatus
        assert_eq!(serde_json::to_string(&CreditErrorCode::IdentityLevel2Required).unwrap(), "\"IDENTITY_LEVEL_2_REQUIRED\"");
        assert_eq!(serde_json::to_string(&CreditErrorCode::CreditFeatureOff).unwrap(), "\"FEATURE_OFF\"");
        assert_eq!(serde_json::to_string(&InstallmentStatus::Pendiente).unwrap(), "\"PENDIENTE\"");
        assert_eq!(serde_json::to_string(&InstallmentStatus::Reprogramada).unwrap(), "\"REPROGRAMADA\"");

        // C3: IdentityLevel (numeric 0/1/2), IdentityErrorCode, DelegatedRole, Permission
        for (lvl, expected) in [(IdentityLevel::Level0, "0"), (IdentityLevel::Level1, "1"), (IdentityLevel::Level2, "2")] {
            let s = serde_json::to_string(&lvl).unwrap();
            assert_eq!(s, expected);
            assert_eq!(serde_json::from_str::<IdentityLevel>(&s).unwrap(), lvl);
        }
        assert!(serde_json::from_str::<IdentityLevel>("3").is_err());
        assert_eq!(serde_json::to_string(&IdentityErrorCode::IdentityLevel2Required).unwrap(), "\"IDENTITY_LEVEL_2_REQUIRED\"");
        assert_eq!(serde_json::to_string(&DelegatedRole::Cashier).unwrap(), "\"CASHIER\"");
        assert_eq!(serde_json::to_string(&Permission::SettlementAccountWrite).unwrap(), "\"SETTLEMENT_ACCOUNT_WRITE\"");

        // C4: DomainEventName & EventDestination
        assert_eq!(serde_json::to_string(&DomainEventName::SettlementConfirmed).unwrap(), "\"settlement_confirmed\"");
        assert_eq!(serde_json::to_string(&DomainEventName::UsageQuotaConsumed).unwrap(), "\"usage_quota_consumed\"");
        assert_eq!(serde_json::to_string(&EventDestination::AuditWorm).unwrap(), "\"AUDIT_WORM\"");
        assert_eq!(serde_json::to_string(&EventDestination::CostTracker).unwrap(), "\"COST_TRACKER\"");
    }
}
