//! Envío real de códigos OTP (Meta WhatsApp Business Cloud API v21.0 + respaldo Twilio SMS opcional)
//! y protección contra abusos en `otp_send_log` (PostgreSQL + respaldo en memoria):
//! - Envío simulado SIEMPRE reporta `delivered: false` y `simulated: true`.
//! - En producción sin entrega real responde 502 `OTP_DELIVERY_FAILED` sin guardar OTP ni exponer `dev_code`.
//! - Topes por teléfono: 60 segundos entre envíos, 5 por hora y 10 por día (+ tope global diario).
//! - Respaldo a SMS apagado por defecto (`WHATSAPP_OTP_SMS_FALLBACK=0`) y nunca ante errores Meta 190/132001/131047/100.

use crate::db;
use crate::state::{AppState, OtpSendLogEntry};
use chrono::{DateTime, Duration, Utc};
use kuota_crypto::random_id;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const OTP_COOLDOWN_SECS: i64 = 60;
pub const OTP_MAX_PER_HOUR: usize = 5;
pub const OTP_MAX_PER_DAY: usize = 10;
pub const SMS_UNIT_COST_USD_MICROS: i64 = 60_000; // USD 0.06 conservador por SMS

const NON_FALLBACK_ERROR_CODES: &[&str] = &[
    "190",
    "132001",
    "131047",
    "100",
    "PROVIDER_NOT_CONFIGURED",
    "SIMULATED_SANDBOX",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessagingResult {
    pub delivered: bool,
    pub provider: String,
    pub simulated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OtpCapViolation {
    pub code: &'static str,
    pub message: String,
    pub retry_after_secs: u64,
}

fn to_e164_pe(phone: &str) -> String {
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() == 9 && digits.starts_with('9') {
        format!("51{digits}")
    } else {
        digits
    }
}

fn start_of_utc_day(now: DateTime<Utc>) -> DateTime<Utc> {
    now.date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("00:00:00 válido")
        .and_utc()
}

/// Evalúa los topes de OTP sobre el conjunto de eventos en memoria y conteos opcionales de PostgreSQL.
pub fn evaluate_otp_caps(
    phone: &str,
    now: DateTime<Utc>,
    memory_entries: &[OtpSendLogEntry],
    pg_counts: Option<(usize, usize, usize, Option<DateTime<Utc>>)>,
    global_daily_cap: usize,
) -> Result<(), OtpCapViolation> {
    let since_hour = now - Duration::hours(1);
    let since_day_rolling = now - Duration::hours(24);
    let since_utc_day = start_of_utc_day(now);

    let mut mem_hour = 0usize;
    let mut mem_day = 0usize;
    let mut mem_global_day = 0usize;
    let mut mem_latest: Option<DateTime<Utc>> = None;

    for entry in memory_entries {
        if entry.created_at >= since_utc_day {
            mem_global_day += 1;
        }
        if entry.phone != phone {
            continue;
        }
        if entry.created_at >= since_day_rolling {
            mem_day += 1;
        }
        if entry.created_at >= since_hour {
            mem_hour += 1;
        }
        if mem_latest.is_none_or(|prev| entry.created_at > prev) {
            mem_latest = Some(entry.created_at);
        }
    }

    let (pg_hour, pg_day, pg_global, pg_latest) = pg_counts.unwrap_or((0, 0, 0, None));
    let hour_count = mem_hour.max(pg_hour);
    let day_count = mem_day.max(pg_day);
    let global_count = mem_global_day.max(pg_global);
    let latest_send = match (mem_latest, pg_latest) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };

    if hour_count >= OTP_MAX_PER_HOUR {
        return Err(OtpCapViolation {
            code: "OTP_HOURLY_CAP",
            message: "Superaste el máximo de 5 códigos por hora para este celular. Intenta más tarde.".into(),
            retry_after_secs: 3600,
        });
    }

    if day_count >= OTP_MAX_PER_DAY {
        return Err(OtpCapViolation {
            code: "OTP_DAILY_CAP",
            message: "Superaste el máximo de 10 códigos por día para este celular. Intenta mañana.".into(),
            retry_after_secs: 3600,
        });
    }

    if global_count >= global_daily_cap {
        return Err(OtpCapViolation {
            code: "OTP_GLOBAL_DAILY_CAP",
            message: "El servicio de verificación alcanzó su capacidad diaria. Intenta más tarde.".into(),
            retry_after_secs: 300,
        });
    }

    if let Some(last_ts) = latest_send {
        let elapsed = (now - last_ts).num_seconds();
        if elapsed < OTP_COOLDOWN_SECS {
            let remaining = (OTP_COOLDOWN_SECS - elapsed.max(0)).max(1) as u64;
            return Err(OtpCapViolation {
                code: "OTP_COOLDOWN",
                message: format!(
                    "Espera {remaining} segundos antes de solicitar otro código para este celular."
                ),
                retry_after_secs: remaining,
            });
        }
    }

    Ok(())
}

/// Verifica los topes por teléfono (60s, 5/h, 10/d) y global diario antes de enviar.
pub async fn check_otp_caps(state: &AppState, phone: &str) -> Result<(), OtpCapViolation> {
    let now = Utc::now();
    let pg_counts = if let Some(ref pool) = state.pg_pool {
        db::query_otp_cap_counts(pool, phone, now).await
    } else {
        None
    };
    let st = state.store.read().await;
    evaluate_otp_caps(
        phone,
        now,
        &st.otp_send_log,
        pg_counts,
        state.config.otp_global_daily_cap as usize,
    )
}

async fn check_sms_daily_budget(state: &AppState) -> (bool, i64) {
    let now = Utc::now();
    let since_utc_day = start_of_utc_day(now);
    let mem_spent: i64 = {
        let st = state.store.read().await;
        st.otp_send_log
            .iter()
            .filter(|e| e.provider == "TWILIO_SMS" && e.created_at >= since_utc_day)
            .map(|e| e.cost_usd_micros)
            .sum()
    };
    let pg_spent = if let Some(ref pool) = state.pg_pool {
        db::query_sms_daily_spent_micros(pool, since_utc_day)
            .await
            .unwrap_or(0)
    } else {
        0
    };
    let spent = mem_spent.max(pg_spent);
    let allowed = spent + SMS_UNIT_COST_USD_MICROS <= state.config.sms_daily_budget_usd_micros;
    (allowed, spent)
}

pub async fn record_otp_send(
    state: &AppState,
    phone: &str,
    ip: Option<&str>,
    purpose: &str,
    res: &MessagingResult,
) {
    let now = Utc::now();
    let cost_usd_micros = if res.delivered && res.provider == "TWILIO_SMS" {
        SMS_UNIT_COST_USD_MICROS
    } else {
        0
    };
    let entry = OtpSendLogEntry {
        id: random_id("osl", 8),
        phone: phone.to_string(),
        ip: ip.map(|s| s.to_string()),
        purpose: purpose.to_string(),
        provider: res.provider.clone(),
        delivered: res.delivered,
        error_code: res.error_code.clone(),
        cost_usd_micros,
        created_at: now,
    };

    {
        let mut st = state.store.write().await;
        st.otp_send_log.push(entry.clone());
        // Mantener acotado en memoria (últimas 48 h o 20,000 registros)
        if st.otp_send_log.len() > 20_000 {
            let cutoff = now - Duration::hours(48);
            st.otp_send_log.retain(|e| e.created_at >= cutoff);
        }
    }

    if let Some(ref pool) = state.pg_pool {
        db::insert_otp_send_log(pool, &entry).await;
    }
}

fn is_non_fallback_error(code: Option<&str>) -> bool {
    match code {
        Some(c) => NON_FALLBACK_ERROR_CODES.contains(&c),
        None => false,
    }
}

async fn send_whatsapp_otp(state: &AppState, phone: &str, code: &str) -> MessagingResult {
    let (Some(pid), Some(tok)) = (
        state.config.whatsapp_phone_number_id.as_deref(),
        state.config.whatsapp_access_token.as_deref(),
    ) else {
        if !state.config.is_prod && state.config.sandbox {
            return MessagingResult {
                delivered: false,
                provider: "SANDBOX".into(),
                simulated: true,
                error_code: Some("SIMULATED_SANDBOX".into()),
                error: None,
                message_id: Some(random_id("wa_sbx", 6)),
            };
        }
        return MessagingResult {
            delivered: false,
            provider: "META_WHATSAPP".into(),
            simulated: false,
            error_code: Some("PROVIDER_NOT_CONFIGURED".into()),
            error: Some("Meta WhatsApp Cloud API no está configurado.".into()),
            message_id: None,
        };
    };

    let to = to_e164_pe(phone);
    let base = state.config.whatsapp_graph_base_url.trim_end_matches('/');
    let url = format!("{base}/{pid}/messages");

    let payload = if state.config.whatsapp_otp_use_template {
        let mut components = vec![json!({
            "type": "body",
            "parameters": [{ "type": "text", "text": code }]
        })];
        if state.config.whatsapp_otp_template_has_button {
            components.push(json!({
                "type": "button",
                "sub_type": "url",
                "index": "0",
                "parameters": [{ "type": "text", "text": code }]
            }));
        }
        json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": to,
            "type": "template",
            "template": {
                "name": state.config.whatsapp_otp_template_name,
                "language": { "code": state.config.whatsapp_otp_template_lang },
                "components": components
            }
        })
    } else {
        json!({
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": to,
            "type": "text",
            "text": {
                "body": format!("Tu código de verificación Kuota es: {code}. Válido por 10 minutos. Nunca lo compartas con nadie.")
            }
        })
    };

    match state.http.post(&url).bearer_auth(tok).json(&payload).send().await {
        Ok(resp) => {
            let status = resp.status();
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            if status.is_success() {
                let message_id = body["messages"][0]["id"].as_str().map(|s| s.to_string());
                MessagingResult {
                    delivered: true,
                    provider: "META_WHATSAPP".into(),
                    simulated: false,
                    error_code: None,
                    error: None,
                    message_id,
                }
            } else {
                let meta_code = body["error"]["code"]
                    .as_i64()
                    .map(|c| c.to_string())
                    .or_else(|| body["error"]["code"].as_str().map(|s| s.to_string()))
                    .unwrap_or_else(|| format!("HTTP_{}", status.as_u16()));
                let meta_msg = body["error"]["message"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Meta Graph HTTP {}", status.as_u16()));
                tracing::warn!(
                    provider = "META_WHATSAPP",
                    error_code = %meta_code,
                    error = %meta_msg,
                    "Fallo enviando OTP por Meta WhatsApp Cloud API"
                );
                MessagingResult {
                    delivered: false,
                    provider: "META_WHATSAPP".into(),
                    simulated: false,
                    error_code: Some(meta_code),
                    error: Some(meta_msg),
                    message_id: None,
                }
            }
        }
        Err(err) => {
            tracing::warn!(error = %err, "Error de red enviando OTP por Meta WhatsApp Cloud API");
            MessagingResult {
                delivered: false,
                provider: "META_WHATSAPP".into(),
                simulated: false,
                error_code: Some("NETWORK_ERROR".into()),
                error: Some(err.to_string()),
                message_id: None,
            }
        }
    }
}

