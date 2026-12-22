//! Motor determinista GS1 Global Standard para Kuota Lens IA (compartido nativo + WASM).
//! - Valida EAN-8, UPC-A (12), EAN-13 y GTIN-14 con dígito de control Mod-10.
//! - Rechaza RUCs SUNAT (11 dígitos) y celulares peruanos (9 dígitos).
//! - Identifica prefijo de país GS1 (775 = Perú) y construye el URI oficial GS1 Digital Link.
//! - Detecta duplicados respetando presentación/peso/volumen (ej. 400 g ≠ 170 g).

use crate::identity::validate_gs1_gtin;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Gs1GtinInfo {
    pub gtin: String,
    pub gtin14: String,
    pub format: String,
    pub origin: String,
    pub is_peru: bool,
    pub digital_link_uri: String,
}

fn gs1_origin_for_gtin14(gtin14: &str) -> (&'static str, bool) {
    // En GTIN-14, los dígitos [1..4] corresponden al prefijo GS1 de EAN-13
    let prefix: u16 = gtin14.get(1..4).and_then(|s| s.parse().ok()).unwrap_or(999);
    match prefix {
        775 => ("Perú (GS1 775)", true),
        770..=771 => ("Colombia", false),
        773 => ("Uruguay", false),
        777 => ("Bolivia", false),
        779 => ("Argentina", false),
        780 => ("Chile", false),
        784 => ("Paraguay", false),
        786 => ("Ecuador", false),
        789..=790 => ("Brasil", false),
        750 => ("México", false),
        759 => ("Venezuela", false),
        0..=139 => ("Estados Unidos / Canadá", false),
        300..=379 => ("Francia", false),
        400..=440 => ("Alemania", false),
        450..=459 | 490..=499 => ("Japón", false),
        500..=509 => ("Reino Unido", false),
        690..=699 => ("China", false),
        800..=839 => ("Italia", false),
        840..=849 => ("España", false),
        880 => ("Corea del Sur", false),
        _ => ("GS1 Internacional", false),
    }
}

/// Inspecciona y normaliza un código de barras GS1 válido.
pub fn inspect_gs1_gtin(raw: &str) -> Option<Gs1GtinInfo> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if !validate_gs1_gtin(&digits) {
        return None;
    }
    let format = match digits.len() {
        8 => "EAN-8",
        12 => "UPC-A",
        13 => "EAN-13",
        14 => "GTIN-14",
        _ => return None,
    };
    let gtin14 = format!("{digits:0>14}");
    let (origin, is_peru) = gs1_origin_for_gtin14(&gtin14);
    let digital_link_uri = format!("https://id.gs1.org/01/{gtin14}");
    Some(Gs1GtinInfo {
        gtin: digits,
        gtin14,
        format: format.into(),
        origin: origin.into(),
        is_peru,
        digital_link_uri,
    })
}

/// Extrae el primer código GS1 válido de un texto libre o lectura OCR, ignorando RUCs y celulares.
pub fn extract_gtin_from_text(text: &str) -> Option<Gs1GtinInfo> {
    static RE_DIGITS: OnceLock<Regex> = OnceLock::new();
    let re = RE_DIGITS.get_or_init(|| Regex::new(r"\b(\d{8}|\d{12,14})\b").expect("regex GTIN"));
    for caps in re.captures_iter(text) {
        if let Some(m) = caps.get(1)
            && let Some(info) = inspect_gs1_gtin(m.as_str())
        {
            return Some(info);
        }
    }
    None
}

fn strip_accents_lower(s: &str) -> String {
    s.nfd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect::<String>()
        .to_lowercase()
}

fn presentation_regex() -> &'static Regex {
    static RE_PRES: OnceLock<Regex> = OnceLock::new();
    RE_PRES.get_or_init(|| {
        Regex::new(
            r"(?i)\b(\d+(?:[.,]\d+)?)\s*(kg|g|gr|mg|ml|l|lt|oz|und|u|unid|pack|pzas?)\b|\btalla\s*([xsml]{1,3}|\d{2})\b",
        )
        .expect("regex presentación")
    })
}

/// Extrae token de presentación/peso/volumen (ej. `400g`, `1l`, `500ml`, `6pack`, `talla:m`).
pub fn extract_presentation_token(text: &str) -> Option<String> {
    let re = presentation_regex();
    let clean = strip_accents_lower(text);
    let caps = re.captures(&clean)?;
    if let (Some(num), Some(unit)) = (caps.get(1), caps.get(2)) {
        let u = match unit.as_str() {
            "gr" => "g",
            "lt" => "l",
            "u" | "unid" => "und",
            other => other,
        };
        return Some(format!("{}{}", num.as_str().replace(',', "."), u));
    }
    caps.get(3).map(|t| format!("talla:{}", t.as_str()))
}

/// Genera una clave canónica de producto sensible a presentación (evita colisiones 400 g vs 170 g).
pub fn normalize_product_key(name: &str, presentation: Option<&str>) -> String {
    let clean = strip_accents_lower(name);
    let pres = presentation
        .and_then(extract_presentation_token)
        .or_else(|| extract_presentation_token(name))
        .unwrap_or_default();
    let base_without_pres = presentation_regex().replace_all(&clean, " ");
    let tokens: Vec<String> = base_without_pres
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.len() >= 2)
        .map(str::to_string)
        .collect();
    if pres.is_empty() {
        tokens.join("_")
    } else {
        format!("{}::{}", tokens.join("_"), pres)
    }
}

/// Determina si dos productos son duplicados comerciales exactos considerando su presentación.
pub fn is_duplicate_product(
    a_name: &str,
    a_pres: Option<&str>,
    b_name: &str,
    b_pres: Option<&str>,
) -> bool {
    let pa = a_pres
        .and_then(extract_presentation_token)
        .or_else(|| extract_presentation_token(a_name));
    let pb = b_pres
        .and_then(extract_presentation_token)
        .or_else(|| extract_presentation_token(b_name));
    if pa.is_some() && pb.is_some() && pa != pb {
        return false;
    }
    normalize_product_key(a_name, a_pres) == normalize_product_key(b_name, b_pres)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspects_peru_and_international_gtins() {
        let pe = inspect_gs1_gtin("7750182002455").expect("EAN-13 Perú válido");
        assert_eq!(pe.format, "EAN-13");
        assert!(pe.is_peru);
        assert_eq!(pe.origin, "Perú (GS1 775)");
        assert_eq!(pe.gtin14, "07750182002455");
        assert_eq!(pe.digital_link_uri, "https://id.gs1.org/01/07750182002455");

        assert!(inspect_gs1_gtin("20131312955").is_none()); // RUC rechazado
        assert!(inspect_gs1_gtin("987654321").is_none()); // Celular rechazado
    }

    #[test]
    fn extracts_gtin_from_ocr_caption() {
        let ocr = "RUC 20100190797 · Leche Gloria Azul 400g · EAN 7750182002455 · Tel 999111222";
        let found = extract_gtin_from_text(ocr).expect("debe extraer EAN-13 ignorando RUC/tel");
        assert_eq!(found.gtin, "7750182002455");
        assert!(found.is_peru);
    }

    #[test]
    fn presentation_aware_duplicate_guard() {
        assert!(!is_duplicate_product(
            "Leche Evaporada Gloria Azul 400 g",
            None,
            "Leche Evaporada Gloria Azul 170 g",
            None
        ));
        assert!(is_duplicate_product(
            "Leche Evaporada Gloria Azul 400 gr",
            None,
            "Leche Evaporada Gloria Azul 400 g",
            None
        ));
    }
}
