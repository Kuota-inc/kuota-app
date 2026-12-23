use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use chrono::Utc;
use futures_util::stream::Stream;
use kuota_core::{
    domain::{SaleRecord, SaleSource, SaleStatus, UserRole},
    format_soles,
    notification::{classify_payment_notification, NotificationChannel, PaymentDirection},
    pricing::{compute_fees, DEFAULT_FEE_BPS},
};
use kuota_crypto::{encrypt_secret, random_id};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio_stream::{wrappers::BroadcastStream, StreamExt};

#[derive(Debug, Deserialize)]
pub struct IngestNotificationRequest {
    pub app_package: String,
    pub title: String,
    pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct SyncStreamQuery {
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BillingUpdateRequest {
    pub billing_series: Option<String>,
    pub billing_enabled: Option<bool>,
    pub ose_provider: Option<String>,
    pub ose_api_url: Option<String>,
    pub ose_api_token: Option<String>,
    pub clear_ose: Option<bool>,
}

pub async fn list_sales(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let mut items: Vec<SaleRecord> = st
        .sales
        .iter()
        .filter(|s| s.merchant_id == merchant_id)
        .cloned()
        .collect();
    items.sort_by(|a, b| b.occurred_at.cmp(&a.occurred_at));
    if headers.contains_key("x-kuota-client") {
        return Json(items).into_response();
    }
    Json(json!({ "items": items })).into_response()
}

pub async fn sales_summary(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let mut total = 0i64;
    let mut validated_count = 0usize;
    let mut yape = 0i64;
    let mut plin = 0i64;
    let mut kuota_pay = 0i64;
    let mut agent = 0i64;
    let mut savings = 0i64;

    for s in st
        .sales
        .iter()
        .filter(|s| s.merchant_id == merchant_id && s.status == SaleStatus::Validated)
    {
        total += s.amount_cents;
        validated_count += 1;
        match s.source {
            SaleSource::Yape => yape += s.amount_cents,
            SaleSource::Plin | SaleSource::Bank => plin += s.amount_cents,
            SaleSource::PaymentLink => {
                kuota_pay += s.amount_cents;
                savings += compute_fees(s.amount_cents, DEFAULT_FEE_BPS).savings_vs_pos_cents;
            }
            SaleSource::AgentQr | SaleSource::AgentPos => agent += s.amount_cents,
            SaleSource::Cash => {}
        }
    }

    Json(json!({
        "period": "today",
        "total_revenue_cents": total,
        "total_cents": total,
        "validated_count": validated_count,
        "count": validated_count,
        "yape_cents": yape,
        "plin_cents": plin,
        "kuota_payments_cents": kuota_pay,
        "agent_cents": agent,
        "estimated_pos_savings_cents": savings,
        "by_channel": {
            "yape_plin_cents": yape + plin,
            "pos_cents": kuota_pay,
            "agent_cents": agent
        }
    }))
    .into_response()
}

pub async fn ingest_notification(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<IngestNotificationRequest>,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let cls = classify_payment_notification(&body.title, &body.text, &body.app_package);
    if cls.direction != PaymentDirection::Incoming {
        return (
            StatusCode::OK,
            Json(json!({
                "accepted": false,
                "classification": cls,
                "sale": Value::Null,
            })),
        )
            .into_response();
    }

    let source = match cls.channel {
        NotificationChannel::Yape => SaleSource::Yape,
        NotificationChannel::Plin => SaleSource::Plin,
        NotificationChannel::Bank => SaleSource::Bank,
    };
    let now_iso = Utc::now().to_rfc3339();
    let sale_id = random_id("sale", 6);
    let sale = SaleRecord {
        id: sale_id.clone(),
        merchant_id: merchant_id.clone(),
        source,
        status: SaleStatus::Validated,
        amount_cents: cls.amount_cents,
        fee_cents: 0,
        net_cents: cls.amount_cents,
        payer_name: if cls.payer_name.is_empty() {
            "Cliente verificado".into()
        } else {
            cls.payer_name.clone()
        },
        operation_ref: if cls.operation_ref.is_empty() {
            format!("VAL-{}", &sale_id[sale_id.len() - 6..].to_uppercase())
        } else {
            cls.operation_ref.clone()
        },
        security_code: cls.security_code.clone(),
        concept: format!("Validado vía {:?}", cls.channel),
        boleta_number: None,
        verified: true,
        occurred_at: now_iso.clone(),
    };

    {
        let mut st = state.store.write().await;
        st.sales.push(sale.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "SALE_VALIDATED_NOTIFICATION",
            &sale_id,
            now_iso,
        );
    }

    let msg = format!(
        "Te pagaron {} ({:?}) — {}",
        format_soles(sale.amount_cents),
        cls.channel,
        sale.payer_name
    );
    state
        .publish_sync(
            &merchant_id,
            "sales",
            "validated",
            Some(sale_id),
            msg,
            Some(sale.amount_cents),
        )
        .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "accepted": true,
            "classification": cls,
            "sale": sale,
        })),
    )
        .into_response()
}

