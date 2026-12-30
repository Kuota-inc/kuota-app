//! Rutas KYC Fase 2: Decolecta RENIEC/SUNAT (caché L1 memoria + L2 PostgreSQL 30 días)
//! + Didit Biometrics v3 (sesión + webhook HMAC-SHA256 `X-Signature-V2`, anti-suplantación `DNI_MISMATCH`
//! y guarda anti-downgrade P0-09 cuando un comercio ya está `APPROVED`).

use crate::db;
use crate::face_vision;
use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use kuota_core::{
    domain::{DniLookupResult, KycCapabilities, KycStatusRecord, RucLookupResult, UserRole},
    identity::{validate_dni, validate_ruc},
};
use kuota_crypto::{canonical_json, hmac_sha256_hex, random_id, safe_equal};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub async fn kyc_capabilities(State(state): State<Arc<AppState>>) -> Json<KycCapabilities> {
    Json(KycCapabilities {
        reniec_live: state.config.reniec_api_token.is_some(),
        reniec_provider: if state.config.reniec_api_token.is_some() {
            state.config.reniec_provider.clone()
        } else {
            "SANDBOX".into()
        },
        ocr_live: state.config.gemini_api_key.is_some(),
        ocr_provider: if state.config.gemini_api_key.is_some() {
            "GEMINI_VISION".into()
        } else {
            "GS1_LOCAL_GRAPH".into()
        },
        didit_live: state.config.didit_live(),
        face_match_enabled: state.config.face_match_enabled,
        face_match_mode: state.config.face_match_mode.clone(),
        whatsapp_live: state.config.whatsapp_live(),
        pay360_live: state.config.pay360_api_key.is_some(),
        postgres_live: state.pg_pool.is_some(),
        migrations_applied: state.migrations_applied.load(std::sync::atomic::Ordering::Relaxed),
        sandbox: state.config.sandbox,
    })
}

