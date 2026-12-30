#![forbid(unsafe_code)]
//! `kuota-crypto` — Primitivas criptográficas 100 % compatibles con `backend/src/security/crypto.ts`:
//! - `encrypt_secret` / `decrypt_secret`: AES-256-GCM en formato `v1:<iv_b64url>:<tag_b64url>:<ct_b64url>`
//!   derivando la clave con `SHA-256("{session_secret}:kuota-secret-v1")`.
//! - `hash_pin` / `verify_pin`: `scrypt$16384$8$1$<salt_b64url>$<hash_b64url>` sobre `HMAC-SHA256(pin_pepper, pin)`.
//! - `hmac_sha256_hex`, `hmac_sha256_b64url`, `sha256_hex`, `safe_equal`, `canonical_json`, `AuditChain`.

use aes_gcm::{
    aead::{AeadInPlace, KeyInit},
    Aes256Gcm, Nonce, Tag,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use scrypt::{scrypt, Params as ScryptParams};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

type HmacSha256 = Hmac<Sha256>;

pub const SCRYPT_N: u32 = 16_384; // log2 = 14
pub const SCRYPT_LOG_N: u8 = 14;
pub const SCRYPT_R: u32 = 8;
pub const SCRYPT_P: u32 = 1;
pub const SCRYPT_KEYLEN: usize = 32;

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("fallo en derivación criptográfica: {0}")]
    Derivation(&'static str),
    #[error("cifrado o autenticación AES-GCM inválida")]
    Aead,
}

pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(&buf)
}

pub fn random_id(prefix: &str, bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    format!("{prefix}_{}", hex::encode(buf))
}

/// Genera un código OTP numérico de 6 dígitos (`100000..=999999`) con `OsRng`,
/// evitando sesgo de módulo y excluyendo el código débil `"123456"`.
pub fn random_otp_6() -> String {
    const RANGE: u32 = 900_000;
    const LIMIT: u32 = u32::MAX - (u32::MAX % RANGE);
    loop {
        let mut buf = [0u8; 4];
        OsRng.fill_bytes(&mut buf);
        let v = u32::from_be_bytes(buf);
        if v >= LIMIT {
            continue;
        }
        let code = 100_000 + (v % RANGE);
        if code == 123_456 {
            continue;
        }
        return format!("{code:06}");
    }
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

pub fn hmac_sha256_bytes(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC acepta cualquier longitud");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

pub fn hmac_sha256_hex(key: &str, data: &[u8]) -> String {
    hex::encode(hmac_sha256_bytes(key.as_bytes(), data))
}

pub fn hmac_sha256_b64url(key: &str, data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(hmac_sha256_bytes(key.as_bytes(), data))
}

/// Comparación en tiempo constante (equivalente a `crypto.timingSafeEqual`).
pub fn safe_equal(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

/// Cifra secretos en reposo con AES-256-GCM en el formato exacto `v1:iv:tag:ct` de Kuota Node.js.
pub fn encrypt_secret(session_secret: &str, plaintext: &str) -> Result<String, CryptoError> {
    let key = sha256_bytes(format!("{session_secret}:kuota-secret-v1").as_bytes());
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| CryptoError::Aead)?;
    let mut iv = [0u8; 12];
    OsRng.fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);
    let mut buffer = plaintext.as_bytes().to_vec();
    let tag = cipher
        .encrypt_in_place_detached(nonce, b"", &mut buffer)
        .map_err(|_| CryptoError::Aead)?;
    Ok(format!(
        "v1:{}:{}:{}",
        URL_SAFE_NO_PAD.encode(iv),
        URL_SAFE_NO_PAD.encode(tag.as_slice()),
        URL_SAFE_NO_PAD.encode(&buffer)
    ))
}

/// Descifra un secreto guardado por Node.js `encryptSecret` o Rust `encrypt_secret`.
pub fn decrypt_secret(session_secret: &str, stored: &str) -> Option<String> {
    if !stored.starts_with("v1:") {
        return None;
    }
    let parts: Vec<&str> = stored.split(':').collect();
    if parts.len() != 4 {
        return None;
    }
    let iv = URL_SAFE_NO_PAD.decode(parts[1]).ok()?;
    let tag_bytes = URL_SAFE_NO_PAD.decode(parts[2]).ok()?;
    let mut ct = URL_SAFE_NO_PAD.decode(parts[3]).ok()?;
    if iv.len() != 12 || tag_bytes.len() != 16 {
        return None;
    }
    let key = sha256_bytes(format!("{session_secret}:kuota-secret-v1").as_bytes());
    let cipher = Aes256Gcm::new_from_slice(&key).ok()?;
    let nonce = Nonce::from_slice(&iv);
    let tag = Tag::from_slice(&tag_bytes);
    cipher.decrypt_in_place_detached(nonce, b"", &mut ct, tag).ok()?;
    String::from_utf8(ct).ok()
}

/// Hash de PIN de 6 dígitos compatible 1:1 con `backend/src/security/crypto.ts::hashPin`.
pub fn hash_pin(pin_pepper: &str, pin: &str) -> Result<String, CryptoError> {
    let peppered = hmac_sha256_bytes(pin_pepper.as_bytes(), pin.as_bytes());
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let params = ScryptParams::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN)
        .map_err(|_| CryptoError::Derivation("parámetros scrypt inválidos"))?;
    let mut out = [0u8; SCRYPT_KEYLEN];
    scrypt(&peppered, &salt, &params, &mut out)
        .map_err(|_| CryptoError::Derivation("error ejecutando scrypt"))?;
    Ok(format!(
        "scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${}${}",
        URL_SAFE_NO_PAD.encode(salt),
        URL_SAFE_NO_PAD.encode(out)
    ))
}