async fn send_twilio_sms_otp(state: &AppState, phone: &str, code: &str) -> MessagingResult {
    let (budget_ok, spent_micros) = check_sms_daily_budget(state).await;
    if !budget_ok {
        tracing::error!(
            spent_usd = (spent_micros as f64) / 1_000_000.0,
            budget_usd = (state.config.sms_daily_budget_usd_micros as f64) / 1_000_000.0,
            "[CRITICAL] Presupuesto diario de SMS alcanzado; envío detenido."
        );
        return MessagingResult {
            delivered: false,
            provider: "TWILIO_SMS".into(),
            simulated: false,
            error_code: Some("SMS_BUDGET_EXCEEDED".into()),
            error: Some("Presupuesto diario de SMS alcanzado.".into()),
            message_id: None,
        };
    }

    let (Some(sid), Some(auth), Some(from)) = (
        state.config.twilio_account_sid.as_deref(),
        state.config.twilio_auth_token.as_deref(),
        state.config.twilio_from_number.as_deref(),
    ) else {
        if !state.config.is_prod && state.config.sandbox {
            return MessagingResult {
                delivered: false,
                provider: "SANDBOX".into(),
                simulated: true,
                error_code: Some("SIMULATED_SANDBOX".into()),
                error: None,
                message_id: Some(random_id("sms_sbx", 6)),
            };
        }
        return MessagingResult {
            delivered: false,
            provider: "TWILIO_SMS".into(),
            simulated: false,
            error_code: Some("PROVIDER_NOT_CONFIGURED".into()),
            error: Some("Twilio SMS no está configurado.".into()),
            message_id: None,
        };
    };

    let to = format!("+{}", to_e164_pe(phone));
    let text = format!(
        "Tu código de verificación Kuota es: {code}. Válido por 10 minutos. Nunca lo compartas con nadie."
    );
    let base = state.config.twilio_api_base_url.trim_end_matches('/');
    let url = format!("{base}/Accounts/{sid}/Messages.json");

    match state
        .http
        .post(&url)
        .basic_auth(sid, Some(auth))
        .form(&[("To", to.as_str()), ("From", from), ("Body", text.as_str())])
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status();
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            if status.is_success() {
                MessagingResult {
                    delivered: true,
                    provider: "TWILIO_SMS".into(),
                    simulated: false,
                    error_code: None,
                    error: None,
                    message_id: body["sid"].as_str().map(|s| s.to_string()),
                }
            } else {
                let err_code = body["code"]
                    .as_i64()
                    .map(|c| c.to_string())
                    .or_else(|| body["code"].as_str().map(|s| s.to_string()))
                    .unwrap_or_else(|| format!("HTTP_{}", status.as_u16()));
                let err_msg = body["message"]
                    .as_str()
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Twilio HTTP {}", status.as_u16()));
                MessagingResult {
                    delivered: false,
                    provider: "TWILIO_SMS".into(),
                    simulated: false,
                    error_code: Some(err_code),
                    error: Some(err_msg),
                    message_id: None,
                }
            }
        }
        Err(err) => MessagingResult {
            delivered: false,
            provider: "TWILIO_SMS".into(),
            simulated: false,
            error_code: Some("NETWORK_ERROR".into()),
            error: Some(err.to_string()),
            message_id: None,
        },
    }
}

