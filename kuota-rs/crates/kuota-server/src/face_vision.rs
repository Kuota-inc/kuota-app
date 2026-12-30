//! Cliente 100 % Rust (`#![forbid(unsafe_code)]`) para el servicio independiente Kuota Face Vision.
//!
//! Mismo contrato exacto que `face-vision/app/main.py` y `backend/src/integrations/faceVision.ts`:
//! - Autenticación HMAC-SHA256 sobre `{timestamp}.{canonical_json(body)}` con `kuota_crypto`.
//! - Idempotency-Key por solicitud.
//! - Timeout 10 s; máximo 1 reintento solo en error de red o HTTP 5xx (nunca en 4xx).
//! - Validación de tamaño (<= 2.6 MB) y magic bytes reales (JPEG/PNG/WebP) en RAM.
//! - Topes diarios por comercio (24 h) y globales (día UTC) -> HTTP 429.
//! - Política de tres bandas (`MATCH` / `GRAY_ZONE` / `NO_MATCH`) separada de la distancia.
//! - Cero imágenes persistidas en memoria durable, disco, BD ni bitácora.

use crate::db;
use crate::state::AppState;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::{Duration, Utc};
use kuota_core::domain::FaceSecondOpinionRecord;
use kuota_crypto::{canonical_json, hmac_sha256_hex, random_id, sha256_hex};
use serde_json::{json, Value};

pub const MAX_IMAGE_BYTES: usize = 2_600_000;
pub const MIN_IMAGE_BYTES: usize = 32;

#[derive(Debug, Clone)]
pub struct FaceError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

