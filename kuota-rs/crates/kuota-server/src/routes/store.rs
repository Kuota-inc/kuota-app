use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse},
    Json,
};
use chrono::Utc;
use kuota_core::{
    domain::{ProductRecord, SaleRecord, SaleSource, SaleStatus, UserRole},
    format_soles,
    pricing::{compute_fees, DEFAULT_FEE_BPS},
};
use kuota_crypto::random_id;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct CreateProductRequest {
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub price_cents: i64,
    pub stock: Option<i32>,
    pub sku: Option<String>,
    pub variants: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct SandboxPayOrderRequest {
    pub order_id: String,
    pub method: Option<String>,
}

fn esc_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub async fn list_my_products(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let st = state.store.read().await;
    let mut items: Vec<ProductRecord> = st
        .products
        .values()
        .filter(|p| p.merchant_id == merchant_id && p.active)
        .cloned()
        .collect();
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Json(json!({ "items": items })).into_response()
}

pub async fn create_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateProductRequest>,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let name = body.name.trim().to_string();
    if name.len() < 2 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "NAME_REQUIRED",
            "Ingresa el nombre del producto.",
        );
    }
    if body.price_cents < 100 || body.price_cents > 5_000_000 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PRICE_INVALID",
            "Ingresa un precio válido desde S/ 1.00.",
        );
    }
    let pid = random_id("prod", 6);
    let now_iso = Utc::now().to_rfc3339();
    let rec = ProductRecord {
        product_id: pid.clone(),
        merchant_id: merchant_id.clone(),
        name: name.clone(),
        description: body.description.unwrap_or_default().trim().to_string(),
        category: body.category.unwrap_or_else(|| "General".into()),
        price_cents: body.price_cents,
        compare_at_price_cents: None,
        stock: body.stock.map(|v| v.max(0)),
        sku: body.sku.filter(|s| !s.trim().is_empty()),
        variants: body.variants.unwrap_or_default(),
        active: true,
        updated_at: now_iso,
    };
    state
        .store
        .write()
        .await
        .products
        .insert(pid.clone(), rec.clone());
    state
        .publish_sync(
            &merchant_id,
            "catalog",
            "created",
            Some(pid),
            format!("Producto agregado: {name}"),
            Some(rec.price_cents),
        )
        .await;
    (StatusCode::CREATED, Json(rec)).into_response()
}

pub async fn delete_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(product_id): Path<String>,
) -> impl IntoResponse {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut st = state.store.write().await;
    let Some(p) = st.products.get_mut(&product_id) else {
        return api_error(StatusCode::NOT_FOUND, "PRODUCT_NOT_FOUND", "Producto no encontrado.");
    };
    if p.merchant_id != merchant_id {
        return api_error(StatusCode::FORBIDDEN, "FORBIDDEN", "No autorizado.");
    }
    p.active = false;
    StatusCode::NO_CONTENT.into_response()
}

pub async fn public_store_json(
    State(state): State<Arc<AppState>>,
    Path(slug): Path<String>,
) -> impl IntoResponse {
    let st = state.store.read().await;
    let Some(m) = st
        .merchants
        .values()
        .find(|e| e.summary.store_slug.eq_ignore_ascii_case(&slug))
    else {
        return api_error(StatusCode::NOT_FOUND, "STORE_NOT_FOUND", "Tienda no encontrada.");
    };
    let products: Vec<ProductRecord> = st
        .products
        .values()
        .filter(|p| p.merchant_id == m.summary.id && p.active)
        .cloned()
        .collect();
    Json(json!({
        "slug": m.summary.store_slug,
        "name": m.summary.business_name,
        "category": m.summary.category,
        "district": m.summary.district,
        "ruc_verified": m.summary.ruc_verified,
        "products": products,
    }))
    .into_response()
}