pub async fn lookup_reniec_dni(
    State(state): State<Arc<AppState>>,
    Path(raw_dni): Path<String>,
) -> Response {
    let dni: String = raw_dni.chars().filter(|c| c.is_ascii_digit()).collect();
    if !validate_dni(&dni) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "DNI_INVALID",
            "El DNI debe tener exactamente 8 dígitos numéricos.",
        );
    }

    // L1: caché en memoria
    {
        let st = state.store.read().await;
        if let Some(hit) = st.reniec_cache.get(&dni) {
            let mut out = hit.clone();
            out.cached = true;
            return Json(out).into_response();
        }
    }

    // L2: caché PostgreSQL (30 días)
    if let Some(ref pool) = state.pg_pool
        && let Some(hit) = db::lookup_reniec_cache(pool, &dni).await
    {
        state
            .store
            .write()
            .await
            .reniec_cache
            .insert(dni.clone(), hit.clone());
        return Json(hit).into_response();
    }

    // Proveedor en vivo (Decolecta / apis.net.pe / Factiliza)
    if let Some(ref token) = state.config.reniec_api_token {
        let url = match state.config.reniec_provider.as_str() {
            "APISNET" => format!("https://api.apis.net.pe/v2/reniec/dni?numero={dni}"),
            "FACTILIZA" => format!("https://api.factiliza.com/v1/dni/info/{dni}"),
            _ => format!("https://api.decolecta.com/v1/reniec/dni?numero={dni}"),
        };
        match state
            .http
            .get(&url)
            .bearer_auth(token)
            .header("Accept", "application/json")
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(json_val) = resp.json::<Value>().await {
                    let root = json_val.get("data").filter(|d| d.is_object()).unwrap_or(&json_val);
                    let pick = |keys: &[&str]| -> String {
                        keys.iter()
                            .find_map(|k| root.get(*k).and_then(|v| v.as_str()))
                            .unwrap_or("")
                            .trim()
                            .to_uppercase()
                    };
                    let nombres = pick(&["nombres", "first_name", "names"]);
                    let ap_pat = pick(&["apellido_paterno", "apellidoPaterno", "first_last_name"]);
                    let ap_mat = pick(&["apellido_materno", "apellidoMaterno", "second_last_name"]);
                    let full = {
                        let raw_full = pick(&["nombre_completo", "nombreCompleto", "full_name"]);
                        if !raw_full.is_empty() {
                            raw_full
                        } else {
                            [nombres.as_str(), ap_pat.as_str(), ap_mat.as_str()]
                                .into_iter()
                                .filter(|s| !s.is_empty())
                                .collect::<Vec<_>>()
                                .join(" ")
                        }
                    };
                    if full.len() >= 3 {
                        let out = DniLookupResult {
                            dni: dni.clone(),
                            nombres,
                            apellido_paterno: ap_pat,
                            apellido_materno: ap_mat,
                            full_name: full,
                            source: state.config.reniec_provider.clone(),
                            verified: true,
                            cached: false,
                        };
                        state
                            .store
                            .write()
                            .await
                            .reniec_cache
                            .insert(dni, out.clone());
                        if let Some(ref pool) = state.pg_pool {
                            db::persist_reniec_cache(pool, &out).await;
                        }
                        return Json(out).into_response();
                    }
                }
                return api_error(
                    StatusCode::NOT_FOUND,
                    "DNI_NOT_FOUND",
                    "No encontramos datos oficiales para ese DNI en el padrón RENIEC.",
                );
            }
            Ok(resp) if resp.status() == StatusCode::NOT_FOUND || resp.status() == StatusCode::UNPROCESSABLE_ENTITY => {
                return api_error(
                    StatusCode::NOT_FOUND,
                    "DNI_NOT_FOUND",
                    "No encontramos ese DNI en el padrón RENIEC.",
                );
            }
            Ok(resp) => {
                return api_error(
                    StatusCode::BAD_GATEWAY,
                    "RENIEC_UNAVAILABLE",
                    format!("El proveedor RENIEC respondió HTTP {}.", resp.status()),
                );
            }
            Err(err) => {
                return api_error(
                    StatusCode::BAD_GATEWAY,
                    "RENIEC_UNAVAILABLE",
                    format!("No se pudo consultar RENIEC: {err}"),
                );
            }
        }
    }

    if !state.config.sandbox {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "RENIEC_NOT_CONFIGURED",
            "Configura KUOTA_RENIEC_API_TOKEN para consultar RENIEC en vivo.",
        );
    }

    // Respuesta determinista de sandbox local
    let (nombres, ap_pat, ap_mat) = match dni.as_str() {
        "45123890" => ("JOSE MANUEL", "GONZALES", "QUISPE"),
        "46223344" => ("LUCIA ELENA", "PAREDES", "ROJAS"),
        _ => ("CIUDADANO DEMO", "KUOTA", "PERU"),
    };
    let out = DniLookupResult {
        dni: dni.clone(),
        nombres: nombres.into(),
        apellido_paterno: ap_pat.into(),
        apellido_materno: ap_mat.into(),
        full_name: format!("{nombres} {ap_pat} {ap_mat}"),
        source: "SANDBOX".into(),
        verified: true,
        cached: false,
    };
    state
        .store
        .write()
        .await
        .reniec_cache
        .insert(dni, out.clone());
    Json(out).into_response()
}

pub async fn lookup_sunat_ruc(
    State(state): State<Arc<AppState>>,
    Path(raw_ruc): Path<String>,
) -> Response {
    let ruc: String = raw_ruc.chars().filter(|c| c.is_ascii_digit()).collect();
    if !validate_ruc(&ruc) {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RUC_INVALID",
            "El RUC debe tener 11 dígitos válidos según el algoritmo módulo 11 de SUNAT.",
        );
    }

    if let Some(ref token) = state.config.reniec_api_token {
        let url = format!("https://api.decolecta.com/v1/sunat/ruc?numero={ruc}");
        if let Ok(resp) = state
            .http
            .get(&url)
            .bearer_auth(token)
            .header("Accept", "application/json")
            .send()
            .await
            && resp.status().is_success()
            && let Ok(v) = resp.json::<Value>().await
        {
            let root = v.get("data").filter(|d| d.is_object()).unwrap_or(&v);
            let razon = root
                .get("razon_social")
                .or_else(|| root.get("nombre"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if !razon.is_empty() {
                return Json(RucLookupResult {
                    ruc,
                    razon_social: razon,
                    estado: root
                        .get("estado")
                        .and_then(|x| x.as_str())
                        .unwrap_or("ACTIVO")
                        .into(),
                    condicion: root
                        .get("condicion")
                        .and_then(|x| x.as_str())
                        .unwrap_or("HABIDO")
                        .into(),
                    direccion: root
                        .get("direccion")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string()),
                    source: "DECOLECTA_SUNAT".into(),
                    verified: true,
                })
                .into_response();
            }
        }
    }

    let razon = match ruc.as_str() {
        "20131312955" => "MODA GAMARRA STUDIO S.A.C.",
        "20601234561" => "CAFE Y TOSTADURIA BARRANCO E.I.R.L.",
        _ if ruc.starts_with("20") => "COMERCIO VERIFICADO KUOTA S.A.C.",
        _ => "PERSONA NATURAL CON NEGOCIO KUOTA",
    };

    Json(RucLookupResult {
        ruc,
        razon_social: razon.into(),
        estado: "ACTIVO".into(),
        condicion: "HABIDO".into(),
        direccion: Some("Jr. Gamarra 742, La Victoria, Lima".into()),
        source: if state.config.reniec_api_token.is_some() {
            "DECOLECTA_FALLBACK".into()
        } else {
            "SANDBOX".into()
        },
        verified: true,
    })
    .into_response()
}

