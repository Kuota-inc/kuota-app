//! Clasificador determinista de notificaciones financieras peruanas (Yape, Plin, BCP, Interbank, BBVA, Scotiabank).
//! Espejo 1:1 en Rust de `backend/src/security/paymentNotificationClassifier.ts` y `KuotaNotificationService.kt`.
//! Compila tanto para servidor (Axum) como para WASM y futuras librerías nativas Android (UniFFI).

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

pub const ALLOWED_PAYMENT_PACKAGES: &[&str] = &[
    "com.bcp.innovacxion.yapeapp",
    "pe.com.yape.android",
    "com.yape.android",
    "com.bcp.bank.bcp",
    "pe.com.interbank.mobilebanking",
    "pe.bhp.interbank.homebanking",
    "com.bbva.nxt_peru",
    "pe.bbva.homebanking",
    "com.bbva.lukita",
    "pe.com.billetera.lukita",
    "pe.com.scotiabank.blpm.android.client",
    "pe.com.scotiabank.banca_movil",
    "pe.com.banbif.app",
    "pe.com.cajaarequipa.movil",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PaymentDirection {
    Incoming,
    Outgoing,
    Ignored,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NotificationChannel {
    Yape,
    Plin,
    Bank,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaymentClassification {
    pub direction: PaymentDirection,
    pub reason: String,
    pub channel: NotificationChannel,
    pub amount_cents: i64,
    pub payer_name: String,
    pub operation_ref: String,
    pub security_code: Option<String>,
}

pub fn is_allowed_package(pkg: &str) -> bool {
    ALLOWED_PAYMENT_PACKAGES.iter().any(|&p| p == pkg)
}

/// Elimina diacríticos (tildes/diéresis), pasa a minúsculas y colapsa espacios.
pub fn normalize_notification_text(input: &str) -> String {
    let stripped: String = input
        .nfd()
        .filter(|c| !matches!(*c as u32, 0x0300..=0x036f))
        .collect::<String>()
        .to_lowercase();
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn amount_regexes() -> &'static [Regex] {
    static RX: OnceLock<Vec<Regex>> = OnceLock::new();
    RX.get_or_init(|| {
        vec![
            Regex::new(r"(?i)(?:s/\.?|pen)\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)").unwrap(),
            Regex::new(r"(?i)(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*soles\b").unwrap(),
        ]
    })
}

pub fn extract_amount_cents(text: &str) -> i64 {
    static THOUSANDS_RX: OnceLock<Regex> = OnceLock::new();
    let thousands = THOUSANDS_RX.get_or_init(|| Regex::new(r"^\d{1,3}(,\d{3})+$").unwrap());

    for rx in amount_regexes() {
        if let Some(cap) = rx.captures(text)
            && let Some(m) = cap.get(1)
        {
            let token = m.as_str();
            let normalized = if (token.contains(',') && token.contains('.')) || thousands.is_match(token) {
                token.replace(',', "")
            } else {
                token.replace(',', ".")
            };
            if let Ok(parsed) = normalized.parse::<f64>()
                && parsed.is_finite()
                && parsed > 0.0
            {
                return (parsed * 100.0).round() as i64;
            }
        }
    }
    0
}

pub fn extract_security_code(title: &str, text: &str) -> Option<String> {
    static RX: OnceLock<Regex> = OnceLock::new();
    let rx = RX.get_or_init(|| {
        Regex::new(r"(?i)(?:c[oó]d(?:igo)?\.?\s*de\s*seguridad\s*(?:es)?\s*[:#.-]?\s*)(\d{3,4})\b").unwrap()
    });
    let combined = format!("{title} {text}");
    rx.captures(&combined)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

pub fn extract_operation_ref(title: &str, text: &str) -> String {
    static RX: OnceLock<Regex> = OnceLock::new();
    let rx = RX.get_or_init(|| {
        Regex::new(r"(?i)(?:op(?:eraci[oó]n)?|nro\.?\s*op(?:eraci[oó]n)?|nro\.?|n[°º]|ref\.?)\s*[:#.-]?\s*([A-Z0-9-]{4,20})\b").unwrap()
    });
    let combined = format!("{title} {text}");
    for cap in rx.captures_iter(&combined) {
        if let Some(m) = cap.get(1) {
            let val = m.as_str().to_uppercase();
            if val.chars().any(|c| c.is_ascii_digit()) {
                return val;
            }
        }
    }
    if let Some(sec) = extract_security_code(title, text) {
        format!("SEG-{sec}")
    } else {
        String::new()
    }
}

const PAYER_STOPWORDS: &[&str] = &[
    "pago",
    "un pago",
    "seguridad",
    "tu cuenta",
    "cuenta",
    "servicio",
    "servicios",
    "un yape",
    "un yapeo",
    "un plin",
    "una transferencia",
    "un deposito",
    "un abono",
    "yape",
    "plin",
    "soles",
    "confirmacion",
    "transferencia",
];

pub fn extract_payer_name(title: &str, text: &str) -> String {
    static STRIP_RX: OnceLock<Regex> = OnceLock::new();
    static PAYER_RXS: OnceLock<Vec<Regex>> = OnceLock::new();

    let strip_rx = STRIP_RX.get_or_init(|| {
        Regex::new(r"(?i)^(?:[¡!]?\s*(?:yape|plin|bcp|interbank|bbva|scotiabank|lukita|recibiste\s+un\s+(?:yapeo?|plin)|confirmaci[oó]n\s+de\s+pago)\s*[!:.\-–—]*\s*)+").unwrap()
    });
    let patterns = PAYER_RXS.get_or_init(|| {
        vec![
            Regex::new(r"(?i)^([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)\s+te\s+(?:yape[oó]|pline[oó]|envi[oó]|pag[oó]|transfiri[oó]|deposit[oó]|abon[oó])(?:\s|$|[.,!])").unwrap(),
            Regex::new(r"(?i)\bte\s+(?:yape[oó]|pline[oó]|envi[oó]|pag[oó]|transfiri[oó])\s+([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)\s+(?:por\s+)?(?:s/|pen|\d)").unwrap(),
            Regex::new(r"(?i)\b(?:de|por)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ.\s]{2,45}?)(?:\s+por\s+s/|\s+con\s+plin|\s+s/|[.!,]|$)").unwrap(),
        ]
    });

    for raw in [text, title] {
        let trimmed = raw.trim();
        let cleaned = strip_rx.replace(trimmed, "").trim().to_string();
        for cand in [cleaned.as_str(), trimmed] {
            if cand.is_empty() {
                continue;
            }
            for rx in patterns {
                if let Some(cap) = rx.captures(cand)
                    && let Some(m) = cap.get(1)
                {
                    let name = m.as_str().split_whitespace().collect::<Vec<_>>().join(" ");
                    let norm = normalize_notification_text(&name);
                    let starts_bad = norm.starts_with("s/")
                        || norm.starts_with("pen")
                        || norm.chars().next().is_some_and(|c| c.is_ascii_digit());
                    if name.len() >= 2 && !PAYER_STOPWORDS.contains(&norm.as_str()) && !starts_bad {
                        return name.chars().take(60).collect();
                    }
                }
            }
        }
    }
    String::new()
}

pub fn classify_channel(pkg: &str, title: &str, text: &str) -> NotificationChannel {
    let lower = normalize_notification_text(&format!("{pkg} {title} {text}"));
    if lower.contains("yape") {
        NotificationChannel::Yape
    } else if lower.contains("plin") || lower.contains("interbank") || lower.contains("lukita") {
        NotificationChannel::Plin
    } else {
        NotificationChannel::Bank
    }
}

struct Rule {
    rx: Regex,
    reason: &'static str,
}

fn ignore_rules() -> &'static [Rule] {
    static R: OnceLock<Vec<Rule>> = OnceLock::new();
    R.get_or_init(|| {
        vec![
            Rule {
                rx: Regex::new(r"\b(te\s+solicita|te\s+solicito|solicitud\s+de\s+(?:pago|yape|yapeo|plin|dinero)|te\s+pide|te\s+pidio|cobro\s+pendiente|falta\s+confirmar)\b").unwrap(),
                reason: "PAYMENT_REQUEST",
            },
            Rule {
                rx: Regex::new(r"\b(codigo\s+de\s+aprobacion|codigo\s+de\s+verificacion|clave\s+dinamica|clave\s+sms|token\s+digital|codigo\s+otp|no\s+compartas\s+este\s+codigo)\b").unwrap(),
                reason: "OTP_OR_SECURITY_ALERT",
            },
            Rule {
                rx: Regex::new(r"\b(no\s+pudo\s+realizarse|no\s+se\s+pudo|operacion\s+rechazada|pago\s+rechazado|pago\s+fallido|transferencia\s+rechazada|saldo\s+insuficiente|operacion\s+cancelada|pago\s+cancelado|anulado|extorno)\b").unwrap(),
                reason: "FAILED_OR_REVERSED",
            },
            Rule {
                rx: Regex::new(r"\b(promocion|yape\s+promos?|sorteo|participa\s+en|gana\s+s/|ganate|cupon\s+de|%\s*(?:de\s*)?descuento|descuento\s+(?:en|de\s+hasta)|cashback|pide\s+tu\s+credito|credito\s+yape|prestamo\s+preaprobado|credito\s+preaprobado|tienes\s+un\s+prestamo|hasta\s+s/|desde\s+s/|ahorra\s+s/)\b").unwrap(),
                reason: "PROMO_OR_LOAN_AD",
            },
            Rule {
                rx: Regex::new(r"\b(recordatorio|vence\s+tu|por\s+vencer|cuota\s+pendiente|cuota\s+de\s+s/|actualiza\s+tu)\b").unwrap(),
                reason: "REMINDER_OR_INFO",
            },
        ]
    })
}

fn strong_outgoing_rules() -> &'static [Rule] {
    static R: OnceLock<Vec<Rule>> = OnceLock::new();
    R.get_or_init(|| {
        vec![
            Rule {
                rx: Regex::new(r"\b(yapeaste|plineaste|enviaste|pagaste|transferiste|compraste|retiraste|recargaste|donaste|debitaste)\b").unwrap(),
                reason: "OUTGOING_SECOND_PERSON_VERB",
            },
            Rule {
                rx: Regex::new(r"\b(?:has|acabas\s+de)\s+(?:yapeado|plineado|enviado|pagado|transferido|comprado|retirado|recargado)\b").unwrap(),
                reason: "OUTGOING_PERFECT_VERB",
            },
            Rule {
                rx: Regex::new(r"\b(?:realizaste|hiciste|efectuaste|completaste)\s+(?:un|una|tu|el)\s+(?:yapeo?|plin|pago|envio|transferencia|compra|retiro|recarga|consumo)\b").unwrap(),
                reason: "OUTGOING_ACTION_COMPLETED",
            },
            Rule {
                rx: Regex::new(r"\b(?:comprobante\s+de\s+pago|constancia\s+de\s+pago)\b").unwrap(),
                reason: "OUTGOING_RECEIPT",
            },
            Rule {
                rx: Regex::new(r"\b(?:tu\s+yapeo?|tu\s+plin|tu\s+pago|tu\s+envio|tu\s+transferencia|tu\s+compra|tu\s+recarga|tu\s+retiro)\b").unwrap(),
                reason: "OUTGOING_POSSESSIVE",
            },
            Rule {
                rx: Regex::new(r"\b(?:yapeo\s+exitoso|yapeo\s+realizado|yapeo\s+enviado|plin\s+exitoso|plin\s+enviado|envio\s+exitoso|envio\s+realizado|envio\s+de\s+dinero\s+a|enviando\s+s/)\b").unwrap(),
                reason: "OUTGOING_TRANSFER_SENT",
            },
            Rule {
                rx: Regex::new(r"\b(?:pago\s+de\s+servicio|pago\s+de\s+recibo|pago\s+exitoso|pago\s+realizado|pago\s+efectuado|pago\s+con\s+qr|pago\s+con\s+tarjeta|pago\s+a\s+cuenta)\b").unwrap(),
                reason: "OUTGOING_BILL_OR_MERCHANT_PAY",
            },
            Rule {
                rx: Regex::new(r"\b(?:compra\s+aprobada|compra\s+exitosa|compra\s+realizada|compra\s+con\s+tarjeta|consumo\s+aprobado|consumo\s+con\s+|consumo\s+en\s+|consumo\s+por\s+)\b").unwrap(),
                reason: "OUTGOING_CARD_PURCHASE",
            },
            Rule {
                rx: Regex::new(r"\b(?:cargo\s+en\s+tu\s+cuenta|cargo\s+en\s+cuenta|cargo\s+por\s+|cargo\s+de\s+s/|debito\s+automatico|debito\s+en\s+|se\s+debito|se\s+cargo)\b").unwrap(),
                reason: "OUTGOING_ACCOUNT_DEBIT",
            },
            Rule {
                rx: Regex::new(r"\b(?:retiro\s+en\s+|retiro\s+de\s+|retiro\s+por\s+|disposicion\s+de\s+efectivo)\b").unwrap(),
                reason: "OUTGOING_WITHDRAWAL",
            },
            Rule {
                rx: Regex::new(r"\b(?:recarga\s+exitosa|recarga\s+de\s+celular|recarga\s+realizada|recarga\s+a\s+|recarga\s+por\s+)\b").unwrap(),
                reason: "OUTGOING_TOPUP",
            },
            Rule {
                rx: Regex::new(r"\b(?:transferencia\s+realizada|transferencia\s+enviada|transferencia\s+exitosa\s+a|salida\s+de\s+dinero)\b").unwrap(),
                reason: "OUTGOING_BANK_TRANSFER",
            },
        ]
    })
}

fn incoming_rules() -> &'static [Rule] {
    static R: OnceLock<Vec<Rule>> = OnceLock::new();
    R.get_or_init(|| {
        vec![
            Rule {
                rx: Regex::new(r"\bte\s+(?:yapeo|plineo|envio|enviaron|pago|pagaron|transfirio|transfirieron|deposito|depositaron|abono|abonaron)\b").unwrap(),
                reason: "INCOMING_SENT_TO_YOU",
            },
            Rule {
                rx: Regex::new(r"\b(?:recibiste|has\s+recibido|acabas\s+de\s+recibir)\b").unwrap(),
                reason: "INCOMING_RECEIVED_VERB",
            },
            Rule {
                rx: Regex::new(r"\b(?:nuevo\s+yapeo\s+recibido|nuevo\s+plin\s+recibido|yapeo\s+recibido|yape\s+recibido|plin\s+recibido|pago\s+recibido|transferencia\s+recibida|deposito\s+recibido|abono\s+recibido|dinero\s+recibido)\b").unwrap(),
                reason: "INCOMING_EXPLICIT_NOUN",
            },
            Rule {
                rx: Regex::new(r"\b(?:abono\s+en\s+tu\s+cuenta|abono\s+en\s+cuenta|abono\s+(?:por|de)\s+s/|tienes\s+un\s+abono|ingreso\s+a\s+tu\s+cuenta|se\s+abono|te\s+llego\s+un\s+(?:yapeo?|plin|pago))\b").unwrap(),
                reason: "INCOMING_ACCOUNT_CREDIT",
            },
        ]
    })
}

fn soft_outgoing_rules() -> &'static [Rule] {
    static R: OnceLock<Vec<Rule>> = OnceLock::new();
    R.get_or_init(|| {
        vec![Rule {
            rx: Regex::new(r"\b(?:yapeo\s+a\s+|plin\s+a\s+|envio\s+a\s+|pago\s+a\s+|pago\s+en\s+|compra\s+en\s+|consumo\s+|debito\s+|retiro\s+|recarga\s+)\b").unwrap(),
            reason: "OUTGOING_SOFT_DESTINATION",
        }]
    })
}