/// Envía el OTP por WhatsApp (o SMS si se solicitó explícitamente).
/// Respaldo a SMS solo si `WHATSAPP_OTP_SMS_FALLBACK=1` y el error no es de configuración ni código Meta 190/132001/131047/100.
pub async fn send_otp_message(
    state: &AppState,
    phone: &str,
    code: &str,
    channel: &str,
) -> MessagingResult {
    if channel.eq_ignore_ascii_case("SMS") {
        return send_twilio_sms_otp(state, phone, code).await;
    }

    let wa = send_whatsapp_otp(state, phone, code).await;
    if wa.delivered {
        return wa;
    }

    if !state.config.whatsapp_otp_sms_fallback
        || wa.simulated
        || is_non_fallback_error(wa.error_code.as_deref())
    {
        return wa;
    }

    send_twilio_sms_otp(state, phone, code).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_entry(phone: &str, ts: DateTime<Utc>) -> OtpSendLogEntry {
        OtpSendLogEntry {
            id: "osl_test".into(),
            phone: phone.into(),
            ip: None,
            purpose: "REGISTER".into(),
            provider: "META_WHATSAPP".into(),
            delivered: true,
            error_code: None,
            cost_usd_micros: 0,
            created_at: ts,
        }
    }

    #[test]
    fn enforces_60s_cooldown_per_phone() {
        let now = Utc::now();
        let entries = vec![mk_entry("988111222", now - Duration::seconds(20))];

        let err = evaluate_otp_caps("988111222", now, &entries, None, 2000).unwrap_err();
        assert_eq!(err.code, "OTP_COOLDOWN");
        assert!(err.retry_after_secs >= 39 && err.retry_after_secs <= 41);

        // Otro teléfono no se ve afectado
        assert!(evaluate_otp_caps("988333444", now, &entries, None, 2000).is_ok());

        // Pasados 60 segundos se permite nuevamente
        let old = vec![mk_entry("988111222", now - Duration::seconds(61))];
        assert!(evaluate_otp_caps("988111222", now, &old, None, 2000).is_ok());
    }

    #[test]
    fn enforces_5_per_hour_cap_per_phone() {
        let now = Utc::now();
        let entries = vec![
            mk_entry("988111222", now - Duration::minutes(50)),
            mk_entry("988111222", now - Duration::minutes(40)),
            mk_entry("988111222", now - Duration::minutes(30)),
            mk_entry("988111222", now - Duration::minutes(20)),
            mk_entry("988111222", now - Duration::minutes(10)),
        ];
        let err = evaluate_otp_caps("988111222", now, &entries, None, 2000).unwrap_err();
        assert_eq!(err.code, "OTP_HOURLY_CAP");
    }

    #[test]
    fn enforces_10_per_day_cap_per_phone() {
        let now = Utc::now();
        // 10 envíos repartidos en las últimas 12 horas (solo 2 en la última hora)
        let mut entries = Vec::new();
        for hours_ago in [12, 11, 10, 9, 8, 7, 6, 5] {
            entries.push(mk_entry("988111222", now - Duration::hours(hours_ago)));
        }
        entries.push(mk_entry("988111222", now - Duration::minutes(40)));
        entries.push(mk_entry("988111222", now - Duration::minutes(15)));
        assert_eq!(entries.len(), 10);

        let err = evaluate_otp_caps("988111222", now, &entries, None, 2000).unwrap_err();
        assert_eq!(err.code, "OTP_DAILY_CAP");
    }

    #[test]
    fn enforces_global_daily_cap() {
        let now = Utc::now();
        let entries = vec![
            mk_entry("988000001", now - Duration::minutes(5)),
            mk_entry("988000002", now - Duration::minutes(4)),
        ];
        let err = evaluate_otp_caps("988999999", now, &entries, None, 2).unwrap_err();
        assert_eq!(err.code, "OTP_GLOBAL_DAILY_CAP");
    }

    #[test]
    fn non_fallback_meta_errors_are_blocked_from_sms_fallback() {
        for code in ["190", "132001", "131047", "100", "PROVIDER_NOT_CONFIGURED"] {
            assert!(is_non_fallback_error(Some(code)));
        }
        assert!(!is_non_fallback_error(Some("131026")));
        assert!(!is_non_fallback_error(Some("HTTP_503")));
        assert!(!is_non_fallback_error(Some("NETWORK_ERROR")));
    }
}