pub async fn void_sale(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(sale_id): Path<String>,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut st = state.store.write().await;
    let Some(sale) = st
        .sales
        .iter_mut()
        .find(|s| s.id == sale_id && s.merchant_id == merchant_id)
    else {
        return api_error(StatusCode::NOT_FOUND, "SALE_NOT_FOUND", "Venta no encontrada.");
    };
    if sale.status == SaleStatus::Voided {
        return api_error(
            StatusCode::CONFLICT,
            "SALE_ALREADY_VOIDED",
            "Esta venta ya fue anulada previamente.",
        );
    }
    sale.status = SaleStatus::Voided;
    let updated = sale.clone();
    st.audit_chain.append(
        &state.config.audit_secret,
        "MERCHANT",
        &merchant_id,
        "SALE_VOIDED",
        &sale_id,
        Utc::now().to_rfc3339(),
    );
    drop(st);
    state
        .publish_sync(
            &merchant_id,
            "sales",
            "voided",
            Some(sale_id),
            format!("Venta anulada ({})", format_soles(updated.amount_cents)),
            Some(updated.amount_cents),
        )
        .await;
    Json(updated).into_response()
}

struct SseDropGuard {
    counter: Arc<AppState>,
}

impl Drop for SseDropGuard {
    fn drop(&mut self) {
        self.counter.active_sse.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Stream SSE nativo en Tokio capaz de 10,000+ conexiones concurrentes sin límites serverless.
pub async fn sync_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SyncStreamQuery>,
) -> Response {
    let mut eff_headers = headers;
    if let Some(tok) = query.token
        && !tok.trim().is_empty()
        && let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", tok.trim()))
    {
        eff_headers.insert(header::AUTHORIZATION, hv);
    }
    let merchant_id = match require_session(&state, &eff_headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };

    let current = state.active_sse.fetch_add(1, Ordering::Relaxed) + 1;
    if current > state.config.max_sse_connections {
        state.active_sse.fetch_sub(1, Ordering::Relaxed);
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "code": "SSE_CAPACITY_POLL_FALLBACK",
                "poll_url": "/api/v1/merchants/me/sync/state",
                "poll_interval_ms": 5000
            })),
        )
            .into_response();
    }

    let rx = state.sync_tx.subscribe();
    let version = state.sync_version.load(Ordering::Relaxed);
    let guard = SseDropGuard {
        counter: state.clone(),
    };

    let connected_payload = json!({
        "merchant_id": merchant_id,
        "version": version,
        "engine": "tokio-broadcast"
    })
    .to_string();

    let init_stream = futures_util::stream::once(async move {
        Ok::<Event, Infallible>(Event::default().event("connected").data(connected_payload))
    });

    let mid_filter = merchant_id.clone();
    let live_stream = BroadcastStream::new(rx).filter_map(move |item| {
        let _keep = &guard;
        match item {
            Ok(ev) if ev.merchant_id == mid_filter => {
                let data = serde_json::to_string(&ev).unwrap_or_default();
                Some(Ok::<Event, Infallible>(
                    Event::default().event("sync").data(data),
                ))
            }
            _ => None,
        }
    });

    let combined: std::pin::Pin<Box<dyn Stream<Item = Result<Event, Infallible>> + Send>> =
        Box::pin(init_stream.chain(live_stream));

    Sse::new(combined)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ping"))
        .into_response()
}