/// Verifica un PIN contra cualquier hash `scrypt$N$r$p$salt$hash` generado en Node.js o Rust.
pub fn verify_pin(pin_pepper: &str, pin: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 6 || parts[0] != "scrypt" {
        return false;
    }
    let Ok(n) = parts[1].parse::<u32>() else { return false };
    let Ok(r) = parts[2].parse::<u32>() else { return false };
    let Ok(p) = parts[3].parse::<u32>() else { return false };
    if n == 0 || !n.is_power_of_two() {
        return false;
    }
    let log_n = n.trailing_zeros() as u8;
    let Ok(salt) = URL_SAFE_NO_PAD.decode(parts[4]) else { return false };
    let Ok(expected) = URL_SAFE_NO_PAD.decode(parts[5]) else { return false };
    if expected.is_empty() || expected.len() > 64 {
        return false;
    }
    let Ok(params) = ScryptParams::new(log_n, r, p, expected.len()) else {
        return false;
    };
    let peppered = hmac_sha256_bytes(pin_pepper.as_bytes(), pin.as_bytes());
    let mut actual = vec![0u8; expected.len()];
    if scrypt(&peppered, &salt, &params, &mut actual).is_err() {
        return false;
    }
    bool::from(actual.ct_eq(&expected))
}

/// JSON canónico con claves ordenadas alfabéticamente (equivalente a `canonicalJson`).
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => if *b { "true".into() } else { "false".into() },
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into()),
        Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            let items: Vec<String> = entries
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap_or_default(),
                        canonical_json(v)
                    )
                })
                .collect();
            format!("{{{}}}", items.join(","))
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub seq: u64,
    pub actor_type: String,
    pub actor_id: String,
    pub action: String,
    pub target: String,
    pub ts: String,
    pub prev_mac: String,
    pub mac: String,
}

/// Bitácora encadenada con HMAC-SHA256 verificable (detecta cualquier alteración histórica).
#[derive(Debug, Default)]
pub struct AuditChain {
    entries: Vec<AuditEntry>,
}

impl AuditChain {
    pub fn append(
        &mut self,
        audit_secret: &str,
        actor_type: impl Into<String>,
        actor_id: impl Into<String>,
        action: impl Into<String>,
        target: impl Into<String>,
        ts: impl Into<String>,
    ) -> AuditEntry {
        let seq = (self.entries.len() as u64) + 1;
        let prev_mac = self
            .entries
            .last()
            .map(|e| e.mac.clone())
            .unwrap_or_else(|| "GENESIS".into());
        let actor_type = actor_type.into();
        let actor_id = actor_id.into();
        let action = action.into();
        let target = target.into();
        let ts = ts.into();
        let payload = format!("{seq}|{actor_type}|{actor_id}|{action}|{target}|{ts}|{prev_mac}");
        let mac = hmac_sha256_hex(audit_secret, payload.as_bytes());
        let entry = AuditEntry {
            seq,
            actor_type,
            actor_id,
            action,
            target,
            ts,
            prev_mac,
            mac,
        };
        self.entries.push(entry.clone());
        entry
    }

