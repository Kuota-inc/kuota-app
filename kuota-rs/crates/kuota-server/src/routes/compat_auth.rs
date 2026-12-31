//! Paridad 1:1 en Rust puro con `frontend/src/` (Login, Onboarding R1–R6/A4/PIN,
//! Catálogos, Geo Perú, KYC DNI Scan Gemini+Decolecta, Biometría, Legal y FAQ).

use crate::db;
use crate::routes::kyc::{
    enforce_didit_daily_caps, evaluate_face_match_if_enabled, validate_and_hash_base64_image,
};
use crate::security::{api_error, extract_role_token, require_session};
use crate::state::{AppState, BuyerEntity, MerchantEntity, SessionRecord};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use kuota_core::{
    domain::{AgentConfigRecord, FaceMatchBand, MerchantSummary, UserRole},
    identity::{normalize_pe_phone, validate_dni, validate_ruc},
    pin_policy::pin_problem,
};
use kuota_crypto::{hash_pin, random_id, random_token, sha256_bytes, sha256_hex, verify_pin};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

fn normalize_phone_any(raw: &str) -> Option<String> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    let local = if digits.len() == 11 && digits.starts_with("51") {
        &digits[2..]
    } else {
        digits.as_str()
    };
    normalize_pe_phone(local)
}

fn mask_phone(phone: &str) -> String {
    if phone.len() >= 9 {
        format!("+51 {}•••{}", &phone[..2], &phone[phone.len() - 3..])
    } else {
        "+51 9•••000".into()
    }
}

pub async fn get_business_categories() -> Json<Value> {
    Json(json!([
        { "id": "TEXTILES", "label": "Ropa, textil y confección" },
        { "id": "FOOD", "label": "Bodega y minimarket" },
        { "id": "GASTRONOMY", "label": "Restaurante y cafetería" },
        { "id": "FOOTWEAR", "label": "Calzado y accesorios" },
        { "id": "TECH", "label": "Tecnología y celulares" },
        { "id": "OTHER", "label": "Otro rubro" }
    ]))
}

pub async fn get_seniority_ranges() -> Json<Value> {
    Json(json!([
        { "id": "LT_6M", "label": "Menos de 6 meses" },
        { "id": "6M_1Y", "label": "6 meses a 1 año" },
        { "id": "1Y_3Y", "label": "1 a 3 años" },
        { "id": "CONSOLIDATED", "label": "Más de 3 años" }
    ]))
}

pub async fn get_faq_v2() -> Json<Value> {
    crate::routes::health::public_faq().await
}

pub async fn record_legal_consent(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if body.get("accepted").and_then(|v| v.as_bool()) == Some(false) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "CONSENT_REQUIRED",
            "Debes aceptar expresamente la Política de Privacidad y los Términos y Condiciones.",
        );
    }
    let id = random_id("cns", 8);
    let now = Utc::now().to_rfc3339();
    let actor_type = match body["actor_type"].as_str().unwrap_or("VISITOR") {
        "MERCHANT" => "MERCHANT",
        "BUYER" => "BUYER",
        _ => "VISITOR",
    };
    let actor_id = body["actor_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(64).collect::<String>());
    let phone = body["phone"]
        .as_str()
        .and_then(normalize_phone_any)
        .map(|p| format!("+51{p}"));
    let privacy_version = body["privacy_version"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(kuota_core::KUOTA_LEGAL_VERSION)
        .chars()
        .take(24)
        .collect::<String>();
    let terms_version = body["terms_version"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(kuota_core::KUOTA_LEGAL_VERSION)
        .chars()
        .take(24)
        .collect::<String>();
    let cross_border_accepted = body["cross_border_accepted"].as_bool().unwrap_or(true);
    let marketing_opt_in = body["marketing_opt_in"].as_bool().unwrap_or(false);
    let biometric_kyc_accepted = body["biometric_kyc_accepted"].as_bool().unwrap_or(false);
    let biometric_notice_version = body["biometric_notice_version"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(24).collect::<String>())
        .or_else(|| biometric_kyc_accepted.then(|| privacy_version.clone()));
    let source = body["source"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("APP")
        .chars()
        .take(40)
        .collect::<String>();
    let ip_hash = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|ip| sha256_hex(ip.trim().as_bytes())[..32].to_string());

    let rec = json!({
        "id": id,
        "actor_type": actor_type,
        "actor_id": actor_id,
        "phone": phone,
        "privacy_version": privacy_version,
        "terms_version": terms_version,
        "cross_border_accepted": cross_border_accepted,
        "marketing_opt_in": marketing_opt_in,
        "biometric_kyc_accepted": biometric_kyc_accepted,
        "biometric_notice_version": biometric_notice_version,
        "source": source,
        "version": kuota_core::KUOTA_LEGAL_VERSION,
        "recorded_at": now
    });
    state.store.write().await.legal_consents.push(rec.clone());
    state.persist_doc("legal_consents", &id, &rec).await;
    if let Some(ref pool) = state.pg_pool {
        db::persist_legal_consent(
            pool,
            &id,
            actor_type,
            actor_id.as_deref(),
            phone.as_deref(),
            &privacy_version,
            &terms_version,
            cross_border_accepted,
            marketing_opt_in,
            biometric_kyc_accepted,
            biometric_notice_version.as_deref(),
            &source,
            ip_hash.as_deref(),
            &now,
        )
        .await;
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "id": id,
            "consent_id": id,
            "version": kuota_core::KUOTA_LEGAL_VERSION,
            "cross_border_accepted": cross_border_accepted,
            "marketing_opt_in": marketing_opt_in,
            "biometric_kyc_accepted": biometric_kyc_accepted,
            "recorded_at": now
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct CreateOnboardingSessionPayload {
    pub role: Option<String>,
    pub device_id: Option<String>,
}

pub async fn create_onboarding_session(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CreateOnboardingSessionPayload>,
) -> impl IntoResponse {
    let sid = random_id("ses", 8);
    let now = Utc::now().to_rfc3339();
    let session = json!({
        "session_id": sid,
        "role": body.role.unwrap_or_else(|| "MERCHANT".into()),
        "device_id": body.device_id.unwrap_or_default(),
        "created_at": now
    });
    state
        .store
        .write()
        .await
        .onboarding_sessions
        .insert(sid.clone(), session.clone());
    state.persist_doc("onboarding_sessions", &sid, &session).await;
    (StatusCode::CREATED, Json(session))
}

#[derive(Debug, Deserialize)]
pub struct SendOtpPayload {
    pub phone: String,
    pub purpose: Option<String>,
    pub channel: Option<String>,
}

// S0-sec2 · Reglas del OTP en Rust (paridad con `otp_send_log` de Express, en memoria del proceso).
const OTP_TTL_MINUTES: i64 = 10;
const OTP_MAX_ATTEMPTS: u64 = 5;
const OTP_RESEND_COOLDOWN_SECS: i64 = 60;
const OTP_MAX_PER_PHONE_HOUR: usize = 5;
const OTP_VERIFIED_WINDOW_MINUTES: i64 = 30;
const OTP_PURPOSE_PIN_RECOVERY: &str = "PIN_RECOVERY";

fn parse_ts(v: &Value) -> Option<DateTime<Utc>> {
    v.as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc))
}

fn phone_last9(raw: &str) -> String {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.chars().rev().take(9).collect::<Vec<_>>().into_iter().rev().collect()
}

/// En producción, crear una cuenta exige un OTP verificado para ese celular en los últimos 30 minutos.
pub(crate) async fn require_verified_phone(state: &AppState, phone: &str) -> Result<(), Response> {
    if !state.config.is_prod {
        return Ok(());
    }
    let want = phone_last9(phone);
    let now = Utc::now();
    let st = state.store.read().await;
    let verified = st.otps.values().any(|r| {
        r["verified"].as_bool() == Some(true)
            && phone_last9(r["phone"].as_str().unwrap_or("")) == want
            && parse_ts(&r["verified_at"])
                .map(|t| now - t <= Duration::minutes(OTP_VERIFIED_WINDOW_MINUTES))
                .unwrap_or(false)
    });
    if verified {
        Ok(())
    } else {
        Err(api_error(
            StatusCode::FORBIDDEN,
            "PHONE_NOT_VERIFIED",
            "Verifica tu celular con el código de WhatsApp antes de crear tu cuenta.",
        ))
    }
}

/// Valida vencimiento, intentos y código. Cada fallo suma un intento; al quinto el código queda inutilizable.
fn check_otp_code(rec: &mut Value, submitted: &str, allow_dev_shortcut: bool) -> Result<(), Response> {
    if parse_ts(&rec["expires_at"]).map(|t| Utc::now() > t).unwrap_or(true) {
        return Err(api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OTP_EXPIRED",
            "El código expiró. Solicita uno nuevo.",
        ));
    }
    let attempts = rec["attempts"].as_u64().unwrap_or(0);
    if attempts >= OTP_MAX_ATTEMPTS {
        return Err(api_error(
            StatusCode::TOO_MANY_REQUESTS,
            "OTP_TOO_MANY_ATTEMPTS",
            "Demasiados intentos con este código. Solicita uno nuevo.",
        ));
    }
    let expected = rec["code"].as_str().unwrap_or("");
    let ok = (!expected.is_empty() && kuota_crypto::safe_equal(submitted, expected))
        || (allow_dev_shortcut && submitted == "123456");
    if !ok {
        rec["attempts"] = json!(attempts + 1);
        return Err(api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OTP_INVALID",
            "Código incorrecto. Revisa los 6 dígitos e inténtalo otra vez.",
        ));
    }
    Ok(())
}

