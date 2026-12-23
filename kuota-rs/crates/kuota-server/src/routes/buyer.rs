use crate::security::{api_error, require_session};
use crate::state::{AppState, IdempotencyEntry};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::{Duration, Utc};
use kuota_core::{
    buyer_guardrails::{check_buyer_order_guardrails, MAX_MONTHLY_LIMIT_CENTS, MIN_LIMIT_CENTS},
    domain::{
        OrderItemInput, OrderItemSnapshot, ProductRecord, StoreDirectoryEntry, StoreOrderRecord,
        UserRole,
    },
    format_soles,
};
use kuota_crypto::{random_id, sha256_hex};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct UpdateLimitsRequest {
    pub monthly_limit_cents: i64,
    pub per_order_max_cents: i64,
    pub daily_limit_cents: Option<i64>,
    pub preferred_categories: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct CreateBuyerOrderRequest {
    pub store_slug: String,
    pub items: Vec<OrderItemInput>,
    pub delivery_type: Option<String>,
    pub channel: Option<String>,
}

pub async fn get_profile(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let buyer_id = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let Some(b) = st.buyers.get(&buyer_id) else {
        return api_error(StatusCode::NOT_FOUND, "BUYER_NOT_FOUND", "Comprador no encontrado.");
    };
    let ex = st
        .buyer_extras
        .get(&buyer_id)
        .cloned()
        .unwrap_or_else(|| json!({}));
    Json(crate::routes::compat_v3_pos_agent_buyer::format_buyer_profile_v2(&b.profile, &ex))
        .into_response()
}

pub async fn update_limits(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<UpdateLimitsRequest>,
) -> impl IntoResponse {
    let buyer_id = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if body.monthly_limit_cents < MIN_LIMIT_CENTS || body.monthly_limit_cents > MAX_MONTHLY_LIMIT_CENTS
    {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "MONTHLY_LIMIT_INVALID",
            "El límite mensual debe estar entre S/ 10.00 y S/ 50,000.00.",
        );
    }
    if body.per_order_max_cents < MIN_LIMIT_CENTS
        || body.per_order_max_cents > body.monthly_limit_cents
    {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PER_ORDER_LIMIT_INVALID",
            "El máximo por compra debe ser al menos S/ 10.00 y no superar tu límite mensual.",
        );
    }

    let mut st = state.store.write().await;
    let Some(b) = st.buyers.get_mut(&buyer_id) else {
        return api_error(StatusCode::NOT_FOUND, "BUYER_NOT_FOUND", "Comprador no encontrado.");
    };
    b.profile.limits_configured = true;
    b.profile.monthly_limit_cents = body.monthly_limit_cents;
    b.profile.per_order_max_cents = body.per_order_max_cents;
    b.profile.daily_limit_cents = body.daily_limit_cents.filter(|&v| v >= MIN_LIMIT_CENTS);
    if let Some(cats) = body.preferred_categories {
        b.profile.preferred_categories = cats;
    }
    b.profile.remaining_month_cents = (b.profile.monthly_limit_cents
        - b.profile.spent_this_month_cents
        - b.profile.pending_orders_cents)
        .max(0);
    let updated = b.profile.clone();
    st.audit_chain.append(
        &state.config.audit_secret,
        "BUYER",
        &buyer_id,
        "BUYER_LIMITS_UPDATED",
        &buyer_id,
        Utc::now().to_rfc3339(),
    );
    Json(updated).into_response()
}

pub async fn list_network_stores(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let st = state.store.read().await;
    let mut stores: Vec<StoreDirectoryEntry> = st
        .merchants
        .values()
        .map(|m| {
            let prods: Vec<ProductRecord> = st
                .products
                .values()
                .filter(|p| p.merchant_id == m.summary.id && p.active)
                .cloned()
                .collect();
            StoreDirectoryEntry {
                merchant_id: m.summary.id.clone(),
                slug: m.summary.store_slug.clone(),
                name: m.summary.business_name.clone(),
                category: m.summary.category.clone(),
                district: m.summary.district.clone(),
                ruc_verified: m.summary.ruc_verified,
                product_count: prods.len(),
                tagline: format!("{} · 360 Pay + Boleta SUNAT", m.summary.district),
                sample_products: prods,
            }
        })
        .collect();
    stores.sort_by(|a, b| a.name.cmp(&b.name));
    Json(json!({ "stores": stores })).into_response()
}

pub async fn list_orders(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let buyer_id = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let mut items: Vec<StoreOrderRecord> = st
        .orders
        .values()
        .filter(|o| o.buyer_id.as_deref() == Some(buyer_id.as_str()))
        .cloned()
        .collect();
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Json(json!({ "items": items })).into_response()
}

