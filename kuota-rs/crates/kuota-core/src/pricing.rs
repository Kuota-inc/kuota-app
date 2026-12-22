//! Motor oficial de tarifas, comisiones KuotaPay (1% + IGV, mín. S/ 4.50 + IGV)
//! y planes de suscripción Freemium / Basic / Pro (paridad con `backend/src/security/pricing.ts`).

use serde::{Deserialize, Serialize};

/// Comisión base por defecto: 1.00 % (100 puntos básicos).
pub const DEFAULT_FEE_BPS: i64 = 100;
/// IGV Perú: 18 % (1800 puntos básicos).
pub const IGV_BPS: i64 = 1800;
/// Comisión mínima sin IGV: S/ 4.50 (450 céntimos; con IGV = S/ 5.31).
pub const MIN_FEE_CENTS: i64 = 450;
/// Tasa promedio de POS tradicionales en Perú (Culqi / Izipay / Niubiz) para cálculo de ahorro.
pub const TRADITIONAL_POS_FEE_BPS: i64 = 345;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FeeBreakdown {
    /// Monto cobrado al cliente en céntimos.
    pub amount_cents: i64,
    /// Comisión Kuota sin IGV en céntimos.
    pub base_cents: i64,
    /// IGV (18 %) sobre la comisión en céntimos.
    pub igv_cents: i64,
    /// Comisión total descontada (`base + igv`).
    pub total_fee_cents: i64,
    /// Monto neto que recibe el comercio en su CCI.
    pub net_cents: i64,
    /// Comisión equivalente en un POS tradicional (3.45 % + IGV).
    pub traditional_pos_fee_cents: i64,
    /// Ahorro estimado frente a un POS tradicional en céntimos.
    pub savings_vs_pos_cents: i64,
}

#[inline]
fn ceil_div(num: i64, den: i64) -> i64 {
    if num <= 0 {
        0
    } else {
        (num + den - 1) / den
    }
}

/// Calcula comisiones exactas con redondeo aritmético entero idéntico a `Math.ceil` en `pricing.ts`.
pub fn compute_fees(amount_cents: i64, fee_bps: i64) -> FeeBreakdown {
    let amount = amount_cents.max(0);
    let bps = fee_bps.max(0);
    let pct_base = ceil_div(amount.saturating_mul(bps), 10_000);
    let base_cents = pct_base.max(MIN_FEE_CENTS);
    let igv_cents = ceil_div(base_cents.saturating_mul(IGV_BPS), 10_000);
    let total_fee_cents = base_cents.saturating_add(igv_cents);
    let net_cents = amount.saturating_sub(total_fee_cents);

    let pos_base = ceil_div(amount.saturating_mul(TRADITIONAL_POS_FEE_BPS), 10_000);
    let pos_igv = ceil_div(pos_base.saturating_mul(IGV_BPS), 10_000);
    let traditional_pos_fee_cents = pos_base.saturating_add(pos_igv);
    let savings_vs_pos_cents = traditional_pos_fee_cents.saturating_sub(total_fee_cents).max(0);

    FeeBreakdown {
        amount_cents: amount,
        base_cents,
        igv_cents,
        total_fee_cents,
        net_cents,
        traditional_pos_fee_cents,
        savings_vs_pos_cents,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub tagline: &'static str,
    pub monthly_price_cents: i64,
    pub annual_price_cents: i64,
    pub max_tx_cents: Option<i64>,
    pub max_daily_sales: Option<u32>,
    pub users: u32,
    pub multi_pos_qr: bool,
    pub bulk_collections: bool,
}

pub const PLANS: [PlanSpec; 3] = [
    PlanSpec {
        id: "FREEMIUM",
        name: "Freemium",
        tagline: "Para testear y negocios formales micro con cobros altos ocasionales",
        monthly_price_cents: 0,
        annual_price_cents: 0,
        max_tx_cents: None,
        max_daily_sales: Some(3),
        users: 1,
        multi_pos_qr: false,
        bulk_collections: false,
    },
    PlanSpec {
        id: "BASIC",
        name: "Basic",
        tagline: "Pequeños negocios que aceptan tarjetas con frecuencia mediana",
        monthly_price_cents: 7900,
        annual_price_cents: 79000,
        max_tx_cents: Some(500_000),
        max_daily_sales: None,
        users: 1,
        multi_pos_qr: false,
        bulk_collections: false,
    },
    PlanSpec {
        id: "PRO",
        name: "Pro",
        tagline: "Negocios con montos altos, cobros frecuentes o varias sedes",
        monthly_price_cents: 12900,
        annual_price_cents: 129000,
        max_tx_cents: None,
        max_daily_sales: None,
        users: 5,
        multi_pos_qr: true,
        bulk_collections: true,
    },
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_minimum_fee_s450_plus_igv() {
        // S/ 100.00 -> 1% sería S/ 1.00, se aplica mínimo S/ 4.50 + 18% IGV (S/ 0.81) = S/ 5.31
        let f = compute_fees(10_000, DEFAULT_FEE_BPS);
        assert_eq!(f.base_cents, 450);
        assert_eq!(f.igv_cents, 81);
        assert_eq!(f.total_fee_cents, 531);
        assert_eq!(f.net_cents, 9469);
    }

    #[test]
    fn computes_percentage_above_threshold_and_pos_savings() {
        // S/ 1,000.00 -> 1% = S/ 10.00 + IGV S/ 1.80 = S/ 11.80 vs POS 3.45% + IGV = S/ 40.71
        let f = compute_fees(100_000, DEFAULT_FEE_BPS);
        assert_eq!(f.base_cents, 1000);
        assert_eq!(f.igv_cents, 180);
        assert_eq!(f.total_fee_cents, 1180);
        assert_eq!(f.net_cents, 98_820);
        assert_eq!(f.traditional_pos_fee_cents, 4071);
        assert_eq!(f.savings_vs_pos_cents, 2891);
    }
}