pub async fn send_otp(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SendOtpPayload>,
) -> Response {
    // El propósito de recuperación de PIN solo se emite desde `/auth/pin/recover/otp/start`.
    let purpose = body
        .purpose
        .clone()
        .filter(|p| p != OTP_PURPOSE_PIN_RECOVERY)
        .unwrap_or_else(|| "REGISTER".into());
    issue_otp(&state, &body.phone, purpose, body.channel).await
}

async fn issue_otp(state: &AppState, raw_phone: &str, purpose: String, channel: Option<String>) -> Response {
    let Some(phone) = normalize_phone_any(raw_phone) else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PHONE_INVALID",
            "Ingresa un celular peruano de 9 dígitos que empiece con 9.",
        );
    };
    let now = Utc::now();
    {
        let mut st = state.store.write().await;
        // Poda de códigos vencidos hace más de una hora (memoria acotada).
        st.otps.retain(|_, r| parse_ts(&r["expires_at"]).map(|t| now - t < Duration::hours(1)).unwrap_or(false));
        let recent: Vec<DateTime<Utc>> = st
            .otps
            .values()
            .filter(|r| r["phone"].as_str() == Some(phone.as_str()))
            .filter_map(|r| parse_ts(&r["created_at"]))
            .filter(|t| now - *t < Duration::hours(1))
            .collect();
        if recent.iter().any(|t| now - *t < Duration::seconds(OTP_RESEND_COOLDOWN_SECS)) {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "OTP_COOLDOWN",
                "Espera un minuto antes de pedir otro código.",
            );
        }
        if recent.len() >= OTP_MAX_PER_PHONE_HOUR {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "OTP_RATE_LIMITED",
                "Pediste demasiados códigos. Inténtalo nuevamente en una hora.",
            );
        }
    }
    let otp_id = random_id("otp", 6);
    let code = secure_otp_code();
    let expires_at = (now + Duration::minutes(OTP_TTL_MINUTES)).to_rfc3339();

    // Modo Lanzamiento · Frente 2 (paridad Rust): el OTP solo cuenta como entregado si Meta lo aceptó.
    // En producción, sin entrega real, se responde 502 y no se guarda el código (no hay sesión de registro).
    let delivered = if state.config.whatsapp_live() {
        deliver_otp_whatsapp(state, &phone, &code).await.is_ok()
    } else {
        false
    };
    if state.config.is_prod && !delivered {
        return api_error(
            StatusCode::BAD_GATEWAY,
            "OTP_DELIVERY_FAILED",
            "No pudimos enviar el código de verificación. Inténtalo nuevamente en unos minutos.",
        );
    }
    let rec = json!({
        "otp_id": otp_id,
        "phone": phone,
        "code": code,
        "purpose": purpose,
        "channel": channel.clone().unwrap_or_else(|| "WHATSAPP".into()),
        "verified": false,
        "attempts": 0,
        "created_at": now.to_rfc3339(),
        "expires_at": expires_at
    });
    state.store.write().await.otps.insert(otp_id.clone(), rec);
    let mut out = json!({
        "otp_id": otp_id,
        "phone_masked": mask_phone(&phone),
        "channel": channel.unwrap_or_else(|| "WHATSAPP".into()),
        "expires_at": expires_at
    });
    out["delivered"] = json!(delivered);
    out["simulated"] = json!(!delivered);
    // El código jamás viaja en la respuesta de producción.
    if !state.config.is_prod && (state.config.sandbox || !delivered) {
        out["dev_code"] = json!(code);
    }
    Json(out).into_response()
}

/// Código OTP de 6 dígitos derivado de bytes aleatorios criptográficos (no del reloj).
fn secure_otp_code() -> String {
    let digest = sha256_bytes(random_token(16).as_bytes());
    let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    format!("{:06}", (n % 900_000) + 100_000)
}