/// Crea orden de pago 360 Pay (Modo A, cero custodia) aplicando:
/// 1) Bloqueo duro si límites no configurados,
/// 2) Tope por compra + tope mensual contando órdenes pendientes + máx. 3 impagas,
/// 3) Idempotencia automática de 5 minutos (anti-loop IA),
/// 4) Reserva atómica de stock.
pub async fn create_order(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateBuyerOrderRequest>,
) -> impl IntoResponse {
    let buyer_id = match require_session(&state, &headers, UserRole::Buyer).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if body.items.is_empty() {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "ITEMS_REQUIRED",
            "Agrega al menos un producto al pedido.",
        );
    }

    let now = Utc::now();
    let delivery_type = body
        .delivery_type
        .unwrap_or_else(|| "PICKUP".into())
        .to_uppercase();
    let shipping_cents = match delivery_type.as_str() {
        "LOCAL" => 1000,
        "PROVINCE" => 1800,
        _ => 0,
    };

    // Llave de idempotencia de 5 minutos (header explícito o huella de comprador+tienda+ítems)
    let idemp_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(|s| format!("{buyer_id}:{}", s.trim()))
        .unwrap_or_else(|| {
            let sig = serde_json::to_string(&(&buyer_id, &body.store_slug, &body.items, &delivery_type))
                .unwrap_or_default();
            format!("{buyer_id}:{}", sha256_hex(sig.as_bytes()))
        });

    let mut st = state.store.write().await;

    // 1. Verificar idempotencia activa (ventana de 5 min)
    if let Some(entry) = st.buyer_idempotency.get(&idemp_key)
        && entry.expires_at > now
        && let Some(existing) = st.orders.get(&entry.order_id)
    {
        return (StatusCode::OK, Json(existing.clone())).into_response();
    }

    let Some(merchant) = st
        .merchants
        .values()
        .find(|m| m.summary.store_slug.eq_ignore_ascii_case(&body.store_slug))
        .map(|m| m.summary.clone())
    else {
        return api_error(StatusCode::NOT_FOUND, "STORE_NOT_FOUND", "Comercio no encontrado.");
    };

    let Some(buyer_profile) = st.buyers.get(&buyer_id).map(|b| b.profile.clone()) else {
        return api_error(StatusCode::NOT_FOUND, "BUYER_NOT_FOUND", "Comprador no encontrado.");
    };

    // 2. Validar productos y stock atómicamente antes de debitar
    let mut snapshots = Vec::new();
    let mut subtotal_cents = 0i64;
    for item in &body.items {
        let qty = item.qty.clamp(1, 50);
        let Some(prod) = st.products.get(&item.product_id) else {
            return api_error(
                StatusCode::NOT_FOUND,
                "PRODUCT_NOT_FOUND",
                format!("Producto {} no encontrado.", item.product_id),
            );
        };
        if prod.merchant_id != merchant.id || !prod.active {
            return api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "PRODUCT_NOT_IN_STORE",
                "Uno de los productos no pertenece a esta tienda.",
            );
        }
        if let Some(avail) = prod.stock
            && avail < qty as i32
        {
            return api_error(
                StatusCode::CONFLICT,
                "OUT_OF_STOCK",
                format!("Stock insuficiente para {} (disponible: {avail}).", prod.name),
            );
        }
        subtotal_cents += prod.price_cents * (qty as i64);
        snapshots.push(OrderItemSnapshot {
            product_id: prod.product_id.clone(),
            name: prod.name.clone(),
            price_cents: prod.price_cents,
            qty,
            variant: item.variant.clone(),
        });
    }

    let total_cents = subtotal_cents + shipping_cents;

    // 3. Guardrails duros Agentic Commerce Fase 1
    if let Err(rej) = check_buyer_order_guardrails(&buyer_profile, total_cents) {
        return api_error(StatusCode::FORBIDDEN, rej.code, rej.message);
    }

    // 4. Reservar stock atómicamente
    for snap in &snapshots {
        if let Some(prod) = st.products.get_mut(&snap.product_id)
            && let Some(ref mut stock) = prod.stock
        {
            *stock = (*stock - snap.qty as i32).max(0);
        }
    }

    let order_id = random_id("ord", 6);
    let code_num: u32 = (now.timestamp_subsec_micros() % 900_000) + 100_000;
    let payment_code = format!("360P-{code_num}");
    let ord = StoreOrderRecord {
        id: order_id.clone(),
        merchant_id: merchant.id.clone(),
        store_slug: merchant.store_slug.clone(),
        store_name: merchant.business_name.clone(),
        buyer_id: Some(buyer_id.clone()),
        buyer_name: buyer_profile.full_name.clone(),
        status: "PENDING_PAYMENT".into(),
        items: snapshots,
        subtotal_cents,
        shipping_cents,
        total_cents,
        delivery_type,
        payment_code,
        checkout_url: format!("{}/pay/order/{order_id}", state.config.public_origin),
        boleta_number: None,
        delivery_code: None,
        channel: body.channel.unwrap_or_else(|| "BUYER_APP_RUST".into()),
        created_at: now.to_rfc3339(),
        expires_at: (now + Duration::minutes(30)).to_rfc3339(),
        paid_at: None,
    };

    if let Some(b) = st.buyers.get_mut(&buyer_id) {
        b.profile.unpaid_orders_count += 1;
        b.profile.pending_orders_cents += total_cents;
        b.profile.remaining_month_cents = (b.profile.monthly_limit_cents
            - b.profile.spent_this_month_cents
            - b.profile.pending_orders_cents)
            .max(0);
    }

    st.orders.insert(order_id.clone(), ord.clone());
    st.buyer_idempotency.insert(
        idemp_key,
        IdempotencyEntry {
            order_id: order_id.clone(),
            expires_at: now + Duration::minutes(5),
        },
    );
    st.audit_chain.append(
        &state.config.audit_secret,
        "BUYER",
        &buyer_id,
        "ORDER_360PAY_CREATED",
        &order_id,
        now.to_rfc3339(),
    );
    drop(st);

    state
        .publish_sync(
            &merchant.id,
            "orders",
            "created",
            Some(order_id),
            format!(
                "Nuevo pedido 360 Pay de {} por {}",
                buyer_profile.full_name,
                format_soles(total_cents)
            ),
            Some(total_cents),
        )
        .await;

    (StatusCode::CREATED, Json(ord)).into_response()
}