/// Detecta formato real por magic bytes (ignora extensión y Content-Type).
pub fn detect_image_magic(raw: &[u8]) -> Option<&'static str> {
    if raw.len() < 16 {
        return None;
    }
    if raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF {
        return Some("image/jpeg");
    }
    if raw[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if &raw[0..4] == b"RIFF" && &raw[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Valida y decodifica imagen base64 en RAM (<= 2.6 MB, JPEG/PNG/WebP por magic bytes).
pub fn decode_base64_image(raw_input: &str) -> Result<(Vec<u8>, &'static str, String), FaceError> {
    let trimmed = raw_input.trim();
    let without_prefix = trimmed
        .split_once("base64,")
        .map(|(_, b)| b)
        .unwrap_or(trimmed);
    let cleaned: String = without_prefix.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return Err(FaceError {
            status: 422,
            code: "UNSUPPORTED_FORMAT",
            message: "Imagen base64 vacía o inválida.".into(),
        });
    }
    let bytes = B64.decode(cleaned.as_bytes()).map_err(|_| FaceError {
        status: 422,
        code: "UNSUPPORTED_FORMAT",
        message: "Imagen base64 inválida.".into(),
    })?;
    if bytes.len() < MIN_IMAGE_BYTES {
        return Err(FaceError {
            status: 422,
            code: "UNSUPPORTED_FORMAT",
            message: "Imagen demasiado pequeña.".into(),
        });
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(FaceError {
            status: 413,
            code: "IMAGE_TOO_LARGE",
            message: "La imagen excede el tamaño máximo permitido (2.5 MB).".into(),
        });
    }
    let mime = detect_image_magic(&bytes).ok_or_else(|| FaceError {
        status: 422,
        code: "UNSUPPORTED_FORMAT",
        message: "Formato no permitido (solo JPEG, PNG o WebP verificados por magic bytes).".into(),
    })?;
    let sha = sha256_hex(&bytes);
    Ok((bytes, mime, sha))
}

/// Firma HMAC-SHA256 sobre `{timestamp}.{canonical_json(payload)}`, idéntica a Python y Node.
pub fn sign_payload(secret: &str, timestamp_secs: i64, payload: &Value) -> String {
    let msg = format!("{timestamp_secs}.{}", canonical_json(payload));
    hmac_sha256_hex(secret, msg.as_bytes())
}

/// Política explícita de tres bandas separada del valor numérico de distancia.
pub fn classify_policy(
    raw_decision: &str,
    distance: Option<f64>,
    threshold_auto: f64,
    threshold_reject: f64,
) -> String {
    match raw_decision {
        "NO_FACE" | "MULTIPLE_FACES" | "INCONCLUSIVE" | "FACE_UNAVAILABLE" => {
            raw_decision.to_string()
        }
        _ => match distance {
            Some(d) if d.is_finite() && d >= 0.0 => {
                if d <= threshold_auto {
                    "MATCH".into()
                } else if d >= threshold_reject {
                    "NO_MATCH".into()
                } else {
                    "GRAY_ZONE".into()
                }
            }
            _ => "INCONCLUSIVE".into(),
        },
    }
}

/// Aplica la política de segunda opinión al veredicto de Didit:
/// - `off` / `shadow`: jamás altera `didit_status`.
/// - `enforce`: solo escala `APPROVED` -> `IN_REVIEW` ante `NO_MATCH` (`FACE_MISMATCH_SECOND_OPINION`)
///   o `GRAY_ZONE` (`FACE_GRAY_ZONE_REVIEW`); nunca aprueba sola ni bloquea si `FACE_UNAVAILABLE`.
pub fn apply_second_opinion(
    didit_status: &str,
    didit_reason: Option<String>,
    second_opinion: Option<&FaceSecondOpinionRecord>,
    active_mode: &str,
) -> (String, Option<String>) {
    if active_mode != "enforce" || didit_status != "APPROVED" {
        return (didit_status.to_string(), didit_reason);
    }
    let Some(so) = second_opinion else {
        return (didit_status.to_string(), didit_reason);
    };
    match so.decision.as_str() {
        "NO_MATCH" => ("IN_REVIEW".into(), Some("FACE_MISMATCH_SECOND_OPINION".into())),
        "GRAY_ZONE" => ("IN_REVIEW".into(), Some("FACE_GRAY_ZONE_REVIEW".into())),
        _ => (didit_status.to_string(), didit_reason),
    }
}

/// Evalúa verificación facial 1:1 en memoria y registra solo evidencia técnica (cero imágenes).
pub async fn evaluate_face_match(
    state: &AppState,
    merchant_id: &str,
    kyc_request_id: Option<&str>,
    document_b64: &str,
    selfie_b64: &str,
    reference: &str,
) -> Result<Option<FaceSecondOpinionRecord>, FaceError> {
    if !state.config.face_match_enabled || state.config.face_match_mode == "off" {
        return Ok(None);
    }

    let (doc_bytes, _, doc_sha) = decode_base64_image(document_b64)?;
    let (selfie_bytes, _, selfie_sha) = decode_base64_image(selfie_b64)?;

    // Topes por comercio (24 h) y globales (día UTC) -> 429
    {
        let now = Utc::now();
        let since_24h = now - Duration::hours(24);
        let today_utc = now.date_naive();
        let mut st = state.store.write().await;
        let merchant_count = st
            .face_usage_log
            .iter()
            .filter(|(mk, ts)| mk == merchant_id && *ts >= since_24h)
            .count();
        if merchant_count >= state.config.face_per_merchant_daily_cap {
            return Err(FaceError {
                status: 429,
                code: "FACE_MERCHANT_CAP_EXCEEDED",
                message: "Alcanzaste el límite diario de verificaciones faciales. Inténtalo mañana.".into(),
            });
        }
        let global_count = st
            .face_usage_log
            .iter()
            .filter(|(_, ts)| ts.date_naive() == today_utc)
            .count();
        if global_count >= state.config.face_global_daily_cap {
            return Err(FaceError {
                status: 429,
                code: "FACE_GLOBAL_CAP_EXCEEDED",
                message: "Capacidad diaria de verificaciones faciales agotada. Inténtalo mañana.".into(),
            });
        }
        st.face_usage_log.push((merchant_id.to_string(), now));
    }

    let verification_id = random_id("fv", 8);
    let now_iso = Utc::now().to_rfc3339();
    let ref_type = if reference == "RENIEC_PHOTO" {
        "RENIEC_PHOTO"
    } else {
        "DNI_CARD"
    };

    let (Some(url_base), Some(secret)) = (
        state.config.face_vision_url.as_deref(),
        state.config.face_vision_hmac_secret.as_deref(),
    ) else {
        let rec = build_unavailable(&verification_id, state, "FACE_UNAVAILABLE", &now_iso);
        store_record(state, merchant_id, kyc_request_id, ref_type, &rec, &doc_sha, &selfie_sha, None, None, None).await;
        return Ok(Some(rec));
    };

    let payload = json!({
        "request_id": verification_id,
        "document_image": B64.encode(&doc_bytes),
        "selfie_image": B64.encode(&selfie_bytes),
        "reference": ref_type,
        "model": state.config.face_match_model,
        "detector": state.config.face_match_detector
    });
    // Liberar buffers crudos inmediatamente después de construir el sobre JSON.
    drop(doc_bytes);
    drop(selfie_bytes);

    let endpoint = format!("{}/v1/face/verify", url_base.trim_end_matches('/'));
    let idem_key = format!(
        "{}:{}:{}",
        kyc_request_id.unwrap_or(&verification_id),
        &doc_sha[..12],
        &selfie_sha[..12]
    );

    let mut last_err_code = "FACE_UNAVAILABLE".to_string();
    for attempt in 1..=2 {
        let ts = Utc::now().timestamp();
        let sig = sign_payload(secret, ts, &payload);
        let resp_res = state
            .http
            .post(&endpoint)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .header("X-Timestamp", ts.to_string())
            .header("X-Signature-V2", sig)
            .header("Idempotency-Key", &idem_key)
            .json(&payload)
            .send()
            .await;

        match resp_res {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(v) = resp.json::<Value>().await {
                    let raw_dec = v["decision"].as_str().unwrap_or("INCONCLUSIVE");
                    let dist = v["distance"].as_f64();
                    let decision = classify_policy(
                        raw_dec,
                        dist,
                        state.config.face_auto_threshold,
                        state.config.face_reject_threshold,
                    );
                    let rec = FaceSecondOpinionRecord {
                        verification_id: verification_id.clone(),
                        mode: state.config.face_match_mode.clone(),
                        decision,
                        distance: dist,
                        threshold_auto: state.config.face_auto_threshold,
                        threshold_reject: state.config.face_reject_threshold,
                        model: v["model"]
                            .as_str()
                            .unwrap_or(&state.config.face_match_model)
                            .to_string(),
                        detector: v["detector"]
                            .as_str()
                            .unwrap_or(&state.config.face_match_detector)
                            .to_string(),
                        metric: v["metric"].as_str().unwrap_or("cosine").to_string(),
                        service_version: v["service_version"]
                            .as_str()
                            .unwrap_or("unknown")
                            .to_string(),
                        error_code: v["error_code"].as_str().map(str::to_string),
                        evaluated_at: now_iso.clone(),
                    };
                    let anti_spoof_json = v.get("anti_spoof").filter(|x| !x.is_null()).map(|x| x.to_string());
                    let faces_json = v.get("faces").filter(|x| !x.is_null()).map(|x| x.to_string());
                    let elapsed_ms = v["elapsed_ms"].as_i64().map(|n| n as i32);
                    store_record(
                        state,
                        merchant_id,
                        kyc_request_id,
                        ref_type,
                        &rec,
                        &doc_sha,
                        &selfie_sha,
                        anti_spoof_json.as_deref(),
                        faces_json.as_deref(),
                        elapsed_ms,
                    )
                    .await;
                    return Ok(Some(rec));
                }
                last_err_code = "INVALID_RESPONSE".into();
            }
            Ok(resp) => {
                let code = resp.status().as_u16();
                if code == 413 || code == 422 {
                    return Err(FaceError {
                        status: code,
                        code: if code == 413 { "IMAGE_TOO_LARGE" } else { "UNSUPPORTED_FORMAT" },
                        message: "No pudimos validar el formato o tamaño de la imagen facial.".into(),
                    });
                }
                last_err_code = format!("HTTP_{code}");
                if code < 500 || attempt == 2 {
                    break;
                }
            }
            Err(err) => {
                last_err_code = if err.is_timeout() {
                    "TIMEOUT".into()
                } else {
                    "NETWORK_ERROR".into()
                };
                if attempt == 2 {
                    break;
                }
            }
        }
    }

    let rec = build_unavailable(&verification_id, state, &last_err_code, &now_iso);
    store_record(state, merchant_id, kyc_request_id, ref_type, &rec, &doc_sha, &selfie_sha, None, None, None).await;
    Ok(Some(rec))
}