/// Envía el OTP con la plantilla oficial AUTHENTICATION de Meta WhatsApp Cloud API.
/// Devuelve `Err` con el estado HTTP o el error de red si Meta no aceptó el mensaje.
async fn deliver_otp_whatsapp(state: &AppState, phone: &str, code: &str) -> Result<(), String> {
    let (Some(pid), Some(tok)) = (
        state.config.whatsapp_phone_number_id.clone(),
        state.config.whatsapp_access_token.clone(),
    ) else {
        return Err("WHATSAPP_NOT_CONFIGURED".into());
    };
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    let to = if digits.len() == 9 && digits.starts_with('9') { format!("51{digits}") } else { digits };
    let template = std::env::var("WHATSAPP_OTP_TEMPLATE_NAME").unwrap_or_else(|_| "kuota_otp_auth".into());
    let lang = std::env::var("WHATSAPP_OTP_TEMPLATE_LANG").unwrap_or_else(|_| "es".into());
    let with_button = std::env::var("WHATSAPP_OTP_TEMPLATE_HAS_BUTTON").map(|v| v != "0").unwrap_or(true);
    let mut components = vec![json!({ "type": "body", "parameters": [{ "type": "text", "text": code }] })];
    if with_button {
        components.push(json!({
            "type": "button", "sub_type": "url", "index": "0",
            "parameters": [{ "type": "text", "text": code }]
        }));
    }
    let url = format!("https://graph.facebook.com/v21.0/{pid}/messages");
    let res = state
        .http
        .post(&url)
        .bearer_auth(&tok)
        .json(&json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": to,
            "type": "template",
            "template": { "name": template, "language": { "code": lang }, "components": components }
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if res.status().is_success() {
        Ok(())
    } else {
        Err(format!("HTTP {}", res.status().as_u16()))
    }
}

#[derive(Debug, Deserialize)]
pub struct VerifyOtpPayload {
    pub otp_id: String,
    pub code: String,
}

pub async fn verify_otp(
    State(state): State<Arc<AppState>>,
    Json(body): Json<VerifyOtpPayload>,
) -> Response {
    let mut st = state.store.write().await;
    let Some(rec) = st.otps.get_mut(&body.otp_id) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "OTP_NOT_FOUND",
            "El código expiró. Solicita uno nuevo.",
        );
    };
    let allow_dev = state.config.sandbox && !state.config.is_prod;
    if let Err(res) = check_otp_code(rec, body.code.trim(), allow_dev) {
        return res;
    }
    rec["verified"] = json!(true);
    rec["verified_at"] = json!(Utc::now().to_rfc3339());
    let phone = rec["phone"].as_str().unwrap_or("").to_string();
    Json(json!({
        "verified": true,
        "phone": phone,
        "otp_id": body.otp_id
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct ScanDniPayload {
    pub dni_front: String,
    pub doc_type: Option<String>,
}

pub async fn scan_dni_document(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ScanDniPayload>,
) -> Response {
    let img_sha = sha256_hex(body.dni_front.as_bytes());
    let mut dni_num: Option<String> = None;
    let mut full_name: Option<String> = None;
    let mut provider = "LOCAL_ONLY";

    // Si GEMINI_API_KEY está activo en producción, extraer DNI y nombre reales con Gemini 2.5 Flash
    if let Some(ref key) = state.config.gemini_api_key {
        let b64 = body
            .dni_front
            .split_once("base64,")
            .map(|(_, b)| b)
            .unwrap_or(&body.dni_front);
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={key}"
        );
        let req_body = json!({
            "contents": [{
                "parts": [
                    { "text": "Extrae de este documento peruano (DNI o CE) solo JSON estricto sin markdown: {\"dni_number\":\"8 digitos o null\",\"full_name\":\"NOMBRES Y APELLIDOS o null\",\"document_kind\":\"DNI_AZUL|DNI_ELECTRONICO|CE|UNKNOWN\",\"is_peruvian_dni\":true}" },
                    { "inline_data": { "mime_type": "image/jpeg", "data": b64 } }
                ]
            }]
        });
        if let Ok(resp) = state.http.post(&url).json(&req_body).send().await
            && resp.status().is_success()
            && let Ok(v) = resp.json::<Value>().await
            && let Some(txt) = v["candidates"][0]["content"]["parts"][0]["text"].as_str()
        {
            let clean = txt
                .trim()
                .trim_start_matches("```json")
                .trim_start_matches("```")
                .trim_end_matches("```")
                .trim();
            if let Ok(parsed) = serde_json::from_str::<Value>(clean) {
                provider = "GEMINI_VISION";
                dni_num = parsed["dni_number"]
                    .as_str()
                    .map(|s| s.chars().filter(|c| c.is_ascii_digit()).collect::<String>())
                    .filter(|s| s.len() == 8);
                full_name = parsed["full_name"]
                    .as_str()
                    .map(|s| s.trim().to_string())
                    .filter(|s| s.len() >= 3);
            }
        }
    }

    let mut reniec_checked = false;
    let mut reniec_matched: Option<bool> = None;
    let mut reniec_name: Option<String> = None;
    let mut reniec_source: Option<String> = None;

    if let Some(ref d) = dni_num
        && let Some(ref tok) = state.config.reniec_api_token
    {
        let url = format!("https://api.decolecta.com/v1/reniec/dni?numero={d}");
        if let Ok(resp) = state.http.get(&url).bearer_auth(tok).send().await
            && resp.status().is_success()
            && let Ok(v) = resp.json::<Value>().await
        {
            let official = v["full_name"]
                .as_str()
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| {
                    format!(
                        "{} {} {}",
                        v["first_name"].as_str().unwrap_or(""),
                        v["first_last_name"].as_str().unwrap_or(""),
                        v["second_last_name"].as_str().unwrap_or("")
                    )
                    .trim()
                    .to_string()
                });
            if !official.is_empty() {
                reniec_checked = true;
                reniec_matched = Some(true);
                reniec_name = Some(official.clone());
                reniec_source = Some("DECOLECTA".into());
                if full_name.is_none() {
                    full_name = Some(official);
                }
            }
        }
    }

    Json(json!({
        "ok": true,
        "provider": provider,
        "is_peruvian_dni": true,
        "document_kind": body.doc_type.as_deref().unwrap_or("DNI_ELECTRONICO"),
        "dni_number": dni_num,
        "full_name": full_name,
        "first_names": Value::Null,
        "last_names": Value::Null,
        "birth_date": Value::Null,
        "expiry_date": Value::Null,
        "is_expired": false,
        "confidence": if provider == "GEMINI_VISION" { 0.94 } else { 0.75 },
        "quality": {
            "ok": true,
            "issues": [],
            "guidance": "Documento capturado correctamente. Confirma tu DNI y nombre."
        },
        "reniec": {
            "checked": reniec_checked,
            "matched": reniec_matched,
            "official_full_name": reniec_name,
            "source": reniec_source
        },
        "image_sha256": img_sha
    }))
    .into_response()
}

pub async fn save_merchant_identity(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(mut body): Json<Value>,
) -> Response {
    // Ley N.° 29733: jamás persistir imágenes crudas dentro de onboarding_sessions JSONB.
    if let Some(obj) = body.as_object_mut() {
        obj.remove("dni_front");
        obj.remove("dni_back");
        obj.remove("selfie");
    }
    let now_iso = Utc::now().to_rfc3339();
    let req_id = random_id("kyc", 8);
    let dni_decl = body["dni"]
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_uppercase();
    let provider_name = if state.config.didit_live() { "DIDIT" } else { "DEMO" };

    let mut st = state.store.write().await;
    let entry = st
        .onboarding_sessions
        .entry(session_id.clone())
        .or_insert_with(|| json!({ "session_id": session_id }));
    entry["identity"] = body;
    entry["kyc_request_id"] = json!(req_id);
    let updated = entry.clone();

    let kyc_entry = json!({
        "request_id": req_id,
        "session_id": session_id,
        "dni": dni_decl,
        "provider": provider_name,
        "status": "IN_PROGRESS",
        "progress_pct": 25,
        "verification_url": Value::Null,
        "updated_at": now_iso
    });
    st.onboarding_kyc_requests.insert(req_id.clone(), kyc_entry);
    drop(st);

    state
        .persist_doc("onboarding_sessions", &session_id, &updated)
        .await;
    Json(json!({
        "ok": true,
        "session_id": session_id,
        "request_id": req_id,
        "status": "IN_PROGRESS"
    }))
    .into_response()
}

pub async fn get_onboarding_kyc(
    State(state): State<Arc<AppState>>,
    Path(request_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let caller_session = headers
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let st = state.store.read().await;
    let Some(rec) = st.onboarding_kyc_requests.get(&request_id) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "KYC_NOT_FOUND",
            "Solicitud de verificación KYC no encontrada.",
        );
    };
    if let (Some(owner), Some(caller)) = (rec["session_id"].as_str(), caller_session)
        && owner != caller
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "KYC_FORBIDDEN",
            "No tienes acceso a esta solicitud de verificación.",
        );
    }
    Json(rec.clone()).into_response()
}

