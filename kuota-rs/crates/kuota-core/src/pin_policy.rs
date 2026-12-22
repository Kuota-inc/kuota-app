//! Política de seguridad del PIN de 6 dígitos (espejo exacto de `backend/src/security/crypto.ts`).

const WEAK_PINS: &[&str] = &[
    "123456", "654321", "000000", "111111", "222222", "333333", "444444",
    "555555", "666666", "777777", "888888", "999999", "123123", "112233",
];

fn is_sequential_pin(pin: &str) -> bool {
    let bytes = pin.as_bytes();
    let mut asc = true;
    let mut desc = true;
    for i in 1..bytes.len() {
        let prev = bytes[i - 1] - b'0';
        let curr = bytes[i] - b'0';
        if (prev + 1) % 10 != curr {
            asc = false;
        }
        if (prev + 9) % 10 != curr {
            desc = false;
        }
    }
    asc || desc
}

fn is_date_pin(pin: &str) -> bool {
    let a: u32 = pin[0..2].parse().unwrap_or(0);
    let b: u32 = pin[2..4].parse().unwrap_or(0);
    let c: u32 = pin[4..6].parse().unwrap_or(0);
    let year_first: u32 = pin[0..4].parse().unwrap_or(0);
    let year_last: u32 = pin[2..6].parse().unwrap_or(0);
    if (1..=31).contains(&a) && (1..=12).contains(&b) {
        return true;
    }
    if (1940..=2039).contains(&year_first) && (1..=12).contains(&c) {
        return true;
    }
    if (1..=12).contains(&a) && (1940..=2039).contains(&year_last) {
        return true;
    }
    false
}

/// Devuelve `Some(mensaje)` si el PIN viola las reglas de seguridad de Kuota; `None` si es válido.
pub fn pin_problem(pin: &str, dni: Option<&str>, phone: Option<&str>) -> Option<&'static str> {
    if pin.len() != 6 || !pin.bytes().all(|b| b.is_ascii_digit()) {
        return Some("El PIN de seguridad debe contener exactamente 6 dígitos numéricos.");
    }
    if WEAK_PINS.contains(&pin) || is_sequential_pin(pin) {
        return Some("Por tu seguridad, no uses combinaciones obvias como secuencias (123456, 234567) o números repetidos.");
    }
    if is_date_pin(pin) {
        return Some("Evita usar fechas de nacimiento o años como PIN de seguridad.");
    }
    if let Some(d) = dni {
        let digits: String = d.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() >= 6 && digits.contains(pin) {
            return Some("Tu PIN no puede contener fragmentos de tu DNI.");
        }
    }
    if let Some(p) = phone {
        let digits: String = p.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() >= 6 && digits.contains(pin) {
            return Some("Tu PIN no puede contener fragmentos de tu número celular.");
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_weak_sequential_date_and_pii_pins() {
        assert!(pin_problem("123456", None, None).is_some());
        assert!(pin_problem("890123", None, None).is_some());
        assert!(pin_problem("150895", None, None).is_some()); // DDMMYY
        assert!(pin_problem("748291", Some("74829100"), None).is_some());
        assert!(pin_problem("847295", None, Some("984729512")).is_some());
        assert_eq!(pin_problem("847295", Some("45123890"), Some("999111222")), None);
    }
}
