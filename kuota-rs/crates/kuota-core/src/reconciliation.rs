//! Motor de Conciliación Bancaria en Tiempo Real de Kuota (compartido nativo + WASM).
//! - Parsea vouchers enviados por WhatsApp / OCR (Yape, Plin, BCP, BBVA, Interbank, Scotiabank).
//! - Parsea estados de cuenta CSV bancarios peruanos (coma o punto y coma, BOM UTF-8, `S/`).
//! - Calcula puntaje multicriterio (`0..=100`) y genera material canónico antifraude para huella SHA-256.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedVoucher {
    pub channel: String,
    pub amount_cents: i64,
    pub operation_ref: Option<String>,
    pub security_code: Option<String>,
    pub payer_name: Option<String>,
    pub order_id_hint: Option<String>,
    pub fingerprint_material: String,
    pub confidence: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedBankCsvRow {
    pub bank_name: String,
    pub channel: String,
    pub amount_cents: i64,
    pub operation_ref: Option<String>,
    pub security_code: Option<String>,
    pub payer_name: Option<String>,
    pub description: String,
    pub occurred_at: String,
    pub dedupe_material: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchScoreResult {
    pub score: u8,
    pub matched: bool,
    pub review_required: bool,
    pub reason: String,
}

fn norm_ascii_lower(input: &str) -> String {
    input
        .nfd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>()
        .to_lowercase()
}

pub fn parse_soles_amount(raw: &str) -> Option<i64> {
    let cleaned = raw
        .trim()
        .replace("S/", "")
        .replace("s/", "")
        .replace("PEN", "")
        .replace("pen", "")
        .replace(' ', "");
    if cleaned.is_empty() || cleaned.starts_with('-') {
        return None;
    }
    let normalized = if cleaned.contains(',') && cleaned.contains('.') {
        if cleaned.rfind(',') > cleaned.rfind('.') {
            cleaned.replace('.', "").replace(',', ".")
        } else {
            cleaned.replace(',', "")
        }
    } else if cleaned.contains(',') {
        let after = cleaned.split(',').nth(1).unwrap_or("");
        if after.len() == 2 {
            cleaned.replace(',', ".")
        } else {
            cleaned.replace(',', "")
        }
    } else {
        cleaned
    };
    let val: f64 = normalized.parse().ok()?;
    if !val.is_finite() || val <= 0.0 || val > 5_000_000.0 {
        return None;
    }
    Some((val * 100.0).round() as i64)
}

fn detect_channel(lower: &str) -> &'static str {
    if lower.contains("yape") {
        "YAPE"
    } else if lower.contains("plin") {
        "PLIN"
    } else if lower.contains("interbank") || lower.contains("ibk") {
        "INTERBANK"
    } else if lower.contains("bbva") {
        "BBVA"
    } else if lower.contains("scotiabank") || lower.contains("scotia") {
        "SCOTIABANK"
    } else if lower.contains("bcp") {
        "BCP"
    } else if lower.contains("360") || lower.contains("kuotapay") {
        "360PAY"
    } else {
        "BANK_TRANSFER"
    }
}

/// Parsea texto libre de un voucher de WhatsApp o resultado OCR.
pub fn parse_voucher_text(raw: &str) -> Option<ParsedVoucher> {
    static RE_AMOUNT: OnceLock<Regex> = OnceLock::new();
    static RE_SEC: OnceLock<Regex> = OnceLock::new();
    static RE_OP: OnceLock<Regex> = OnceLock::new();
    static RE_ORD: OnceLock<Regex> = OnceLock::new();
    static RE_PAYER: OnceLock<Regex> = OnceLock::new();

    let re_amount = RE_AMOUNT.get_or_init(|| {
        Regex::new(r"(?i)(?:s/\s*|pen\s*|monto\s*:?\s*s?/?\s*)(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:[.,]\d{1,2})?)")
            .expect("regex voucher amount")
    });
    let re_sec = RE_SEC.get_or_init(|| {
        Regex::new(r"(?i)(?:cod(?:igo)?\.?\s*(?:de\s*)?seguridad|seguridad)\s*(?:es)?\s*:?\s*(\d{3})\b")
            .expect("regex security code")
    });
    let re_op = RE_OP.get_or_init(|| {
        Regex::new(r"(?i)(?:nro\.?\s*(?:de\s*)?operacion|operacion|op\.?|ref\.?)\s*(?:nro\.?|#)?\s*:?\s*([A-Z0-9-]{4,24})")
            .expect("regex op ref")
    });
    let re_ord = RE_ORD.get_or_init(|| {
        Regex::new(r"(?i)\b(ord_[a-z0-9]{6,24}|360P-[0-9]{4,12})\b").expect("regex order hint")
    });
    let re_payer = RE_PAYER.get_or_init(|| {
        Regex::new(r"(?i)(?:de|pagador|titular|enviado por)\s*:\s*([A-Za-zÁÉÍÓÚÑáéíóúñ ]{3,48})")
            .expect("regex payer")
    });

    let lower = norm_ascii_lower(raw);
    let amount_raw = re_amount.captures(raw)?.get(1)?.as_str();
    let amount_cents = parse_soles_amount(amount_raw)?;

    let channel = detect_channel(&lower).to_string();
    let security_code = re_sec
        .captures(&lower)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    let operation_ref = re_op
        .captures(&lower)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_uppercase());
    let order_id_hint = re_ord
        .captures(raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    let payer_name = re_payer
        .captures(raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().trim().to_string())
        .filter(|s| s.len() >= 3);

    let mut confidence: u8 = 45;
    if channel != "BANK_TRANSFER" {
        confidence += 15;
    }
    if operation_ref.is_some() {
        confidence += 20;
    }
    if security_code.is_some() {
        confidence += 15;
    }
    if payer_name.is_some() {
        confidence += 5;
    }

    let ref_key = operation_ref
        .as_deref()
        .or(security_code.as_deref())
        .unwrap_or("NO_REF");
    let fingerprint_material = format!(
        "v1|{}|{}|{}|{}",
        channel,
        amount_cents,
        ref_key,
        norm_ascii_lower(payer_name.as_deref().unwrap_or(""))
    );

    Some(ParsedVoucher {
        channel,
        amount_cents,
        operation_ref,
        security_code,
        payer_name,
        order_id_hint,
        fingerprint_material,
        confidence: confidence.min(100),
    })
}