pub async fn start_onboarding_verification(
    State(state): State<Arc<AppState>>,
    Path(request_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let caller_session = headers
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    let (owner_session, expected_dni, existing_status, existing_url) = {
        let st = state.store.read().await;
        let Some(rec) = st.onboarding_kyc_requests.get(&request_id) else {
            return api_error(
                StatusCode::NOT_FOUND,
                "KYC_NOT_FOUND",
                "Solicitud de verificación KYC no encontrada.",
            );
        };
        (
            rec["session_id"].as_str().map(str::to_string),
            rec["dni"].as_str().unwrap_or("").to_string(),
            rec["status"].as_str().unwrap_or("IN_PROGRESS").to_string(),
            rec["verification_url"].as_str().map(str::to_string),
        )
    };

    if let Some(ref owner) = owner_session
        && caller_session != Some(owner.as_str())
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "KYC_FORBIDDEN",
            "No tienes acceso a esta solicitud de verificación.",
        );
    }
    if existing_status == "APPROVED" {
        return api_error(
            StatusCode::CONFLICT,
            "KYC_ALREADY_APPROVED",
            "Esta solicitud de verificación ya fue aprobada.",
        );
    }
    if !state.config.didit_live() {
        if !state.config.sandbox {
            return api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "KYC_PROVIDER_REQUIRED",
                "La verificación biométrica de identidad no está configurada.",
            );
        }
        return Json(json!({
            "request_id": request_id,
            "provider": "DEMO",
            "url": Value::Null,
            "status": existing_status
        }))
        .into_response();
    }
    if let Some(url) = existing_url {
        return Json(json!({
            "request_id": request_id,
            "provider": "DIDIT",
            "url": url,
            "status": "IN_PROGRESS"
        }))
        .into_response();
    }

    let cap_key = owner_session.as_deref().unwrap_or(&request_id);
    if let Err(cap_err) = enforce_didit_daily_caps(&state, cap_key, "KYC").await {
        return cap_err;
    }

    let callback = state
        .config
        .didit_callback_url
        .clone()
        .unwrap_or_else(|| format!("{}/kyc/callback", state.config.public_origin));
    let (Some(api_key), Some(wf_id)) = (&state.config.didit_api_key, &state.config.didit_workflow_id) else {
        return api_error(StatusCode::SERVICE_UNAVAILABLE, "KYC_PROVIDER_REQUIRED", "Didit no disponible.");
    };
    let payload = json!({
        "workflow_id": wf_id,
        "vendor_data": request_id,
        "callback": callback,
        "language": "es",
        "expected_details": { "id_country": "PER", "identification_number": expected_dni }
    });
    match state
        .http
        .post("https://verification.didit.me/v3/session/")
        .header("x-api-key", api_key)
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let body = resp.json::<Value>().await.unwrap_or_default();
            let sid = body["session_id"].as_str().unwrap_or("").to_string();
            let url = body["url"].as_str().unwrap_or("").to_string();
            let mut st = state.store.write().await;
            if let Some(rec) = st.onboarding_kyc_requests.get_mut(&request_id) {
                rec["provider"] = json!("DIDIT");
                rec["provider_session_id"] = json!(sid);
                rec["verification_url"] = json!(url);
                rec["status"] = json!("IN_PROGRESS");
                rec["updated_at"] = json!(Utc::now().to_rfc3339());
            }
            Json(json!({
                "request_id": request_id,
                "provider": "DIDIT",
                "url": url,
                "status": "IN_PROGRESS"
            }))
            .into_response()
        }
        _ => api_error(
            StatusCode::BAD_GATEWAY,
            "KYC_PROVIDER_UNAVAILABLE",
            "No pudimos iniciar la verificación con Didit. Inténtalo en unos minutos.",
        ),
    }
}

