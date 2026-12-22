//! Guardrails duros de Agentic Commerce Fase 1 (idempotencia + bloqueo duro sin límites + tope por orden/mes + máx. 3 órdenes impagas).

use crate::domain::BuyerProfile;
use serde::{Deserialize, Serialize};

pub const MAX_OPEN_UNPAID_ORDERS: u32 = 3;
pub const MIN_LIMIT_CENTS: i64 = 1_000; // S/ 10.00
pub const MAX_MONTHLY_LIMIT_CENTS: i64 = 5_000_000; // S/ 50,000.00

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuardrailRejection {
    pub code: &'static str,
    pub message: String,
}

/// Valida que un comprador pueda emitir una orden de cobro 360 Pay desde la app o desde un agente MCP.
pub fn check_buyer_order_guardrails(
    buyer: &BuyerProfile,
    order_total_cents: i64,
) -> Result<(), GuardrailRejection> {
    if !buyer.limits_configured || buyer.monthly_limit_cents <= 0 || buyer.per_order_max_cents <= 0 {
        return Err(GuardrailRejection {
            code: "BUYER_LIMITS_REQUIRED",
            message: "Debes configurar tu límite mensual y máximo por compra antes de emitir órdenes de pago 360 Pay.".into(),
        });
    }
    if order_total_cents <= 0 {
        return Err(GuardrailRejection {
            code: "ORDER_AMOUNT_INVALID",
            message: "El monto total de la orden debe ser mayor a S/ 0.00.".into(),
        });
    }
    if buyer.unpaid_orders_count >= MAX_OPEN_UNPAID_ORDERS {
        return Err(GuardrailRejection {
            code: "TOO_MANY_UNPAID_ORDERS",
            message: format!(
                "Tienes {} órdenes pendientes de pago. Paga o cancela una antes de generar otra (máx. {MAX_OPEN_UNPAID_ORDERS}).",
                buyer.unpaid_orders_count
            ),
        });
    }
    if order_total_cents > buyer.per_order_max_cents {
        return Err(GuardrailRejection {
            code: "EXCEEDS_PER_ORDER_LIMIT",
            message: format!(
                "El pedido ({}) supera tu máximo autorizado por compra ({}).",
                crate::format_soles(order_total_cents),
                crate::format_soles(buyer.per_order_max_cents)
            ),
        });
    }
    let projected = buyer.spent_this_month_cents + buyer.pending_orders_cents + order_total_cents;
    if projected > buyer.monthly_limit_cents {
        let avail = (buyer.monthly_limit_cents - buyer.spent_this_month_cents - buyer.pending_orders_cents).max(0);
        return Err(GuardrailRejection {
            code: "EXCEEDS_MONTHLY_LIMIT",
            message: format!(
                "El pedido excede tu cupo mensual disponible ({} restante contando órdenes pendientes).",
                crate::format_soles(avail)
            ),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_buyer(configured: bool) -> BuyerProfile {
        BuyerProfile {
            id: "buy_1".into(),
            full_name: "Ana Torres".into(),
            phone: "999888777".into(),
            district: "Miraflores".into(),
            limits_configured: configured,
            monthly_limit_cents: if configured { 60_000 } else { 0 },
            per_order_max_cents: if configured { 20_000 } else { 0 },
            daily_limit_cents: None,
            spent_this_month_cents: 15_000,
            pending_orders_cents: 10_000,
            unpaid_orders_count: 1,
            remaining_month_cents: if configured { 35_000 } else { 0 },
            preferred_categories: vec!["Moda".into()],
        }
    }

    #[test]
    fn blocks_when_limits_not_configured() {
        let err = check_buyer_order_guardrails(&sample_buyer(false), 5_000).unwrap_err();
        assert_eq!(err.code, "BUYER_LIMITS_REQUIRED");
    }

    #[test]
    fn enforces_per_order_monthly_and_unpaid_cap() {
        let b = sample_buyer(true);
        assert!(check_buyer_order_guardrails(&b, 15_000).is_ok());
        assert_eq!(
            check_buyer_order_guardrails(&b, 25_000).unwrap_err().code,
            "EXCEEDS_PER_ORDER_LIMIT"
        );
        let mut b2 = b.clone();
        b2.pending_orders_cents = 40_000;
        assert_eq!(
            check_buyer_order_guardrails(&b2, 10_000).unwrap_err().code,
            "EXCEEDS_MONTHLY_LIMIT"
        );
        let mut b3 = b;
        b3.unpaid_orders_count = 3;
        assert_eq!(
            check_buyer_order_guardrails(&b3, 5_000).unwrap_err().code,
            "TOO_MANY_UNPAID_ORDERS"
        );
    }
}