pub fn classify_payment_notification(
    title: &str,
    text: &str,
    app_package: &str,
) -> PaymentClassification {
    let combined_raw = format!("{title} {text}").trim().to_string();
    let combined = normalize_notification_text(&combined_raw);
    let channel = classify_channel(app_package, title, text);
    let amount_cents = extract_amount_cents(&combined_raw);
    let security_code = extract_security_code(title, text);
    let operation_ref = extract_operation_ref(title, text);
    let payer_name = extract_payer_name(title, text);

    let make = |direction: PaymentDirection, reason: &str| PaymentClassification {
        direction,
        reason: reason.to_string(),
        channel,
        amount_cents,
        payer_name: payer_name.clone(),
        operation_ref: operation_ref.clone(),
        security_code: security_code.clone(),
    };

    if combined.is_empty() {
        return make(PaymentDirection::Ignored, "EMPTY");
    }
    if !app_package.is_empty() && !is_allowed_package(app_package) {
        return make(PaymentDirection::Ignored, "PACKAGE_NOT_ALLOWED");
    }
    for rule in ignore_rules() {
        if rule.rx.is_match(&combined) {
            return make(PaymentDirection::Ignored, rule.reason);
        }
    }
    for rule in strong_outgoing_rules() {
        if rule.rx.is_match(&combined) {
            return make(PaymentDirection::Outgoing, rule.reason);
        }
    }
    for rule in incoming_rules() {
        if rule.rx.is_match(&combined) {
            if amount_cents <= 0 {
                return make(PaymentDirection::Ignored, "NO_AMOUNT");
            }
            return make(PaymentDirection::Incoming, rule.reason);
        }
    }
    for rule in soft_outgoing_rules() {
        if rule.rx.is_match(&combined) {
            return make(PaymentDirection::Outgoing, rule.reason);
        }
    }
    make(PaymentDirection::Ignored, "UNRECOGNIZED")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_real_yape_incoming_with_security_code() {
        let res = classify_payment_notification(
            "Confirmación de Pago",
            "Juan Pérez te envió un pago por S/ 45.50. El cód. de seguridad es: 482",
            "com.bcp.innovacxion.yapeapp",
        );
        assert_eq!(res.direction, PaymentDirection::Incoming);
        assert_eq!(res.channel, NotificationChannel::Yape);
        assert_eq!(res.amount_cents, 4550);
        assert_eq!(res.payer_name, "Juan Pérez");
        assert_eq!(res.security_code.as_deref(), Some("482"));
        assert_eq!(res.operation_ref, "SEG-482");
    }

    #[test]
    fn blocks_outgoing_yape_and_tricky_receipts() {
        let out1 = classify_payment_notification(
            "Yape",
            "Yapeaste S/ 120.00 a Bodega Don Pepe",
            "com.bcp.innovacxion.yapeapp",
        );
        assert_eq!(out1.direction, PaymentDirection::Outgoing);

        let out2 = classify_payment_notification(
            "BCP",
            "Recibiste tu comprobante de pago a Luz del Sur por S/ 95.00",
            "com.bcp.bank.bcp",
        );
        assert_eq!(out2.direction, PaymentDirection::Outgoing);
    }

    #[test]
    fn ignores_promos_otps_and_untrusted_packages() {
        let promo = classify_payment_notification(
            "Yape Promos",
            "Gana S/ 500 de cashback pide tu crédito Yape hoy",
            "com.bcp.innovacxion.yapeapp",
        );
        assert_eq!(promo.direction, PaymentDirection::Ignored);

        let fake = classify_payment_notification(
            "WhatsApp",
            "Carlos te yapeó S/ 80.00",
            "com.whatsapp",
        );
        assert_eq!(fake.direction, PaymentDirection::Ignored);
        assert_eq!(fake.reason, "PACKAGE_NOT_ALLOWED");
    }
}