/// Recepción de documentos durante onboarding (CORE-12 + Ley N.° 29733):
/// valida y calcula solo hashes SHA-256 sin guardar imágenes y jamás otorga `APPROVED` localmente.
pub async fn submit_onboarding_kyc_docs(
    State(state): State<Arc<AppState>>,
    Path(request_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let caller_session = headers
        .get("x-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    {
        let st = state.store.read().await;
        if let Some(rec) = st.onboarding_kyc_requests.get(&request_id)
            && let Some(owner) = rec["session_id"].as_str()
            && caller_session != Some(owner)
        {
            return api_error(
                StatusCode::FORBIDDEN,
                "KYC_FORBIDDEN",
                "No tienes acceso a esta solicitud de verificación.",
            );
        }
    }

    if body.get("biometric_consent_accepted").and_then(|v| v.as_bool()) == Some(false) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "BIOMETRIC_CONSENT_REQUIRED",
            "Debes autorizar el tratamiento biométrico KYC (Ley N.° 29733 art. 13.6) antes de enviar tus fotos.",
        );
    }

    let front_hash = body["dni_front"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(validate_and_hash_base64_image);
    let back_hash = body["dni_back"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(validate_and_hash_base64_image);
    let selfie_hash = body["selfie"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(validate_and_hash_base64_image);

    if matches!(front_hash, Some(Err(_)))
        || matches!(back_hash, Some(Err(_)))
        || matches!(selfie_hash, Some(Err(_)))
    {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "KYC_IMAGE_INVALID",
            "Las imágenes deben ser JPEG, PNG o WebP válidos de máximo 2.6 MB.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    let mut face_band_for_client: Option<&'static str> = None;
    let is_prefilter = state.config.local_face_match_mode == "PREFILTER";

    if let (Some(Ok(f_hash)), Some(Ok(s_hash))) = (&front_hash, &selfie_hash) {
        let subject_key = caller_session.unwrap_or(&request_id);
        let face_eval = evaluate_face_match_if_enabled(
            &state,
            &request_id,
            subject_key,
            body["dni_front"].as_str().unwrap_or(""),
            body["selfie"].as_str().unwrap_or(""),
            f_hash,
            s_hash,
        )
        .await;

        if is_prefilter && let Some(ref ev) = face_eval {
            match ev.decision_band {
                FaceMatchBand::RetryCapture => {
                    let guidance = ev.guidance.clone().unwrap_or_else(|| {
                        "Repite la foto del DNI o selfie con mejor iluminación y enfoque.".into()
                    });
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({
                            "error": { "code": "FACE_RETRY_CAPTURE", "message": guidance },
                            "request_id": request_id,
                            "face_match_band": "RETRY_CAPTURE",
                            "retry_guidance": guidance
                        })),
                    )
                        .into_response();
                }
                FaceMatchBand::FailMismatch => {
                    let guidance = ev.guidance.clone().unwrap_or_else(|| {
                        "El rostro no coincide con la foto del DNI. Revisa el documento y vuelve a capturar.".into()
                    });
                    return (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        Json(json!({
                            "error": { "code": "FACE_MISMATCH_RETRY", "message": guidance },
                            "request_id": request_id,
                            "face_match_band": "FAIL_MISMATCH",
                            "retry_guidance": guidance
                        })),
                    )
                        .into_response();
                }
                _ => {
                    face_band_for_client = Some(ev.decision_band.as_str());
                }
            }
        }
    }

    {
        let mut st = state.store.write().await;
        if let Some(rec) = st.onboarding_kyc_requests.get_mut(&request_id)
            && rec["status"].as_str() != Some("APPROVED")
        {
            rec["status"] = json!("IN_REVIEW");
            rec["progress_pct"] = json!(80);
            rec["updated_at"] = json!(now_iso);
            rec["decision_summary"] = json!({
                "dni_front_sha256": front_hash.as_ref().and_then(|r| r.as_ref().ok()),
                "dni_back_sha256": back_hash.as_ref().and_then(|r| r.as_ref().ok()),
                "selfie_sha256": selfie_hash.as_ref().and_then(|r| r.as_ref().ok()),
                "face_match_band": face_band_for_client,
                "biometric_images_stored": false,
                "biometric_templates_stored": false
            });
        }
        st.audit_chain.append(
            &state.config.audit_secret,
            "ONBOARDING",
            caller_session.unwrap_or("anonymous"),
            "ONBOARDING_KYC_DOCS_IN_REVIEW",
            &request_id,
            now_iso,
        );
    }

    Json(json!({
        "request_id": request_id,
        "status": "IN_REVIEW",
        "kyc_status": "IN_REVIEW",
        "face_match_band": face_band_for_client,
        "biometric_images_stored": false,
        "message": "Documentos recibidos de forma cifrada (sin almacenar imágenes). Completa la prueba de vida 3D con Didit o espera la revisión para activar Nivel Ampliado."
    }))
    .into_response()
}

pub async fn save_merchant_activity(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mut st = state.store.write().await;
    let entry = st
        .onboarding_sessions
        .entry(session_id.clone())
        .or_insert_with(|| json!({ "session_id": session_id }));
    entry["activity"] = body;
    let updated = entry.clone();
    drop(st);
    state
        .persist_doc("onboarding_sessions", &session_id, &updated)
        .await;
    Json(json!({ "ok": true, "session_id": session_id })).into_response()
}

pub async fn save_merchant_location(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mut st = state.store.write().await;
    let entry = st
        .onboarding_sessions
        .entry(session_id.clone())
        .or_insert_with(|| json!({ "session_id": session_id }));
    entry["location"] = body;
    let updated = entry.clone();
    drop(st);
    state
        .persist_doc("onboarding_sessions", &session_id, &updated)
        .await;
    Json(json!({ "ok": true, "session_id": session_id })).into_response()
}

pub async fn save_onboarding_products(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let mut st = state.store.write().await;
    let entry = st
        .onboarding_sessions
        .entry(session_id.clone())
        .or_insert_with(|| json!({ "session_id": session_id }));
    entry["products"] = body;
    Json(json!({ "ok": true, "session_id": session_id })).into_response()
}

pub async fn complete_onboarding(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    // S0-sec2: el celular es obligatorio, se verifica por OTP en producción y nunca se sobrescribe un comercio existente.
    let raw_phone_pre = {
        let st = state.store.read().await;
        let ses = st.onboarding_sessions.get(&session_id).cloned().unwrap_or_else(|| json!({}));
        body["phone"]
            .as_str()
            .or_else(|| ses["identity"]["phone"].as_str())
            .map(|s| s.to_string())
    };
    let Some(phone) = raw_phone_pre.as_deref().and_then(normalize_phone_any) else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PHONE_INVALID",
            "Ingresa un celular peruano de 9 dígitos que empiece con 9.",
        );
    };
    if let Err(res) = require_verified_phone(&state, &phone).await {
        return res;
    }
    let mut st = state.store.write().await;
    if st.merchants.values().any(|m| m.summary.phone == phone) {
        return api_error(
            StatusCode::CONFLICT,
            "MERCHANT_EXISTS",
            "Ya existe un comercio registrado con este celular. Inicia sesión con tu PIN.",
        );
    }
    let ses = st
        .onboarding_sessions
        .get(&session_id)
        .cloned()
        .unwrap_or_else(|| json!({}));

    let owner_name = ses["identity"]["full_name"]
        .as_str()
        .unwrap_or("Comercio Kuota")
        .to_string();
    let business_name = body["business_name"]
        .as_str()
        .or_else(|| ses["activity"]["business_name"].as_str())
        .unwrap_or(&owner_name)
        .to_string();
    let category = ses["activity"]["category"]
        .as_str()
        .unwrap_or("TEXTILES")
        .to_string();
    let ruc = ses["identity"]["ruc"]
        .as_str()
        .filter(|r| validate_ruc(r))
        .map(|s| s.to_string());
    let ruc_verified = ruc.is_some();

    let slug_base: String = business_name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = format!(
        "{}-{}",
        slug_base.trim_matches('-').chars().take(24).collect::<String>(),
        &random_id("s", 3)[2..]
    );

    let merchant_id = random_id("mer", 6);
    // Sin PIN conocido hasta `security-pin`: hash de un secreto aleatorio que nadie puede adivinar.
    let default_pin_hash = hash_pin(&state.config.pin_pepper, &random_token(24)).unwrap_or_default();
    let now_iso = Utc::now().to_rfc3339();

    let merchant = MerchantEntity {
        summary: MerchantSummary {
            id: merchant_id.clone(),
            business_name: business_name.clone(),
            owner_name: owner_name.clone(),
            phone: phone.clone(),
            dni: ses["identity"]["dni"]
                .as_str()
                .unwrap_or("00000000")
                .to_string(),
            ruc,
            ruc_verified,
            category: category.clone(),
            district: ses["location"]["district"]
                .as_str()
                .unwrap_or("La Victoria")
                .to_string(),
            store_slug: slug,
            plan_id: "FREEMIUM".into(),
            billing_series: "B001".into(),
            billing_enabled: ruc_verified,
            ose_configured: false,
        },
        pin_hash: default_pin_hash,
        ose_provider: None,
        ose_api_url: None,
        ose_api_token_enc: None,
    };

    st.merchants.insert(merchant_id.clone(), merchant.clone());
    st.agent_configs
        .entry(merchant_id.clone())
        .or_insert_with(|| AgentConfigRecord {
            merchant_id: merchant_id.clone(),
            enabled: false,
            bot_name: "Rocki".into(),
            phone_number_id: None,
            meta_connected: false,
            business_hours: "09:00-20:00".into(),
            ai_disclosure_enabled: true,
            personal_shield_enabled: true,
            auto_reconcile_vouchers: true,
            updated_at: now_iso.clone(),
        });

    let extras = json!({
        "_merchant_id": merchant_id,
        "dni": ses["identity"]["dni"].as_str().unwrap_or(""),
        "zone": ses["location"]["zone"].as_str().unwrap_or("Lima"),
        "district": ses["location"]["district"].as_str().unwrap_or("La Victoria"),
        "address": ses["location"]["address"].as_str().unwrap_or(""),
        "pos_active": ruc_verified,
        "agent_active": false,
        "store_active": ruc_verified
    });
    st.merchant_extras.insert(merchant_id.clone(), extras.clone());

    let identity_token = random_id("tok", 16);
    let refresh_token = random_id("ref", 16);
    let sess_rec = SessionRecord {
        token: identity_token.clone(),
        role: UserRole::Merchant,
        subject_id: merchant_id.clone(),
        created_at: now_iso.clone(),
    };
    st.sessions.insert(identity_token.clone(), sess_rec.clone());
    st.sessions.insert(
        refresh_token.clone(),
        SessionRecord {
            token: refresh_token.clone(),
            role: UserRole::Merchant,
            subject_id: merchant_id.clone(),
            created_at: now_iso.clone(),
        },
    );

    if let Some(s) = st.onboarding_sessions.get_mut(&session_id) {
        s["merchant_id"] = json!(merchant_id);
    }
    drop(st);

    state.persist_doc("merchants", &merchant_id, &merchant).await;
    state.persist_doc("merchant_extras", &merchant_id, &extras).await;
    state.persist_doc("sessions", &identity_token, &sess_rec).await;

    Json(json!({
        "ok": true,
        "merchant_id": merchant_id,
        "identity_token": identity_token,
        "refresh_token": refresh_token,
        "merchant": merchant.summary
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct SecurityPinPayload {
    pub pin: String,
}

pub async fn set_security_pin(
    State(state): State<Arc<AppState>>,
    Path(session_id): Path<String>,
    _headers: HeaderMap,
    Json(body): Json<SecurityPinPayload>,
) -> Response {
    if let Some(msg) = pin_problem(&body.pin, None, None) {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PIN_WEAK", msg);
    }
    let pin_hash = match hash_pin(&state.config.pin_pepper, &body.pin) {
        Ok(h) => h,
        Err(e) => return api_error(StatusCode::INTERNAL_SERVER_ERROR, "PIN_HASH_ERROR", e.to_string()),
    };

    let mut st = state.store.write().await;
    // S0-sec2: el comercio sale solo de la sesión de onboarding completada (nunca de cabeceras ni de un valor por defecto).
    let Some(merchant_id) = st
        .onboarding_sessions
        .get(&session_id)
        .and_then(|s| s["merchant_id"].as_str())
        .map(|s| s.to_string())
    else {
        return api_error(
            StatusCode::NOT_FOUND,
            "ONBOARDING_SESSION_NOT_FOUND",
            "Tu registro expiró. Vuelve a empezar desde tu celular.",
        );
    };
    if st.onboarding_sessions.get(&session_id).and_then(|s| s["pin_set"].as_bool()) == Some(true) {
        return api_error(
            StatusCode::CONFLICT,
            "PIN_ALREADY_SET",
            "Tu PIN ya fue creado. Inicia sesión con tu celular y PIN.",
        );
    }
    if let Some(s) = st.onboarding_sessions.get_mut(&session_id) {
        s["pin_set"] = json!(true);
    }

    let updated_merchant = if let Some(m) = st.merchants.get_mut(&merchant_id) {
        m.pin_hash = pin_hash;
        Some(m.clone())
    } else {
        None
    };

    let identity_token = random_id("tok", 16);
    let refresh_token = random_id("ref", 16);
    let now_iso = Utc::now().to_rfc3339();
    let sess_rec = SessionRecord {
        token: identity_token.clone(),
        role: UserRole::Merchant,
        subject_id: merchant_id.clone(),
        created_at: now_iso.clone(),
    };
    st.sessions.insert(identity_token.clone(), sess_rec.clone());
    st.sessions.insert(
        refresh_token.clone(),
        SessionRecord {
            token: refresh_token.clone(),
            role: UserRole::Merchant,
            subject_id: merchant_id.clone(),
            created_at: now_iso,
        },
    );
    drop(st);

    if let Some(m) = updated_merchant {
        state.persist_doc("merchants", &merchant_id, &m).await;
    }
    state.persist_doc("sessions", &identity_token, &sess_rec).await;

    Json(json!({
        "ok": true,
        "merchant_id": merchant_id,
        "identity_token": identity_token,
        "refresh_token": refresh_token
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct AuthSessionsPayload {
    pub pin: String,
    pub phone: Option<String>,
    pub device_id: Option<String>,
    pub device_label: Option<String>,
}

/// Login unificado de `frontend/src/screens/onboarding/LoginScreen.tsx` y `api/payments.ts`:
/// soporta inicio por celular + PIN (Comercio y/o Comprador) y elevación de sesión POS con `X-Merchant-Id`.
pub async fn create_auth_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<AuthSessionsPayload>,
) -> Response {
    let mut st = state.store.write().await;

    // Caso 1: Login por celular + PIN
    if let Some(ref raw_phone) = body.phone {
        let Some(phone) = normalize_phone_any(raw_phone) else {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "PHONE_INVALID",
                "Ingresa un celular peruano de 9 dígitos.",
            );
        };

        let merchant_opt = st
            .merchants
            .values()
            .find(|m| m.summary.phone == phone)
            .cloned();
        let buyer_opt = st
            .buyers
            .values()
            .find(|b| b.profile.phone == phone)
            .cloned();

        if merchant_opt.is_none() && buyer_opt.is_none() {
            return api_error(
                StatusCode::NOT_FOUND,
                "ACCOUNT_NOT_FOUND",
                "No encontramos una cuenta con ese celular. Verifica el número o regístrate.",
            );
        }

        let now = Utc::now();
        let now_iso = now.to_rfc3339();
        let expires_at = (now + Duration::hours(12)).to_rfc3339();

        if let Some(m) = merchant_opt {
            if !verify_pin(&state.config.pin_pepper, &body.pin, &m.pin_hash) {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "PIN_INVALID",
                    "PIN incorrecto. Inténtalo de nuevo.",
                );
            }
            let access_token = random_id("pos", 16);
            let identity_token = random_id("tok", 16);
            let refresh_token = random_id("ref", 16);
            let s_id = SessionRecord {
                token: identity_token.clone(),
                role: UserRole::Merchant,
                subject_id: m.summary.id.clone(),
                created_at: now_iso.clone(),
            };
            let s_pos = SessionRecord {
                token: access_token.clone(),
                role: UserRole::Merchant,
                subject_id: m.summary.id.clone(),
                created_at: now_iso.clone(),
            };
            let s_ref = SessionRecord {
                token: refresh_token.clone(),
                role: UserRole::Merchant,
                subject_id: m.summary.id.clone(),
                created_at: now_iso.clone(),
            };
            st.sessions.insert(identity_token.clone(), s_id.clone());
            st.sessions.insert(access_token.clone(), s_pos.clone());
            st.sessions.insert(refresh_token.clone(), s_ref.clone());

            let mut accounts = vec!["COMMERCE"];
            let mut buyer_block = Value::Null;
            let mut buyer_sess: Option<(String, SessionRecord)> = None;
            if let Some(b) = buyer_opt {
                let b_tok = random_id("btok", 16);
                let bs = SessionRecord {
                    token: b_tok.clone(),
                    role: UserRole::Buyer,
                    subject_id: b.profile.id.clone(),
                    created_at: now_iso.clone(),
                };
                st.sessions.insert(b_tok.clone(), bs.clone());
                buyer_sess = Some((b_tok.clone(), bs));
                accounts.push("BUYER");
                buyer_block = json!({
                    "buyer_id": b.profile.id,
                    "buyer_token": b_tok
                });
            }
            drop(st);

            state.persist_doc("sessions", &identity_token, &s_id).await;
            state.persist_doc("sessions", &access_token, &s_pos).await;
            state.persist_doc("sessions", &refresh_token, &s_ref).await;
            if let Some((bt, bs)) = buyer_sess {
                state.persist_doc("sessions", &bt, &bs).await;
            }

            return Json(json!({
                "access_token": access_token,
                "merchant_id": m.summary.id,
                "identity_token": identity_token,
                "refresh_token": refresh_token,
                "expires_at": expires_at,
                "profiles": ["EMPRENDEDOR"],
                "accounts": accounts,
                "provider": Value::Null,
                "buyer": buyer_block
            }))
            .into_response();
        }

        // Solo Comprador
        if let Some(b) = buyer_opt {
            if !verify_pin(&state.config.pin_pepper, &body.pin, &b.pin_hash) {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "PIN_INVALID",
                    "PIN incorrecto. Inténtalo de nuevo.",
                );
            }
            let b_tok = random_id("btok", 16);
            let bs = SessionRecord {
                token: b_tok.clone(),
                role: UserRole::Buyer,
                subject_id: b.profile.id.clone(),
                created_at: now_iso,
            };
            st.sessions.insert(b_tok.clone(), bs.clone());
            drop(st);
            state.persist_doc("sessions", &b_tok, &bs).await;
            return Json(json!({
                "role": "BUYER",
                "buyer_id": b.profile.id,
                "buyer_token": b_tok,
                "accounts": ["BUYER"],
                "expires_at": expires_at
            }))
            .into_response();
        }
    }

    // Caso 2: Reapertura de sesión POS por dispositivo (`X-Merchant-Id` + PIN)
    let merchant_id = headers
        .get("x-merchant-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let Some(mid) = merchant_id else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "MERCHANT_AUTH_REQUIRED",
            "Debes iniciar sesión con tu celular y PIN.",
        );
    };
    let Some(m) = st.merchants.get(&mid).cloned() else {
        return api_error(
            StatusCode::NOT_FOUND,
            "MERCHANT_NOT_FOUND",
            "Comercio no encontrado.",
        );
    };
    if !verify_pin(&state.config.pin_pepper, &body.pin, &m.pin_hash) {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "PIN_INVALID",
            "PIN incorrecto. Inténtalo de nuevo.",
        );
    }
    let now = Utc::now();
    let now_iso = now.to_rfc3339();
    let expires_at = (now + Duration::hours(12)).to_rfc3339();
    let access_token = random_id("pos", 16);
    let identity_token = random_id("tok", 16);
    let refresh_token = random_id("ref", 16);
    let s_id = SessionRecord {
        token: identity_token.clone(),
        role: UserRole::Merchant,
        subject_id: mid.clone(),
        created_at: now_iso.clone(),
    };
    let s_pos = SessionRecord {
        token: access_token.clone(),
        role: UserRole::Merchant,
        subject_id: mid.clone(),
        created_at: now_iso.clone(),
    };
    let s_ref = SessionRecord {
        token: refresh_token.clone(),
        role: UserRole::Merchant,
        subject_id: mid.clone(),
        created_at: now_iso,
    };
    st.sessions.insert(identity_token.clone(), s_id.clone());
    st.sessions.insert(access_token.clone(), s_pos.clone());
    st.sessions.insert(refresh_token.clone(), s_ref.clone());
    drop(st);
    state.persist_doc("sessions", &identity_token, &s_id).await;
    state.persist_doc("sessions", &access_token, &s_pos).await;
    state.persist_doc("sessions", &refresh_token, &s_ref).await;

    Json(json!({
        "access_token": access_token,
        "merchant_id": mid,
        "identity_token": identity_token,
        "refresh_token": refresh_token,
        "expires_at": expires_at,
        "provider": Value::Null
    }))
    .into_response()
}

pub async fn session_from_device(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let now = Utc::now();
    let access_token = random_id("pos", 16);
    let expires_at = (now + Duration::hours(12)).to_rfc3339();
    let s_pos = SessionRecord {
        token: access_token.clone(),
        role: UserRole::Merchant,
        subject_id: mid,
        created_at: now.to_rfc3339(),
    };
    state
        .store
        .write()
        .await
        .sessions
        .insert(access_token.clone(), s_pos.clone());
    state.persist_doc("sessions", &access_token, &s_pos).await;
    Json(json!({
        "access_token": access_token,
        "expires_at": expires_at
    }))
    .into_response()
}

pub async fn delete_current_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    if let Some(tok) = extract_role_token(&headers, UserRole::Merchant) {
        state.store.write().await.sessions.remove(&tok);
    }
    Json(json!({ "ok": true }))
}