    pub fn verify(&self, audit_secret: &str) -> bool {
        let mut expected_prev = "GENESIS".to_string();
        for (idx, e) in self.entries.iter().enumerate() {
            let expected_seq = (idx as u64) + 1;
            if e.seq != expected_seq || e.prev_mac != expected_prev {
                return false;
            }
            let payload = format!(
                "{}|{}|{}|{}|{}|{}|{}",
                e.seq, e.actor_type, e.actor_id, e.action, e.target, e.ts, e.prev_mac
            );
            let mac = hmac_sha256_hex(audit_secret, payload.as_bytes());
            if !safe_equal(&mac, &e.mac) {
                return false;
            }
            expected_prev = e.mac.clone();
        }
        true
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_gcm_roundtrip_and_tamper_detection() {
        let secret = "kuota-dev-session-secret-0123456789";
        let ct = encrypt_secret(secret, "EAAGm0PX4ZCps...").unwrap();
        assert!(ct.starts_with("v1:"));
        assert_eq!(decrypt_secret(secret, &ct).as_deref(), Some("EAAGm0PX4ZCps..."));
        assert_eq!(decrypt_secret("wrong-secret", &ct), None);
        let tampered = format!("{ct}x");
        assert_eq!(decrypt_secret(secret, &tampered), None);
    }

    #[test]
    fn scrypt_pin_hash_and_verify() {
        let pepper = "kuota-pin-pepper-dev";
        let stored = hash_pin(pepper, "847295").unwrap();
        assert!(stored.starts_with("scrypt$16384$8$1$"));
        assert!(verify_pin(pepper, "847295", &stored));
        assert!(!verify_pin(pepper, "847296", &stored));
        assert!(!verify_pin("other-pepper", "847295", &stored));
    }

    #[test]
    fn verifies_exact_nodejs_crypto_ts_vectors() {
        // Vectores reales generados con Node.js crypto (algoritmo exacto de backend/src/security/crypto.ts)
        let node_enc = "v1:AQIDBAUGBwgJCgsM:F2pFqNnVVDNPgKRWMIRH4w:DHlQm2fw0VelnHrpwZXkwLI3PG6ipnM";
        assert_eq!(
            decrypt_secret("kuota-interop-secret-2026", node_enc).as_deref(),
            Some("token-ose-nubefact-peru")
        );

        let node_pin = "scrypt$16384$8$1$ABEiM0RVZneImaq7zN3u_w$NRAq_srKhoetMjwezYqo1EMK_LZQf05JMbzv4MWtM1I";
        assert!(verify_pin("kuota-interop-pepper-2026", "847295", node_pin));
        assert!(!verify_pin("kuota-interop-pepper-2026", "847296", node_pin));
    }

    #[test]
    fn canonical_json_and_audit_chain_verify() {
        let v = serde_json::json!({"b": 2, "a": {"z": true, "m": 1}});
        assert_eq!(canonical_json(&v), r#"{"a":{"m":1,"z":true},"b":2}"#);

        let mut chain = AuditChain::default();
        chain.append("audit-key", "MERCHANT", "mer_1", "SALE_VALIDATED", "sale_1", "2026-12-22T08:00:00Z");
        chain.append("audit-key", "BUYER", "buy_1", "ORDER_CREATED", "ord_1", "2026-12-22T08:01:00Z");
        assert!(chain.verify("audit-key"));
        assert!(!chain.verify("wrong-key"));
    }

    #[test]
    fn random_otp_6_is_6_digits_and_never_123456() {
        for _ in 0..200 {
            let code = random_otp_6();
            assert_eq!(code.len(), 6);
            assert!(code.chars().all(|c| c.is_ascii_digit()));
            assert_ne!(code, "123456");
            assert!(code.parse::<u32>().unwrap() >= 100_000);
        }
    }
}
