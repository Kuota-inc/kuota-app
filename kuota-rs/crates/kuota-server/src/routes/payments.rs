use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::{Duration, Utc};
use kuota_core::{
    domain::{PaymentLinkRecord, SaleRecord, SaleSource, SaleStatus, UserRole},
    format_soles,
    pricing::{compute_fees, DEFAULT_FEE_BPS, PLANS},
};
use kuota_crypto::random_id;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct ComputePricingQuery {
    pub amount_cents: i64,
}

#[derive(Debug, Deserialize)]
pub struct CreateLinkRequest {
    pub amount_cents: i64,
    pub concept: Option<String>,
    pub customer_name: Option<String>,
}

pub async fn compute_pricing(Query(q): Query<ComputePricingQuery>) -> impl IntoResponse {
    let fees = compute_fees(q.amount_cents, DEFAULT_FEE_BPS);
    Json(json!({
        "fees": fees,
        "plans": PLANS,
    }))
}

pub async fn list_links(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let mut items: Vec<PaymentLinkRecord> = st
        .payment_links
        .values()
        .filter(|l| l.merchant_id == merchant_id)
        .cloned()
        .collect();
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Json(json!({ "items": items, "data": items })).into_response()
}

pub async fn create_link(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateLinkRequest>,
) -> impl IntoResponse {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED_IN_PRODUCTION",
            "Cobros pausados: el servidor arrancó en modo degradado porque KUOTA_SANDBOX=1 está activo en producción.",
        );
    }
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if body.amount_cents < 1_000 || body.amount_cents > 5_000_000 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "AMOUNT_OUT_OF_RANGE",
            "El monto debe estar entre S/ 10.00 y S/ 50,000.00.",
        );
    }
    let concept = body
        .concept
        .as_deref()
        .map(str::trim)
        .filter(|s| s.len() >= 2)
        .unwrap_or("Cobro KuotaPay")
        .to_string();

    let fees = compute_fees(body.amount_cents, DEFAULT_FEE_BPS);
    if fees.net_cents <= 0 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "NET_NON_POSITIVE",
            "El monto debe superar la comisión mínima de S/ 5.31 (S/ 4.50 + IGV).",
        );
    }

    let now = Utc::now();
    let id = random_id("lnk", 6);
    let code_num: u32 = (now.timestamp_subsec_micros() % 900_000) + 100_000;
    let payment_code = format!("360P-{code_num}");

    let rec = PaymentLinkRecord {
        id: id.clone(),
        merchant_id: merchant_id.clone(),
        payment_code,
        amount_cents: body.amount_cents,
        fee_base_cents: fees.base_cents,
        fee_igv_cents: fees.igv_cents,
        fee_total_cents: fees.total_fee_cents,
        net_cents: fees.net_cents,
        concept,
        customer_name: body.customer_name.filter(|s| !s.trim().is_empty()),
        status: "ACTIVE".into(),
        checkout_url: format!("{}/pay/link/{id}", state.config.public_origin),
        boleta_number: None,
        created_at: now.to_rfc3339(),
        expires_at: (now + Duration::hours(24)).to_rfc3339(),
        paid_at: None,
    };

    {
        let mut st = state.store.write().await;
        st.payment_links.insert(id.clone(), rec.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "PAYMENT_LINK_CREATED",
            &id,
            now.to_rfc3339(),
        );
    }

    state.persist_doc("payment_links", &id, &rec).await;
    let mut val = serde_json::to_value(&rec).unwrap_or_else(|_| json!({}));
    val["url"] = json!(rec.checkout_url);
    val["code"] = json!(rec.id);
    val["fee_cents"] = json!(rec.fee_total_cents);
    val["currency"] = json!("PEN");
    (StatusCode::CREATED, Json(val)).into_response()
}

pub async fn pay_link_sandbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(link_id): Path<String>,
) -> impl IntoResponse {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED_IN_PRODUCTION",
            "El simulador de pagos está bloqueado en producción (KUOTA_SANDBOX=1).",
        );
    }
    if state.config.is_prod || !state.config.sandbox {
        return api_error(
            if state.config.is_prod { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::FORBIDDEN },
            "SANDBOX_DISABLED",
            "El pago simulado solo está disponible fuera de producción en modo Sandbox.",
        );
    }
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let now_iso = Utc::now().to_rfc3339();
    let mut st = state.store.write().await;
    let series = st
        .merchants
        .get(&merchant_id)
        .map(|m| m.summary.billing_series.clone())
        .unwrap_or_else(|| "B001".into());
    st.boleta_seq += 1;
    let boleta = format!("{series}-{:06}", st.boleta_seq);

    let Some(link) = st.payment_links.get_mut(&link_id) else {
        return api_error(StatusCode::NOT_FOUND, "LINK_NOT_FOUND", "Link de cobro no encontrado.");
    };
    if link.merchant_id != merchant_id {
        return api_error(StatusCode::FORBIDDEN, "FORBIDDEN", "No tienes acceso a este link.");
    }
    if link.status == "PAID" {
        return api_error(StatusCode::CONFLICT, "ALREADY_PAID", "Este cobro ya fue pagado.");
    }
    link.status = "PAID".into();
    link.paid_at = Some(now_iso.clone());
    link.boleta_number = Some(boleta.clone());
    let paid_link = link.clone();

    let sale_id = random_id("sale", 6);
    st.sales.push(SaleRecord {
        id: sale_id.clone(),
        merchant_id: merchant_id.clone(),
        source: SaleSource::PaymentLink,
        status: SaleStatus::Validated,
        amount_cents: paid_link.amount_cents,
        fee_cents: paid_link.fee_total_cents,
        net_cents: paid_link.net_cents,
        payer_name: paid_link
            .customer_name
            .clone()
            .unwrap_or_else(|| "Cliente KuotaPay".into()),
        operation_ref: paid_link.payment_code.clone(),
        security_code: None,
        concept: paid_link.concept.clone(),
        boleta_number: Some(boleta.clone()),
        verified: true,
        occurred_at: now_iso.clone(),
    });
    st.audit_chain.append(
        &state.config.audit_secret,
        "SYSTEM",
        "360pay-sandbox",
        "PAYMENT_LINK_PAID",
        &link_id,
        now_iso,
    );
    drop(st);

    state
        .publish_sync(
            &merchant_id,
            "sales",
            "payment_link_paid",
            Some(sale_id),
            format!(
                "Cobro KuotaPay {} confirmado · Boleta {}",
                format_soles(paid_link.amount_cents),
                boleta
            ),
            Some(paid_link.amount_cents),
        )
        .await;

    Json(paid_link).into_response()
}