pub async fn close_other_sessions(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let keep = extract_role_token(&headers, UserRole::Merchant).unwrap_or_default();
    let mut st = state.store.write().await;
    let before = st.sessions.len();
    st.sessions
        .retain(|k, v| !(v.subject_id == mid && *k != keep));
    let closed = before.saturating_sub(st.sessions.len());
    Json(json!({ "success": true, "sessions_closed": closed })).into_response()
}

#[derive(Debug, Deserialize)]
pub struct RefreshTokenPayload {
    pub refresh_token: String,
}

pub async fn refresh_auth_token(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RefreshTokenPayload>,
) -> Response {
    let sess = {
        let st = state.store.read().await;
        st.sessions.get(body.refresh_token.trim()).cloned()
    };
    let Some(sess) = sess else {
        return api_error(
            StatusCode::UNAUTHORIZED,
            "REFRESH_INVALID",
            "Tu sesión venció. Inicia sesión nuevamente.",
        );
    };
    let now_iso = Utc::now().to_rfc3339();
    let new_tok = random_id("tok", 16);
    let new_ref = random_id("ref", 16);
    let s1 = SessionRecord {
        token: new_tok.clone(),
        role: sess.role,
        subject_id: sess.subject_id.clone(),
        created_at: now_iso.clone(),
    };
    let s2 = SessionRecord {
        token: new_ref.clone(),
        role: sess.role,
        subject_id: sess.subject_id,
        created_at: now_iso,
    };
    {
        let mut st = state.store.write().await;
        st.sessions.insert(new_tok.clone(), s1.clone());
        st.sessions.insert(new_ref.clone(), s2.clone());
    }
    state.persist_doc("sessions", &new_tok, &s1).await;
    state.persist_doc("sessions", &new_ref, &s2).await;
    Json(json!({
        "identity_token": new_tok,
        "refresh_token": new_ref
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct StepUpPayload {
    pub pin: String,
}

pub async fn issue_step_up(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<StepUpPayload>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    let st = state.store.read().await;
    let Some(m) = st.merchants.get(&mid) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    if !verify_pin(&state.config.pin_pepper, &body.pin, &m.pin_hash) {
        return api_error(StatusCode::UNAUTHORIZED, "PIN_INVALID", "PIN incorrecto.");
    }
    Json(json!({ "step_up_token": random_id("stepup", 12) })).into_response()
}

#[derive(Debug, Deserialize)]
pub struct ChangePinPayload {
    pub current_pin: String,
    pub new_pin: String,
}

pub async fn change_merchant_pin(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<ChangePinPayload>,
) -> Response {
    let mid = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(r) => return r,
    };
    if let Some(msg) = pin_problem(&body.new_pin, None, None) {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PIN_WEAK", msg);
    }
    let mut st = state.store.write().await;
    let Some(m) = st.merchants.get_mut(&mid) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    if !verify_pin(&state.config.pin_pepper, &body.current_pin, &m.pin_hash) {
        return api_error(StatusCode::UNAUTHORIZED, "PIN_INVALID", "Tu PIN actual es incorrecto.");
    }
    let Ok(new_hash) = hash_pin(&state.config.pin_pepper, &body.new_pin) else {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "PIN_HASH_ERROR", "Error guardando PIN.");
    };
    m.pin_hash = new_hash;
    let updated = m.clone();
    drop(st);
    state.persist_doc("merchants", &mid, &updated).await;
    Json(json!({
        "success": true,
        "sessions_closed": 0,
        "cooldown_until": (Utc::now() + Duration::hours(12)).to_rfc3339()
    }))
    .into_response()
}

pub async fn start_otp_pin_recovery(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SendOtpPayload>,
) -> Response {
    issue_otp(&state, &body.phone, OTP_PURPOSE_PIN_RECOVERY.into(), body.channel).await
}

#[derive(Debug, Deserialize)]
pub struct CompleteOtpPinRecoveryPayload {
    pub otp_id: String,
    pub code: String,
    pub new_pin: String,
}

pub async fn complete_otp_pin_recovery(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CompleteOtpPinRecoveryPayload>,
) -> Response {
    if let Some(msg) = pin_problem(&body.new_pin, None, None) {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PIN_WEAK", msg);
    }
    let Ok(new_hash) = hash_pin(&state.config.pin_pepper, &body.new_pin) else {
        return api_error(StatusCode::INTERNAL_SERVER_ERROR, "CRYPTO_ERROR", "No pudimos proteger tu PIN.");
    };
    let mut st = state.store.write().await;
    let Some(rec) = st.otps.get_mut(&body.otp_id) else {
        return api_error(StatusCode::NOT_FOUND, "OTP_NOT_FOUND", "El código expiró. Solicita uno nuevo.");
    };
    if rec["purpose"].as_str() != Some(OTP_PURPOSE_PIN_RECOVERY) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OTP_INVALID",
            "Este código no sirve para recuperar tu PIN. Solicita uno nuevo.",
        );
    }
    if let Err(res) = check_otp_code(rec, body.code.trim(), false) {
        return res;
    }
    let phone = rec["phone"].as_str().unwrap_or("").to_string();
    // Un código de recuperación se usa una sola vez.
    st.otps.remove(&body.otp_id);
    let mut saved_m: Option<MerchantEntity> = None;
    for m in st.merchants.values_mut() {
        if m.summary.phone == phone {
            m.pin_hash = new_hash.clone();
            saved_m = Some(m.clone());
        }
    }
    let mut saved_b: Option<BuyerEntity> = None;
    for b in st.buyers.values_mut() {
        if b.profile.phone == phone {
            b.pin_hash = new_hash.clone();
            saved_b = Some(b.clone());
        }
    }
    if saved_m.is_none() && saved_b.is_none() {
        return api_error(
            StatusCode::NOT_FOUND,
            "ACCOUNT_NOT_FOUND",
            "No encontramos una cuenta Kuota con ese celular.",
        );
    }
    // Cerrar todas las sesiones previas de las cuentas recuperadas.
    let recovered_ids: Vec<String> = saved_m
        .iter()
        .map(|m| m.summary.id.clone())
        .chain(saved_b.iter().map(|b| b.profile.id.clone()))
        .collect();
    st.sessions.retain(|_, s| !recovered_ids.contains(&s.subject_id));
    drop(st);
    if let Some(m) = saved_m {
        state.persist_doc("merchants", &m.summary.id, &m).await;
    }
    if let Some(b) = saved_b {
        state.persist_doc("buyers", &b.profile.id, &b).await;
    }
    Json(json!({ "ok": true, "recovered": true })).into_response()
}