pub async fn get_my_kyc(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let st = state.store.read().await;
    let rec = st
        .kyc_by_merchant
        .get(&merchant_id)
        .cloned()
        .unwrap_or_else(|| KycStatusRecord {
            merchant_id,
            status: "NOT_STARTED".into(),
            provider: if state.config.didit_live() {
                "DIDIT".into()
            } else {
                "SANDBOX".into()
            },
            session_id: None,
            verification_url: None,
            decision_reason: None,
            verified_dni: None,
            verified_name: None,
            face_second_opinion: None,
            updated_at: Utc::now().to_rfc3339(),
        });
    Json(rec).into_response()
}

pub async fn start_my_kyc(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };

    let (merchant_dni, already_approved) = {
        let st = state.store.read().await;
        let dni = st
            .merchants
            .get(&merchant_id)
            .map(|m| m.summary.dni.clone())
            .unwrap_or_default();
        let approved = st
            .kyc_by_merchant
            .get(&merchant_id)
            .is_some_and(|k| k.status == "APPROVED");
        (dni, approved)
    };

    if already_approved {
        let st = state.store.read().await;
        return Json(st.kyc_by_merchant[&merchant_id].clone()).into_response();
    }

    // P0-8: Topes diarios de gasto en Didit por comercio (24 h) y global (día UTC).
    if state.config.didit_live() {
        let now = Utc::now();
        let since_24h = now - Duration::hours(24);
        let today_utc = now.date_naive();
        let mut st = state.store.write().await;
        let merchant_used = st
            .didit_usage_log
            .iter()
            .filter(|(mk, ts)| mk == &merchant_id && *ts >= since_24h)
            .count();
        if merchant_used >= state.config.didit_per_merchant_daily_cap {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "DIDIT_MERCHANT_CAP_EXCEEDED",
                "Límite de verificaciones Didit alcanzado para este comerciante.",
            );
        }
        let global_used = st
            .didit_usage_log
            .iter()
            .filter(|(_, ts)| ts.date_naive() == today_utc)
            .count();
        if global_used >= state.config.didit_global_daily_cap {
            return api_error(
                StatusCode::TOO_MANY_REQUESTS,
                "DIDIT_GLOBAL_CAP_EXCEEDED",
                "Capacidad de verificaciones del día agotada. Intenta mañana.",
            );
        }
        st.didit_usage_log.push((merchant_id.clone(), now));
    }

    let now_iso = Utc::now().to_rfc3339();
    let callback = state
        .config
        .didit_callback_url
        .clone()
        .unwrap_or_else(|| format!("{}/kyc/callback", state.config.public_origin));

    let (provider, session_id, verification_url) = if let (Some(api_key), Some(wf_id)) =
        (&state.config.didit_api_key, &state.config.didit_workflow_id)
    {
        let payload = json!({
            "workflow_id": wf_id,
            "vendor_data": merchant_id,
            "callback": callback,
            "language": "es",
            "expected_details": { "document_number": merchant_dni }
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
                let sid = body["session_id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| random_id("didit", 6));
                let url = body["url"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{callback}?session_id={sid}"));
                ("DIDIT".to_string(), sid, url)
            }
            Ok(resp) => {
                return api_error(
                    StatusCode::BAD_GATEWAY,
                    "DIDIT_UPSTREAM_ERROR",
                    format!("Didit devolvió HTTP {} al crear la sesión KYC.", resp.status()),
                );
            }
            Err(err) => {
                return api_error(
                    StatusCode::BAD_GATEWAY,
                    "DIDIT_UNREACHABLE",
                    format!("No se pudo conectar con Didit: {err}"),
                );
            }
        }
    } else {
        let sid = random_id("didit_sbx", 6);
        let url = format!("{callback}?session_id={sid}&mode=sandbox");
        ("SANDBOX".to_string(), sid, url)
    };

    let record = KycStatusRecord {
        merchant_id: merchant_id.clone(),
        status: "IN_PROGRESS".into(),
        provider,
        session_id: Some(session_id.clone()),
        verification_url: Some(verification_url),
        decision_reason: None,
        verified_dni: None,
        verified_name: None,
        face_second_opinion: None,
        updated_at: now_iso.clone(),
    };

    {
        let mut st = state.store.write().await;
        st.kyc_by_merchant.insert(merchant_id.clone(), record.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "KYC_SESSION_STARTED",
            &session_id,
            now_iso,
        );
    }

    (StatusCode::CREATED, Json(record)).into_response()
}

#[derive(Debug, Deserialize)]
struct DiditWebhookPayload {
    event_id: Option<String>,
    session_id: String,
    status: String,
    vendor_data: Option<String>,
    decision: Option<Value>,
}

fn verify_didit_signature(raw_body: &str, headers: &HeaderMap, secret: &str) -> bool {
    let Some(ts_str) = headers.get("x-timestamp").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(ts) = ts_str.trim().parse::<i64>() else {
        return false;
    };
    let now_secs = Utc::now().timestamp();
    if (now_secs - ts).abs() > 300 {
        return false;
    }

    let Ok(parsed) = serde_json::from_str::<Value>(raw_body) else {
        return false;
    };
    let canonical = canonical_json(&parsed);
    let expected_v2 = hmac_sha256_hex(secret, canonical.as_bytes());
    let expected_v1 = hmac_sha256_hex(secret, raw_body.as_bytes());

    let check_hdr = |name: &str, expected: &str| -> bool {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|sig| safe_equal(sig.trim(), expected))
    };

    check_hdr("x-signature-v2", &expected_v2)
        || check_hdr("x-signature-v2-previous", &expected_v2)
        || check_hdr("x-signature", &expected_v1)
        || check_hdr("x-signature-previous", &expected_v1)
}