pub async fn public_order_pay_info(
    State(state): State<Arc<AppState>>,
    Path(order_id): Path<String>,
) -> impl IntoResponse {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let st = state.store.read().await;
    let Some(ord) = st.orders.get(&order_id) else {
        return api_error(StatusCode::NOT_FOUND, "ORDER_NOT_FOUND", "Orden no encontrada.");
    };
    let is_paid = ord.status == "PAID";
    // SEC-04: nunca exponer el código secreto de entrega en la consulta pública sin sesión.
    Json(json!({
        "order_id": ord.id,
        "status": ord.status,
        "is_paid": is_paid,
        "sandbox": state.config.sandbox,
        "store_slug": ord.store_slug,
        "store_name": ord.store_name,
        "items": ord.items,
        "subtotal_cents": ord.subtotal_cents,
        "shipping_cents": ord.shipping_cents,
        "total_cents": ord.total_cents,
        "total_formatted": format_soles(ord.total_cents),
        "payment_code": ord.payment_code,
        "boleta_number": ord.boleta_number,
        "delivery_code": serde_json::Value::Null,
        "expires_at": ord.expires_at,
        "paid_at": ord.paid_at,
    }))
    .into_response()
}

pub async fn pay_order_sandbox(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SandboxPayOrderRequest>,
) -> impl IntoResponse {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    if state.config.is_prod || !state.config.sandbox {
        return api_error(
            StatusCode::FORBIDDEN,
            "SANDBOX_DISABLED",
            "El pago simulado solo está disponible en modo Sandbox.",
        );
    }
    let now_iso = Utc::now().to_rfc3339();
    let mut st = state.store.write().await;
    let Some(ord_snapshot) = st.orders.get(&body.order_id).cloned() else {
        return api_error(StatusCode::NOT_FOUND, "ORDER_NOT_FOUND", "Orden no encontrada.");
    };
    if ord_snapshot.status == "PAID" {
        return Json(ord_snapshot).into_response();
    }

    st.boleta_seq += 1;
    let series = st
        .merchants
        .get(&ord_snapshot.merchant_id)
        .map(|m| m.summary.billing_series.clone())
        .unwrap_or_else(|| "B001".into());
    let boleta = format!("{series}-{:06}", st.boleta_seq);
    let delivery_code = format!("ENT-{}", &ord_snapshot.id[ord_snapshot.id.len() - 4..].to_uppercase());

    if let Some(ord) = st.orders.get_mut(&body.order_id) {
        ord.status = "PAID".into();
        ord.paid_at = Some(now_iso.clone());
        ord.boleta_number = Some(boleta.clone());
        ord.delivery_code = Some(delivery_code);
    }
    let updated = st.orders.get(&body.order_id).cloned().unwrap();

    // Actualizar contadores del comprador si aplica
    if let Some(ref buyer_id) = updated.buyer_id
        && let Some(buyer) = st.buyers.get_mut(buyer_id)
    {
        buyer.profile.unpaid_orders_count = buyer.profile.unpaid_orders_count.saturating_sub(1);
        buyer.profile.pending_orders_cents =
            (buyer.profile.pending_orders_cents - updated.total_cents).max(0);
        buyer.profile.spent_this_month_cents += updated.total_cents;
        buyer.profile.remaining_month_cents = (buyer.profile.monthly_limit_cents
            - buyer.profile.spent_this_month_cents
            - buyer.profile.pending_orders_cents)
            .max(0);
    }

    // Registrar venta validada en el comercio
    let fees = compute_fees(updated.total_cents, DEFAULT_FEE_BPS);
    let sale_id = random_id("sale", 6);
    st.sales.push(SaleRecord {
        id: sale_id.clone(),
        merchant_id: updated.merchant_id.clone(),
        source: SaleSource::AgentPos,
        status: SaleStatus::Validated,
        amount_cents: updated.total_cents,
        fee_cents: fees.total_fee_cents,
        net_cents: fees.net_cents,
        payer_name: updated.buyer_name.clone(),
        operation_ref: updated.payment_code.clone(),
        security_code: None,
        concept: format!(
            "Orden {} ({})",
            updated.id,
            body.method.unwrap_or_else(|| "360PAY".into())
        ),
        boleta_number: Some(boleta.clone()),
        verified: true,
        occurred_at: now_iso.clone(),
    });
    st.audit_chain.append(
        &state.config.audit_secret,
        "SYSTEM",
        "360pay-sandbox",
        "ORDER_PAID",
        &updated.id,
        now_iso,
    );
    drop(st);

    state
        .publish_sync(
            &updated.merchant_id,
            "orders",
            "paid",
            Some(updated.id.clone()),
            format!(
                "Pedido {} pagado por {} · Boleta {}",
                updated.id,
                format_soles(updated.total_cents),
                boleta
            ),
            Some(updated.total_cents),
        )
        .await;

    Json(updated).into_response()
}