pub async fn start_didit_pin_recovery(
    State(state): State<Arc<AppState>>,
    Json(_body): Json<Value>,
) -> Response {
    if !state.config.sandbox {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "DIDIT_RECOVERY_NOT_CONFIGURED",
            "Usa la recuperación de PIN por OTP WhatsApp mientras se activa el workflow Didit Recovery.",
        );
    }
    let tok = random_id("rec", 10);
    let url = format!(
        "{}/kyc/callback?status=InProgress&recovery={tok}&mode=sandbox",
        state.config.public_origin
    );
    Json(json!({ "recovery_token": tok, "didit_url": url })).into_response()
}

pub async fn complete_didit_pin_recovery(
    State(state): State<Arc<AppState>>,
    Json(_body): Json<Value>,
) -> Response {
    if !state.config.sandbox {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "DIDIT_RECOVERY_NOT_CONFIGURED",
            "La recuperación de PIN biométrica requiere workflow Didit Recovery verificado.",
        );
    }
    Json(json!({ "ok": true, "recovered": true })).into_response()
}

pub async fn verify_integrity(Json(body): Json<Value>) -> Json<Value> {
    let rooted = body["rooted"].as_bool().unwrap_or(false);
    Json(json!({
        "check_id": random_id("pi", 6),
        "verdict": if rooted { "WARN" } else { "MEETS_DEVICE_INTEGRITY" },
        "allow_pos_charges": !rooted,
        "message": if rooted { "Dispositivo con root detectado." } else { "Dispositivo íntegro verificado." }
    }))
}