fn split_csv_line(line: &str, delim: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in line.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c == delim && !in_quotes => {
                out.push(cur.trim().to_string());
                cur.clear();
            }
            c => cur.push(c),
        }
    }
    out.push(cur.trim().to_string());
    out
}

/// Parsea un archivo CSV de estado de cuenta bancario (BCP, BBVA, Interbank, Scotiabank, Yape, Plin).
/// Ignora cargos negativos y filas malformadas.
pub fn parse_bank_statement_csv(csv_text: &str, default_bank: &str) -> Vec<ParsedBankCsvRow> {
    let clean_text = csv_text.trim_start_matches('\u{feff}');
    let mut lines = clean_text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty());
    let Some(header_line) = lines.next() else {
        return vec![];
    };
    let delim = if header_line.matches(';').count() > header_line.matches(',').count() {
        ';'
    } else {
        ','
    };
    let headers: Vec<String> = split_csv_line(header_line, delim)
        .into_iter()
        .map(|h| norm_ascii_lower(&h))
        .collect();

    let find_col = |needles: &[&str]| -> Option<usize> {
        headers
            .iter()
            .position(|h| needles.iter().any(|n| h.contains(n)))
    };

    let idx_date = find_col(&["fecha", "date", "hora"]).unwrap_or(0);
    let idx_desc = find_col(&["descripcion", "concepto", "detalle", "glosa"]).unwrap_or(1);
    let idx_amount = find_col(&["monto", "importe", "abono", "amount", "credito"]).unwrap_or(2);
    let idx_ref = find_col(&["operacion", "ref", "codigo", "numero", "nro"]);
    let idx_payer = find_col(&["pagador", "cliente", "origen", "titular", "nombre"]);

    let bank_upper = default_bank.trim().to_uppercase();
    let mut rows = Vec::new();

    for line in lines {
        let cols = split_csv_line(line, delim);
        let Some(raw_amt) = cols.get(idx_amount) else {
            continue;
        };
        let Some(amount_cents) = parse_soles_amount(raw_amt) else {
            continue;
        };
        let occurred_at = cols
            .get(idx_date)
            .cloned()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "2026-12-22".into());
        let description = cols.get(idx_desc).cloned().unwrap_or_default();
        let operation_ref = idx_ref
            .and_then(|i| cols.get(i))
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty());
        let payer_name = idx_payer
            .and_then(|i| cols.get(i))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let combined_lower = norm_ascii_lower(&format!("{bank_upper} {description}"));
        let channel = if combined_lower.contains("yape") {
            "YAPE".to_string()
        } else if combined_lower.contains("plin") {
            "PLIN".to_string()
        } else if !bank_upper.is_empty() {
            bank_upper.clone()
        } else {
            detect_channel(&combined_lower).to_string()
        };

        let security_code = operation_ref
            .as_deref()
            .and_then(|r| {
                let d: String = r.chars().filter(|c| c.is_ascii_digit()).collect();
                if d.len() == 3 { Some(d) } else { None }
            });

        let dedupe_material = format!(
            "{}|{}|{}|{}|{}",
            bank_upper,
            occurred_at,
            amount_cents,
            operation_ref.as_deref().unwrap_or(""),
            norm_ascii_lower(&description)
        );

        rows.push(ParsedBankCsvRow {
            bank_name: if bank_upper.is_empty() { channel.clone() } else { bank_upper.clone() },
            channel,
            amount_cents,
            operation_ref,
            security_code,
            payer_name,
            description,
            occurred_at,
            dedupe_material,
        });
    }
    rows
}

