//! Validadores oficiales peruanos: Celular (+51 9XXXXXXXX), DNI (8 dígitos), RUC SUNAT (módulo 11),
//! CCI bancario (20 dígitos + coincidencia de banco) y GS1 GTIN Mod-10 (anti-RUC para Kuota Lens).

use serde::{Deserialize, Serialize};

pub const PERU_BANKS: &[(&str, &str)] = &[
    ("002", "BCP"),
    ("003", "Interbank"),
    ("009", "Scotiabank"),
    ("011", "BBVA"),
    ("018", "Banco de la Nación"),
    ("038", "BanBif"),
];

/// Normaliza un celular peruano a 9 dígitos (`9XXXXXXXX`).
pub fn normalize_pe_phone(raw: &str) -> Option<String> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    let d9 = if digits.len() == 11 && digits.starts_with("51") {
        &digits[2..]
    } else {
        digits.as_str()
    };
    if d9.len() == 9 && d9.starts_with('9') {
        Some(d9.to_string())
    } else {
        None
    }
}

pub fn validate_dni(raw: &str) -> bool {
    let s = raw.trim();
    s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit())
}

/// Valida RUC peruano de 11 dígitos (prefijo 10/15/17/20 + dígito verificador SUNAT módulo 11).
pub fn validate_ruc(raw: &str) -> bool {
    let s = raw.trim();
    if s.len() != 11 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let prefix = &s[..2];
    if !matches!(prefix, "10" | "15" | "17" | "20") {
        return false;
    }
    let weights = [5u32, 4, 3, 2, 7, 6, 5, 4, 3, 2];
    let bytes = s.as_bytes();
    let sum: u32 = weights
        .iter()
        .enumerate()
        .map(|(i, &w)| ((bytes[i] - b'0') as u32) * w)
        .sum();
    let rem = 11 - (sum % 11);
    let check = match rem {
        10 => 0,
        11 => 1,
        v => v,
    };
    check == (bytes[10] - b'0') as u32
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CciValidation {
    pub ok: bool,
    pub cci: Option<String>,
    pub bank: Option<String>,
    pub code: Option<String>,
    pub message: Option<String>,
}

pub fn check_cci(raw_cci: &str, raw_bank: &str) -> CciValidation {
    let cci: String = raw_cci
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if cci.len() != 20 || !cci.bytes().all(|b| b.is_ascii_digit()) {
        return CciValidation {
            ok: false,
            cci: None,
            bank: None,
            code: Some("CCI_INVALID".into()),
            message: Some("El CCI tiene 20 dígitos. Cópialo de tu banca por internet.".into()),
        };
    }
    if cci.bytes().all(|b| b == cci.as_bytes()[0]) {
        return CciValidation {
            ok: false,
            cci: None,
            bank: None,
            code: Some("CCI_INVALID".into()),
            message: Some("Ese CCI no es válido. Revísalo en tu banca por internet.".into()),
        };
    }
    let bank = raw_bank.trim();
    let expected_code = PERU_BANKS
        .iter()
        .find(|(_, name)| name.eq_ignore_ascii_case(bank))
        .map(|(code, _)| *code);
    let prefix = &cci[..3];
    let prefix_bank = PERU_BANKS
        .iter()
        .find(|(code, _)| *code == prefix)
        .map(|(_, name)| *name);

    if let Some(exp) = expected_code
        && prefix != exp
    {
        let hint = prefix_bank
            .map(|b| format!(" (parece de {b})"))
            .unwrap_or_default();
        return CciValidation {
            ok: false,
            cci: None,
            bank: None,
            code: Some("CCI_BANK_MISMATCH".into()),
            message: Some(format!(
                "Ese CCI no es de {bank}{hint}. Revisa el banco o el número."
            )),
        };
    }
    let resolved_bank = expected_code
        .map(|_| bank.to_string())
        .or_else(|| prefix_bank.map(|s| s.to_string()))
        .unwrap_or_else(|| {
            if bank.is_empty() {
                "Otro banco".into()
            } else {
                bank.to_string()
            }
        });
    CciValidation {
        ok: true,
        cci: Some(cci),
        bank: Some(resolved_bank),
        code: None,
        message: None,
    }
}

/// Valida código de barras comercial GS1 (EAN-8, UPC-A 12, EAN-13, GTIN-14) con dígito Mod-10
/// rechazando RUCs de 11 dígitos y celulares de 9 dígitos (Kuota Lens v2).
pub fn validate_gs1_gtin(raw: &str) -> bool {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if !matches!(digits.len(), 8 | 12 | 13 | 14) {
        return false;
    }
    let bytes = digits.as_bytes();
    let check = (bytes[bytes.len() - 1] - b'0') as u32;
    let payload = &bytes[..bytes.len() - 1];
    let sum: u32 = payload
        .iter()
        .rev()
        .enumerate()
        .map(|(i, &b)| {
            let d = (b - b'0') as u32;
            if i % 2 == 0 { d * 3 } else { d }
        })
        .sum();
    let expected = (10 - (sum % 10)) % 10;
    expected == check
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_peru_phone_and_ruc() {
        assert_eq!(normalize_pe_phone("+51 987-654-321").as_deref(), Some("987654321"));
        assert_eq!(normalize_pe_phone("912345678").as_deref(), Some("912345678"));
        assert_eq!(normalize_pe_phone("123456789"), None);
        // RUC SUNAT oficial de prueba (SUNAT: 20131312955)
        assert!(validate_ruc("20131312955"));
        assert!(!validate_ruc("20131312956"));
        assert!(!validate_ruc("99131312955"));
    }

    #[test]
    fn validates_cci_and_bank_match() {
        let ok = check_cci("002-19100123456789012", "BCP");
        assert!(ok.ok);
        assert_eq!(ok.bank.as_deref(), Some("BCP"));

        let bad = check_cci("00319100123456789012", "BCP");
        assert!(!bad.ok);
        assert_eq!(bad.code.as_deref(), Some("CCI_BANK_MISMATCH"));
    }

    #[test]
    fn validates_gs1_gtin_and_rejects_ruc() {
        assert!(validate_gs1_gtin("7750182002455")); // EAN-13 Perú (prefijo 775, Mod-10 = 5)
        assert!(!validate_gs1_gtin("20131312955")); // RUC 11 dígitos -> rechazado
        assert!(!validate_gs1_gtin("987654321")); // Teléfono 9 dígitos -> rechazado
        assert!(!validate_gs1_gtin("7750182002454")); // Check digit corrupto
    }
}