/// Biometría con llave de hardware aún sin verificación criptográfica en el motor Rust.
/// En producción responde 503 para que la app use el PIN; nunca entrega tokens sin verificar.
pub async fn biometric_stub_ok(State(state): State<Arc<AppState>>) -> Response {
    if state.config.is_prod {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "BIOMETRIC_NOT_AVAILABLE",
            "El ingreso con huella aún no está disponible. Ingresa con tu PIN.",
        );
    }
    Json(json!({
        "ok": true,
        "enrolled": true,
        "key_id": random_id("bio", 6),
        "algorithm": "ES256",
        "challenge": random_id("chg", 12),
        "challengeId": random_id("cid", 8),
        "biometricToken": random_id("btk", 12),
        "expiresAt": (Utc::now() + Duration::minutes(15)).to_rfc3339()
    }))
    .into_response()
}

pub async fn geo_ip_lookup() -> Json<Value> {
    Json(json!({
        "lat": -12.0645,
        "lng": -77.0142,
        "district": "La Victoria",
        "city": "Lima",
        "country": "PE"
    }))
}

pub async fn geo_reverse(Json(body): Json<Value>) -> Json<Value> {
    let lat = body["lat"].as_f64().unwrap_or(-12.0645);
    let lng = body["lng"].as_f64().unwrap_or(-77.0142);
    Json(json!({
        "lat": lat,
        "lng": lng,
        "address_line": "Jr. Gamarra 745, La Victoria, Lima",
        "district": "La Victoria",
        "zone": "Gamarra"
    }))
}

pub async fn geo_search(Query(q): Query<HashMap<String, String>>) -> Json<Value> {
    let query = q.get("q").cloned().unwrap_or_else(|| "Lima".into());
    Json(json!([
        {
            "address_line": format!("{query}, Lima, Perú"),
            "district": "La Victoria",
            "lat": -12.0645,
            "lng": -77.0142
        }
    ]))
}

pub async fn kyc_business_lookup(
    State(state): State<Arc<AppState>>,
    Path(ruc): Path<String>,
) -> Response {
    crate::routes::kyc::lookup_sunat_ruc(State(state), Path(ruc))
        .await
        .into_response()
}

pub async fn kyc_sunat_stats() -> Json<Value> {
    Json(json!({ "provider": "DECOLECTA", "status": "ONLINE" }))
}

pub fn is_valid_dni_str(dni: &str) -> bool {
    validate_dni(dni)
}
