//! Superficie dedicada `kuota-studio` 100 % Rust:
//! - Constructor de Tienda Agentic (tema visual, colores hex, tagline, dirección de recojo,
//!   tarifa de envío, boleta SUNAT automática y código QR de tienda).
//! - Bandeja de pedidos en tiempo real con transiciones (`PAID -> PREPARING -> READY -> DELIVERED`)
//!   persistidas en PostgreSQL 18 (`public.kuota_rust_documents`).

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::domain::{StoreOrderRecord, StoreStudioTheme, StudioOverview};
use serde::Deserialize;
use std::sync::Arc;

fn default_merchant_id() -> &'static str {
    "mer_gamarra_01"
}

pub async fn get_overview(State(state): State<Arc<AppState>>) -> Json<StudioOverview> {
    let st = state.store.read().await;
    let mid = default_merchant_id();
    let theme = st
        .studio_themes
        .get(mid)
        .cloned()
        .unwrap_or_else(|| StoreStudioTheme {
            merchant_id: mid.into(),
            slug: "moda-gamarra".into(),
            display_name: "Moda Gamarra Studio".into(),
            tagline: "Tienda oficial conectada a KuotaPay 360 Pay y agentes IA".into(),
            primary_hex: "#1A3BB0".into(),
            accent_hex: "#0B2545".into(),
            whatsapp_number: "51999111222".into(),
            pickup_address: "La Victoria, Lima".into(),
            delivery_enabled: true,
            delivery_fee_cents: 1200,
            auto_sunat_boleta: true,
            published: true,
            updated_at: Utc::now().to_rfc3339(),
        });

    let active_products = st
        .products
        .values()
        .filter(|p| p.merchant_id == mid && p.active)
        .count();
    let mut orders: Vec<StoreOrderRecord> = st
        .orders
        .values()
        .filter(|o| o.merchant_id == mid)
        .cloned()
        .collect();
    orders.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let paid_orders_cents: i64 = orders
        .iter()
        .filter(|o| matches!(o.status.as_str(), "PAID" | "PREPARING" | "READY" | "DELIVERED"))
        .map(|o| o.total_cents)
        .sum();

    let public_url = format!("{}/t/{}", state.config.public_origin, theme.slug);
    let qr_payload = format!("{}?utm_source=kuota_studio_qr", public_url);

    Json(StudioOverview {
        theme,
        public_url,
        qr_payload,
        active_products,
        total_orders: orders.len(),
        paid_orders_cents,
        orders,
    })
}

#[derive(Debug, Deserialize)]
pub struct UpdateStudioThemePayload {
    pub display_name: Option<String>,
    pub tagline: Option<String>,
    pub primary_hex: Option<String>,
    pub accent_hex: Option<String>,
    pub whatsapp_number: Option<String>,
    pub pickup_address: Option<String>,
    pub delivery_enabled: Option<bool>,
    pub delivery_fee_cents: Option<i64>,
    pub auto_sunat_boleta: Option<bool>,
    pub published: Option<bool>,
}

fn sanitize_hex(raw: &str, fallback: &str) -> String {
    let s = raw.trim();
    if s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit()) {
        s.to_uppercase()
    } else {
        fallback.to_string()
    }
}

pub async fn update_theme(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<UpdateStudioThemePayload>,
) -> Response {
    let mid = default_merchant_id().to_string();
    let now_iso = Utc::now().to_rfc3339();
    let updated = {
        let mut st = state.store.write().await;
        let entry = st
            .studio_themes
            .entry(mid.clone())
            .or_insert_with(|| StoreStudioTheme {
                merchant_id: mid.clone(),
                slug: "moda-gamarra".into(),
                display_name: "Moda Gamarra Studio".into(),
                tagline: "Tienda oficial Kuota".into(),
                primary_hex: "#1A3BB0".into(),
                accent_hex: "#0B2545".into(),
                whatsapp_number: "51999111222".into(),
                pickup_address: "La Victoria, Lima".into(),
                delivery_enabled: true,
                delivery_fee_cents: 1200,
                auto_sunat_boleta: true,
                published: true,
                updated_at: now_iso.clone(),
            });
        if let Some(v) = payload.display_name.filter(|s| !s.trim().is_empty()) {
            entry.display_name = v.trim().to_string();
        }
        if let Some(v) = payload.tagline {
            entry.tagline = v.trim().to_string();
        }
        if let Some(v) = payload.primary_hex {
            entry.primary_hex = sanitize_hex(&v, &entry.primary_hex);
        }
        if let Some(v) = payload.accent_hex {
            entry.accent_hex = sanitize_hex(&v, &entry.accent_hex);
        }
        if let Some(v) = payload.whatsapp_number.filter(|s| !s.trim().is_empty()) {
            entry.whatsapp_number = v.trim().to_string();
        }
        if let Some(v) = payload.pickup_address {
            entry.pickup_address = v.trim().to_string();
        }
        if let Some(v) = payload.delivery_enabled {
            entry.delivery_enabled = v;
        }
        if let Some(v) = payload.delivery_fee_cents {
            entry.delivery_fee_cents = v.clamp(0, 50_000);
        }
        if let Some(v) = payload.auto_sunat_boleta {
            entry.auto_sunat_boleta = v;
        }
        if let Some(v) = payload.published {
            entry.published = v;
        }
        entry.updated_at = now_iso.clone();
        let cloned = entry.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "STUDIO",
            &mid,
            "STUDIO_THEME_UPDATED",
            &cloned.slug,
            now_iso,
        );
        cloned
    };

    state.persist_doc("studio_themes", &updated.merchant_id, &updated).await;
    state
        .publish_sync(
            &updated.merchant_id,
            "studio",
            "theme_updated",
            Some(updated.slug.clone()),
            format!("Kuota Studio actualizó el tema de {}", updated.display_name),
            None,
        )
        .await;

    Json(updated).into_response()
}

#[derive(Debug, Deserialize)]
pub struct UpdateOrderStatusPayload {
    pub status: String,
}

pub async fn update_order_status(
    State(state): State<Arc<AppState>>,
    Path(order_id): Path<String>,
    Json(payload): Json<UpdateOrderStatusPayload>,
) -> Response {
    let next = payload.status.trim().to_uppercase();
    if !matches!(next.as_str(), "PAID" | "PREPARING" | "READY" | "DELIVERED" | "CANCELLED") {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_ORDER_STATUS",
            "Estado de pedido inválido (PAID, PREPARING, READY, DELIVERED o CANCELLED).",
        );
    }

    let updated = {
        let mut st = state.store.write().await;
        let Some(ord) = st.orders.get_mut(&order_id) else {
            return api_error(StatusCode::NOT_FOUND, "ORDER_NOT_FOUND", "Pedido no encontrado.");
        };
        ord.status = next.clone();
        let cloned = ord.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "STUDIO",
            &cloned.merchant_id,
            &format!("ORDER_{next}"),
            &order_id,
            Utc::now().to_rfc3339(),
        );
        cloned
    };

    state.persist_doc("orders", &updated.id, &updated).await;
    state
        .publish_sync(
            &updated.merchant_id,
            "studio",
            "order_status_changed",
            Some(updated.id.clone()),
            format!("Pedido {} ahora está en {}", updated.id, updated.status),
            Some(updated.total_cents),
        )
        .await;

    Json(updated).into_response()
}
