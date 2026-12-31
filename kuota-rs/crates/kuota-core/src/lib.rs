#![forbid(unsafe_code)]
//! `kuota-core` — Núcleo de dominio compartido entre `kuota-server` (Axum), `kuota-web` (WASM/Leptos)
//! y futuros bindings móviles (Android JNI / UniFFI).
//!
//! Mantiene paridad 1:1 con Kuota v5.23.0:
//! - Reglas de comisiones KuotaPay / 360 Pay (1% + IGV, mín. S/ 4.50 + IGV) y planes Freemium / Basic / Pro.
//! - Clasificador determinista de notificaciones Yape, Plin y bancos peruanos (`INCOMING` / `OUTGOING` / `IGNORED`).
//! - Validadores peruanos oficiales: DNI, RUC SUNAT (módulo 11), CCI (20 dígitos + banco), celular Perú y GS1 GTIN Mod-10.
//! - Política de PIN de 6 dígitos (anti-secuencias, anti-fechas, anti-DNI/celular).
//! - Guardrails duros de Agentic Commerce Fase 1 (límites obligatorios, tope por orden/mes, máx. 3 impagas).

pub mod buyer_guardrails;
pub mod contracts;
pub mod domain;
pub mod identity;
pub mod lens;
pub mod notification;
pub mod pin_policy;
pub mod pricing;
pub mod reconciliation;

pub const KUOTA_API_VERSION: &str = "5.25.0";
pub const KUOTA_LATEST_APP_VERSION_CODE: u32 = 51;
pub const KUOTA_LEGAL_VERSION: &str = "2026.3";

/// Formatea céntimos en Soles peruanos (`12550` -> `"S/ 125.50"`).
pub fn format_soles(cents: i64) -> String {
    let neg = cents < 0;
    let abs = cents.unsigned_abs();
    let whole = abs / 100;
    let frac = abs % 100;
    let whole_str = format_thousands(whole);
    if neg {
        format!("-S/ {whole_str}.{frac:02}")
    } else {
        format!("S/ {whole_str}.{frac:02}")
    }
}

fn format_thousands(n: u64) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + len / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (len - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_soles_cleanly() {
        assert_eq!(format_soles(0), "S/ 0.00");
        assert_eq!(format_soles(450), "S/ 4.50");
        assert_eq!(format_soles(150_000), "S/ 1,500.00");
        assert_eq!(format_soles(1_234_567), "S/ 12,345.67");
        assert_eq!(format_soles(-531), "-S/ 5.31");
    }
}