fn token_overlap(a: &str, b: &str) -> bool {
    let ta: HashSet<String> = norm_ascii_lower(a)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3)
        .map(str::to_string)
        .collect();
    if ta.is_empty() {
        return false;
    }
    let hits = norm_ascii_lower(b)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 3 && ta.contains(*t))
        .count();
    hits >= 1
}

/// Evalúa el puntaje multicriterio (`0..=100`) entre un voucher y un abono real (venta Android o fila bancaria).
pub fn score_reconciliation_match(
    voucher_amount_cents: i64,
    voucher_channel: &str,
    voucher_op_ref: Option<&str>,
    voucher_sec_code: Option<&str>,
    voucher_payer: Option<&str>,
    target_amount_cents: i64,
    target_channel: &str,
    target_op_ref: Option<&str>,
    target_sec_code: Option<&str>,
    target_payer: Option<&str>,
) -> MatchScoreResult {
    if voucher_amount_cents != target_amount_cents {
        return MatchScoreResult {
            score: 0,
            matched: false,
            review_required: false,
            reason: "AMOUNT_MISMATCH".into(),
        };
    }

    let mut score: u8 = 35; // Monto exacto al céntimo
    let mut reasons: Vec<&'static str> = vec!["EXACT_AMOUNT"];

    if let (Some(vo), Some(to)) = (voucher_op_ref, target_op_ref) {
        let v_clean = vo.trim().to_uppercase();
        let t_clean = to.trim().to_uppercase();
        if !v_clean.is_empty() && (v_clean == t_clean || t_clean.ends_with(&v_clean) || v_clean.ends_with(&t_clean)) {
            score = score.saturating_add(45);
            reasons.push("EXACT_OP_REF");
        }
    }

    if let (Some(vs), Some(ts)) = (voucher_sec_code, target_sec_code)
        && vs.trim() == ts.trim()
        && !vs.trim().is_empty()
    {
        score = score.saturating_add(45);
        reasons.push("EXACT_SECURITY_CODE");
    }

    if voucher_channel.eq_ignore_ascii_case(target_channel) {
        score = score.saturating_add(15);
        reasons.push("SAME_CHANNEL");
    }

    if let (Some(vp), Some(tp)) = (voucher_payer, target_payer)
        && token_overlap(vp, tp)
    {
        score = score.saturating_add(15);
        reasons.push("PAYER_MATCH");
    }

    let final_score = score.min(100);
    MatchScoreResult {
        score: final_score,
        matched: final_score >= 75,
        review_required: (50..75).contains(&final_score),
        reason: reasons.join("+"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_whatsapp_yape_voucher_text() {
        let txt = "Hola envío comprobante Yape S/ 129.00 · Código de seguridad: 482 · Pagador: Carlos Mendoza · Orden ord_abc1234";
        let parsed = parse_voucher_text(txt).expect("voucher válido");
        assert_eq!(parsed.channel, "YAPE");
        assert_eq!(parsed.amount_cents, 12900);
        assert_eq!(parsed.security_code.as_deref(), Some("482"));
        assert_eq!(parsed.order_id_hint.as_deref(), Some("ord_abc1234"));
        assert!(parsed.confidence >= 80);
    }

    #[test]
    fn parses_peruvian_bank_csv_ignoring_debits() {
        let csv = "\u{feff}Fecha;Descripcion;Monto;Operacion;Pagador\n2026-12-22;Abono Yape QR;S/ 89.00;OP-778899;Luis Vargas\n2026-12-22;Comision mantenimiento;-12.00;COM-01;BCP\n2026-12-22;Transferencia Plin;49,00;PLIN-9012;Maria Quispe";
        let rows = parse_bank_statement_csv(csv, "BCP");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].amount_cents, 8900);
        assert_eq!(rows[0].channel, "YAPE");
        assert_eq!(rows[0].operation_ref.as_deref(), Some("OP-778899"));
        assert_eq!(rows[1].amount_cents, 4900);
        assert_eq!(rows[1].channel, "PLIN");
    }

    #[test]
    fn scores_reconciliation_with_high_precision() {
        let hit = score_reconciliation_match(
            12900,
            "YAPE",
            None,
            Some("482"),
            Some("Carlos Mendoza"),
            12900,
            "YAPE",
            Some("SEG-482"),
            Some("482"),
            Some("Carlos Mendoza"),
        );
        assert!(hit.matched);
        assert_eq!(hit.score, 100);

        let miss = score_reconciliation_match(
            12900, "YAPE", None, Some("482"), None,
            12800, "YAPE", None, Some("482"), None,
        );
        assert!(!miss.matched);
        assert_eq!(miss.score, 0);
    }
}