fn build_unavailable(
    verification_id: &str,
    state: &AppState,
    err_code: &str,
    now_iso: &str,
) -> FaceSecondOpinionRecord {
    FaceSecondOpinionRecord {
        verification_id: verification_id.to_string(),
        mode: state.config.face_match_mode.clone(),
        decision: "FACE_UNAVAILABLE".into(),
        distance: None,
        threshold_auto: state.config.face_auto_threshold,
        threshold_reject: state.config.face_reject_threshold,
        model: state.config.face_match_model.clone(),
        detector: state.config.face_match_detector.clone(),
        metric: "cosine".into(),
        service_version: "unavailable".into(),
        error_code: Some(err_code.to_string()),
        evaluated_at: now_iso.to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn store_record(
    state: &AppState,
    merchant_id: &str,
    kyc_request_id: Option<&str>,
    reference_type: &str,
    rec: &FaceSecondOpinionRecord,
    doc_sha: &str,
    selfie_sha: &str,
    anti_spoof_json: Option<&str>,
    faces_json: Option<&str>,
    elapsed_ms: Option<i32>,
) {
    {
        let mut st = state.store.write().await;
        st.face_verifications.insert(merchant_id.to_string(), rec.clone());
        let action = if rec.decision == "FACE_UNAVAILABLE" {
            "FACE_MATCH_UNAVAILABLE"
        } else {
            "FACE_MATCH_EVALUATED"
        };
        st.audit_chain.append(
            &state.config.audit_secret,
            "SYSTEM",
            merchant_id,
            action,
            &rec.verification_id,
            rec.evaluated_at.clone(),
        );
    }
    if let Some(ref pool) = state.pg_pool {
        db::persist_face_verification(
            pool,
            merchant_id,
            kyc_request_id,
            reference_type,
            rec,
            doc_sha,
            selfie_sha,
            anti_spoof_json,
            faces_json,
            elapsed_ms,
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_magic_bytes_and_rejects_fake_payloads() {
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&[0u8; 40]);
        assert_eq!(detect_image_magic(&png), Some("image/png"));
        assert!(decode_base64_image(&B64.encode(&png)).is_ok());

        let fake = B64.encode(b"<html>not a real image payload at all</html>");
        let err = decode_base64_image(&fake).unwrap_err();
        assert_eq!(err.status, 422);
        assert_eq!(err.code, "UNSUPPORTED_FORMAT");
    }

    #[test]
    fn enforces_three_band_and_shadow_vs_enforce_second_opinion() {
        assert_eq!(classify_policy("MATCH", Some(0.22), 0.30, 0.45), "MATCH");
        assert_eq!(classify_policy("MATCH", Some(0.36), 0.30, 0.45), "GRAY_ZONE");
        assert_eq!(classify_policy("MATCH", Some(0.55), 0.30, 0.45), "NO_MATCH");
        assert_eq!(classify_policy("NO_FACE", None, 0.30, 0.45), "NO_FACE");

        let no_match = FaceSecondOpinionRecord {
            verification_id: "fv_1".into(),
            mode: "shadow".into(),
            decision: "NO_MATCH".into(),
            distance: Some(0.62),
            threshold_auto: 0.30,
            threshold_reject: 0.45,
            model: "Facenet512".into(),
            detector: "yunet".into(),
            metric: "cosine".into(),
            service_version: "1.0.0".into(),
            error_code: None,
            evaluated_at: "2026-12-30T00:00:00Z".into(),
        };
        // Shadow nunca cambia decisión de Didit
        let (st_shadow, _) = apply_second_opinion("APPROVED", None, Some(&no_match), "shadow");
        assert_eq!(st_shadow, "APPROVED");

        // Enforce escala APPROVED -> IN_REVIEW con FACE_MISMATCH_SECOND_OPINION
        let (st_enf, rsn_enf) = apply_second_opinion("APPROVED", None, Some(&no_match), "enforce");
        assert_eq!(st_enf, "IN_REVIEW");
        assert_eq!(rsn_enf.as_deref(), Some("FACE_MISMATCH_SECOND_OPINION"));

        // FACE_UNAVAILABLE nunca bloquea Didit
        let unavail = FaceSecondOpinionRecord {
            decision: "FACE_UNAVAILABLE".into(),
            distance: None,
            error_code: Some("TIMEOUT".into()),
            ..no_match
        };
        let (st_unavail, _) = apply_second_opinion("APPROVED", None, Some(&unavail), "enforce");
        assert_eq!(st_unavail, "APPROVED");
    }

    #[test]
    fn canonical_hmac_signature_matches_python_and_node_contract() {
        let payload = json!({"b": "hello", "a": 1});
        let sig = sign_payload("test-secret-key", 1700000000, &payload);
        // SHA-256 HMAC de "1700000000.{\"a\":1,\"b\":\"hello\"}"
        let expected = hmac_sha256_hex("test-secret-key", b"1700000000.{\"a\":1,\"b\":\"hello\"}");
        assert_eq!(sig, expected);
    }
}