pub async fn didit_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let raw_str = match std::str::from_utf8(&body) {
        Ok(s) => s,
        Err(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "INVALID_UTF8",
                "El webhook de Didit debe ser UTF-8 válido.",
            );
        }
    };

    if let Some(ref secret) = state.config.didit_webhook_secret {
        if !verify_didit_signature(raw_str, &headers, secret) {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "DIDIT_SIGNATURE_INVALID",
                "Firma HMAC-SHA256 o X-Timestamp de Didit inválida.",
            );
        }
    } else if !state.config.sandbox {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "DIDIT_WEBHOOK_SECRET_MISSING",
            "DIDIT_WEBHOOK_SECRET es obligatorio fuera de sandbox.",
        );
    }

    let payload: DiditWebhookPayload = match serde_json::from_str(raw_str) {
        Ok(p) => p,
        Err(err) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "INVALID_PAYLOAD",
                format!("Payload Didit inválido: {err}"),
            );
        }
    };

    let event_id = payload
        .event_id
        .unwrap_or_else(|| format!("{}:{}", payload.session_id, payload.status));
    let now_iso = Utc::now().to_rfc3339();

    let (merchant_id_opt, updated_record) = {
        let mut st = state.store.write().await;
        if st.kyc_webhook_events.contains(&event_id) {
            return Json(json!({ "ok": true, "duplicate": true })).into_response();
        }
        st.kyc_webhook_events.insert(event_id.clone());

        let merchant_id = payload.vendor_data.clone().or_else(|| {
            st.kyc_by_merchant
                .values()
                .find(|k| k.session_id.as_deref() == Some(payload.session_id.as_str()))
                .map(|k| k.merchant_id.clone())
        });

        let Some(mid) = merchant_id else {
            return Json(json!({ "ok": true, "ignored": "UNKNOWN_SESSION" })).into_response();
        };

        // Guarda P0-09: un comercio ya APPROVED jamás puede ser degradado por webhooks tardíos/reintentados
        if let Some(existing) = st.kyc_by_merchant.get(&mid)
            && existing.status == "APPROVED"
        {
            return Json(json!({
                "ok": true,
                "status": "APPROVED",
                "guarded": "ALREADY_APPROVED_NO_DOWNGRADE"
            }))
            .into_response();
        }

        let registered_dni = st
            .merchants
            .get(&mid)
            .map(|m| m.summary.dni.clone())
            .unwrap_or_default();

        // Extraer DNI y nombre desde el bloque `decision.id_verifications[0]` de Didit
        let id_check = payload
            .decision
            .as_ref()
            .and_then(|d| d.get("id_verifications"))
            .and_then(|a| a.as_array())
            .and_then(|a| a.first());
        let extracted_dni = id_check
            .and_then(|c| c.get("document_number").or_else(|| c.get("personal_number")))
            .and_then(|v| v.as_str())
            .map(|s| s.chars().filter(|c| c.is_ascii_digit()).collect::<String>())
            .filter(|s| !s.is_empty());
        let extracted_name = id_check
            .and_then(|c| c.get("full_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let incoming_status = payload.status.trim().to_uppercase();
        let (mut final_status, mut reason) = if incoming_status == "APPROVED" {
            if let Some(ref doc_dni) = extracted_dni
                && !registered_dni.is_empty()
                && doc_dni != &registered_dni
            {
                (
                    "DECLINED".to_string(),
                    Some(format!(
                        "DNI_MISMATCH: documento {doc_dni} no coincide con DNI registrado {registered_dni}"
                    )),
                )
            } else {
                ("APPROVED".to_string(), Some("VERIFIED_BIOMETRIC_MATCH".into()))
            }
        } else if matches!(incoming_status.as_str(), "DECLINED" | "REJECTED" | "EXPIRED") {
            ("DECLINED".to_string(), Some(incoming_status))
        } else {
            ("IN_PROGRESS".to_string(), Some(incoming_status))
        };

        // Segunda opinión facial (DeepFace): nunca reemplaza Didit, nunca aprueba sola,
        // nunca altera en shadow y en enforce solo puede escalar APPROVED -> IN_REVIEW.
        let second_opinion = st.face_verifications.get(&mid).cloned();
        let (adj_status, adj_reason) = face_vision::apply_second_opinion(
            &final_status,
            reason,
            second_opinion.as_ref(),
            &state.config.face_match_mode,
        );
        final_status = adj_status;
        reason = adj_reason;

        let rec = KycStatusRecord {
            merchant_id: mid.clone(),
            status: final_status.clone(),
            provider: if state.config.didit_live() {
                "DIDIT".into()
            } else {
                "SANDBOX".into()
            },
            session_id: Some(payload.session_id.clone()),
            verification_url: st
                .kyc_by_merchant
                .get(&mid)
                .and_then(|k| k.verification_url.clone()),
            decision_reason: reason,
            verified_dni: extracted_dni,
            verified_name: extracted_name,
            face_second_opinion: second_opinion,
            updated_at: now_iso.clone(),
        };
        st.kyc_by_merchant.insert(mid.clone(), rec.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "DIDIT_WEBHOOK",
            &payload.session_id,
            &format!("KYC_{final_status}"),
            &mid,
            now_iso,
        );
        (Some(mid), Some(rec))
    };

    if let Some(ref pool) = state.pg_pool {
        db::persist_kyc_webhook_event(pool, &event_id, &payload.session_id, &payload.status).await;
    }

    if let (Some(mid), Some(rec)) = (merchant_id_opt, updated_record) {
        state
            .publish_sync(
                &mid,
                "kyc",
                "updated",
                rec.session_id.clone(),
                format!("Estado KYC actualizado a {}", rec.status),
                None,
            )
            .await;
        return Json(json!({ "ok": true, "kyc": rec })).into_response();
    }

    Json(json!({ "ok": true })).into_response()
}