/// Página pública SSR de tienda (`/t/:slug`) con estética oficial `DESIGN.md`.
pub async fn ssr_storefront_page(
    State(state): State<Arc<AppState>>,
    Path(slug): Path<String>,
) -> impl IntoResponse {
    let st = state.store.read().await;
    let Some(m) = st
        .merchants
        .values()
        .find(|e| e.summary.store_slug.eq_ignore_ascii_case(&slug))
    else {
        return (
            StatusCode::NOT_FOUND,
            Html("<h1>Tienda no encontrada</h1><p><a href=\"/\">Volver a Kuota Rust</a></p>".to_string()),
        )
            .into_response();
    };
    let products: Vec<&ProductRecord> = st
        .products
        .values()
        .filter(|p| p.merchant_id == m.summary.id && p.active)
        .collect();

    let cards: String = products
        .iter()
        .map(|p| {
            format!(
                r#"<article class="card"><div class="cat">{cat}</div><h3>{name}</h3><p class="desc">{desc}</p><div class="row"><strong class="price">{price}</strong><span class="pill">Stock: {stock}</span></div></article>"#,
                cat = esc_html(&p.category),
                name = esc_html(&p.name),
                desc = esc_html(&p.description),
                price = esc_html(&format_soles(p.price_cents)),
                stock = p.stock.map(|s| s.to_string()).unwrap_or_else(|| "Ilimitado".into()),
            )
        })
        .collect();

    let html = format!(
        r#"<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title} · Tienda Kuota Rust</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>
body{{margin:0;background:#E6EDFD;color:#0B2545;font-family:'Inter',system-ui,sans-serif;padding:24px 16px 48px}}
.wrap{{max-width:920px;margin:0 auto}}
.hero{{background:#1A3BB0;color:#FFFEFF;border-radius:28px;padding:26px;margin-bottom:20px}}
.hero h1{{margin:0;font-family:'Plus Jakarta Sans',sans-serif;font-size:28px}}
.hero p{{margin:6px 0 0;color:#AFC5F6}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}}
.card{{background:#FFFEFF;border:1px solid rgba(175,197,246,.7);border-radius:24px;padding:18px;display:flex;flex-direction:column;justify-content:space-between}}
.cat{{font-size:11px;font-weight:700;color:#1A3BB0;text-transform:uppercase}}
h3{{margin:6px 0;font-family:'Plus Jakarta Sans',sans-serif;font-size:17px}}
.desc{{font-size:13px;color:#4A5F7E;line-height:1.45;margin:0 0 12px}}
.row{{display:flex;justify-content:space-between;align-items:center}}
.price{{font-family:'Plus Jakarta Sans',sans-serif;font-size:20px;color:#1A3BB0;font-variant-numeric:tabular-nums}}
.pill{{background:#E6EDFD;color:#0B2545;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}}
.cta{{display:inline-block;margin-top:16px;background:#FFFEFF;color:#1A3BB0;padding:12px 20px;border-radius:999px;text-decoration:none;font-family:'Plus Jakarta Sans',sans-serif;font-weight:700}}
</style></head><body><div class="wrap">
<section class="hero"><h1>{title}</h1><p>{dist} · RUC verificado · Cobro 360 Pay + Boleta SUNAT automática</p><a class="cta" href="/">Pedir en Kuota App Rust →</a></section>
<section class="grid">{cards}</section>
</div></body></html>"#,
        title = esc_html(&m.summary.business_name),
        dist = esc_html(&m.summary.district),
        cards = cards,
    );
    Html(html).into_response()
}

/// Página pública SSR de pago 360 Pay (`/pay/order/:order_id`) sin pseudo-QR falso.
pub async fn ssr_pay_order_page(
    State(state): State<Arc<AppState>>,
    Path(order_id): Path<String>,
) -> impl IntoResponse {
    if state.config.sandbox_blocked {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "SANDBOX_BLOCKED",
            "Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.",
        );
    }
    let st = state.store.read().await;
    let Some(ord) = st.orders.get(&order_id) else {
        return (
            StatusCode::NOT_FOUND,
            Html("<h1>Orden no encontrada</h1><p><a href=\"/\">Ir a Kuota</a></p>".to_string()),
        )
            .into_response();
    };
    let is_paid = ord.status == "PAID" && ord.paid_at.is_some();
    let sandbox_banner = if state.config.sandbox {
        "<div data-sandbox-banner=\"true\" style=\"background:#fff4dc;border:1px solid #f1d08a;color:#6b4200;padding:10px 14px;border-radius:14px;font-size:12px;margin-bottom:14px\"><b>Modo de prueba · pago simulado.</b> No mueve dinero real.</div>"
    } else {
        ""
    };
    let html = format!(
        r#"<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pagar {oid} · Kuota 360 Pay</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
<style>
body{{margin:0;background:#E6EDFD;color:#0B2545;font-family:'Inter',system-ui,sans-serif;display:flex;justify-content:center;padding:24px 16px}}
.card{{width:100%;max-width:460px;background:#FFFEFF;border:1px solid #AFC5F6;border-radius:28px;overflow:hidden;box-shadow:0 10px 28px rgba(11,37,69,.08)}}
.hero{{background:#1A3BB0;color:#FFFEFF;padding:22px}}
.amt{{font-family:'Plus Jakarta Sans',sans-serif;font-size:38px;font-weight:800;margin-top:8px;font-variant-numeric:tabular-nums}}
.body{{padding:20px}}
.codebox{{background:#E6EDFD;border:1.5px solid #AFC5F6;border-radius:20px;padding:16px;text-align:center}}
.code{{font-family:'Plus Jakarta Sans',sans-serif;font-size:26px;font-weight:800;color:#1A3BB0;letter-spacing:.04em;margin-top:4px}}
.btn{{display:block;width:100%;margin-top:16px;height:52px;border-radius:999px;border:0;background:#1A3BB0;color:#FFFEFF;font-family:'Plus Jakarta Sans',sans-serif;font-size:15px;font-weight:700;cursor:pointer;text-decoration:none;text-align:center;line-height:52px}}
</style></head><body>
<div class="card">
  <div class="hero">
    <div style="font-size:13px;color:#AFC5F6">{store} · 360 Pay · Cero custodia</div>
    <div class="amt">{total}</div>
    <div style="font-size:12px;margin-top:4px">Orden {oid} · Estado: <strong>{status}</strong></div>
  </div>
  <div class="body">
    {sandbox_banner}
    <div class="codebox"><div style="font-size:11px;font-weight:700;color:#4A5F7E">CÓDIGO PAGO DE SERVICIOS 360PAY</div><div class="code">{code}</div></div>
    {extra}
    <a class="btn" href="/">Volver a Kuota App Rust</a>
  </div>
</div></body></html>"#,
        oid = esc_html(&ord.id),
        store = esc_html(&ord.store_name),
        total = esc_html(&format_soles(ord.total_cents)),
        status = esc_html(&ord.status),
        sandbox_banner = sandbox_banner,
        code = esc_html(&ord.payment_code),
        extra = if is_paid {
            format!(
                "<p style=\"margin-top:14px;color:#047857;font-weight:700;text-align:center\">✓ Pago confirmado · Boleta SUNAT: {}</p>",
                esc_html(ord.boleta_number.as_deref().unwrap_or("Emitida"))
            )
        } else {
            "<p style=\"margin-top:14px;font-size:13px;color:#4A5F7E;line-height:1.5\">Abre Yape (Yapear Servicios), Plin o tu banca móvil, elige <b>360pay</b> e ingresa el código de arriba.</p>".into()
        }
    );
    Html(html).into_response()
}