/// Polling condicional ETag / `304 Not Modified` para 10,000+ dispositivos.
pub async fn sync_state(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let ver = state.sync_version.load(Ordering::Relaxed);
    let etag = format!("\"sync-{merchant_id}-{ver}\"");
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag.as_str())
    {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, etag), (header::CACHE_CONTROL, "private, no-cache".into())],
        )
            .into_response();
    }
    let last_event = state
        .store
        .read()
        .await
        .last_event_by_merchant
        .get(&merchant_id)
        .cloned();
    (
        StatusCode::OK,
        [(header::ETAG, etag), (header::CACHE_CONTROL, "private, no-cache".into())],
        Json(json!({
            "merchant_id": merchant_id,
            "version": ver,
            "last_event": last_event,
        })),
    )
        .into_response()
}

pub async fn get_billing(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let Some(m) = st.merchants.get(&merchant_id) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    Json(json!({
        "ruc_verified": m.summary.ruc_verified,
        "billing_series": m.summary.billing_series,
        "billing_enabled": m.summary.billing_enabled,
        "ose_provider": m.ose_provider,
        "ose_api_url": m.ose_api_url,
        "ose_configured": m.summary.ose_configured,
    }))
    .into_response()
}

pub async fn update_billing(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<BillingUpdateRequest>,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut st = state.store.write().await;
    let Some(m) = st.merchants.get_mut(&merchant_id) else {
        return api_error(StatusCode::NOT_FOUND, "MERCHANT_NOT_FOUND", "Comercio no encontrado.");
    };
    if !m.summary.ruc_verified {
        return api_error(
            StatusCode::FORBIDDEN,
            "RUC_REQUIRED",
            "Necesitas RUC verificado para configurar boletas electrónicas SUNAT / OSE.",
        );
    }
    if let Some(series) = body.billing_series {
        let s = series.trim().to_uppercase();
        if s.len() == 4
            && (s.starts_with('B') || s.starts_with('F'))
            && s[1..].bytes().all(|b| b.is_ascii_digit())
        {
            m.summary.billing_series = s;
        }
    }
    if let Some(enabled) = body.billing_enabled {
        m.summary.billing_enabled = enabled;
    }
    if body.clear_ose == Some(true) {
        m.ose_provider = None;
        m.ose_api_url = None;
        m.ose_api_token_enc = None;
        m.summary.ose_configured = false;
    } else if body.ose_api_url.is_some() || body.ose_api_token.is_some() {
        let url = body
            .ose_api_url
            .unwrap_or_else(|| m.ose_api_url.clone().unwrap_or_default())
            .trim()
            .to_string();
        if !url.starts_with("https://") {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "OSE_URL_INVALID",
                "La URL del OSE/PSE debe usar HTTPS público válido.",
            );
        }
        if let Some(raw_tok) = body.ose_api_token.filter(|t| !t.trim().is_empty()) {
            let Ok(enc) = encrypt_secret(&state.config.session_secret, raw_tok.trim()) else {
                return api_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "CRYPTO_ERROR",
                    "Error cifrando token OSE.",
                );
            };
            m.ose_api_token_enc = Some(enc);
        }
        m.ose_provider = Some(body.ose_provider.unwrap_or_else(|| "NUBEFACT".into()));
        m.ose_api_url = Some(url);
        m.summary.ose_configured = m.ose_api_url.is_some() && m.ose_api_token_enc.is_some();
    }

    Json(json!({
        "billing_series": m.summary.billing_series,
        "billing_enabled": m.summary.billing_enabled,
        "ose_provider": m.ose_provider,
        "ose_api_url": m.ose_api_url,
        "ose_configured": m.summary.ose_configured,
    }))
    .into_response()
}
