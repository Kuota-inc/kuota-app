use crate::state::AppState;
use axum::{extract::State, Json};
use kuota_core::{
    domain::DeepHealthResponse, KUOTA_API_VERSION, KUOTA_LATEST_APP_VERSION_CODE, KUOTA_LEGAL_VERSION,
};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};

pub async fn health_ok() -> Json<Value> {
    Json(json!({
        "ok": true,
        "engine": "kuota-rust-axum",
        "version": KUOTA_API_VERSION,
    }))
}

pub async fn health_deep(State(state): State<Arc<AppState>>) -> Json<DeepHealthResponse> {
    let st = state.store.read().await;
    let pg_ok = if let Some(ref pool) = state.pg_pool {
        sqlx::query("SELECT 1").execute(pool).await.is_ok()
    } else {
        true
    };
    Json(DeepHealthResponse {
        ok: pg_ok,
        engine: "kuota-rust-axum-tokio".into(),
        version: KUOTA_API_VERSION.into(),
        latest_app_version_code: KUOTA_LATEST_APP_VERSION_CODE,
        storage_mode: state.storage_mode.clone(),
        sandbox: state.config.sandbox,
        migrations_applied: state.migrations_applied.load(Ordering::Relaxed),
        active_sse_connections: state.active_sse.load(Ordering::Relaxed),
        max_sse_connections: state.config.max_sse_connections,
        merchants_count: st.merchants.len(),
        buyers_count: st.buyers.len(),
        sales_count: st.sales.len(),
        orders_count: st.orders.len(),
        uptime_seconds: state.started_at.elapsed().as_secs(),
    })
}

pub async fn public_stats(State(state): State<Arc<AppState>>) -> Json<Value> {
    let st = state.store.read().await;
    let active_stores = st
        .merchants
        .values()
        .filter(|m| m.summary.ruc_verified)
        .count();
    Json(json!({
        "active_businesses": st.merchants.len(),
        "verified_stores": active_stores,
        "active_products": st.products.values().filter(|p| p.active).count(),
        "engine": "rust",
        "timestamp": chrono::Utc::now().to_rfc3339(),
    }))
}

pub async fn public_faq() -> Json<Value> {
    Json(json!({
        "version": KUOTA_LEGAL_VERSION,
        "items": [
            {
                "id": "faq_validator_privacy",
                "category": "Validador",
                "question": "¿El Validador Yape y Plin lee mis chats personales?",
                "answer": "No. Solo clasifica notificaciones de apps financieras autorizadas en Perú (Yape, Plin, BCP, Interbank, BBVA, Scotiabank, BanBif y Caja Arequipa) e ignora mensajes privados y envíos salientes."
            },
            {
                "id": "faq_kuotapay",
                "category": "KuotaPay",
                "question": "¿Cuánto cuesta cobrar con KuotaPay (360 Pay)?",
                "answer": "1 % + IGV por cobro (mínimo S/ 4.50 + IGV). Liquidación directa a tu CCI en 48 horas hábiles sin custodia."
            },
            {
                "id": "faq_agentic",
                "category": "Agentic Commerce",
                "question": "¿Cómo protege Kuota las compras hechas por agentes de IA?",
                "answer": "Ningún comprador ni agente MCP puede generar órdenes de pago sin configurar antes su límite mensual y máximo por compra. El servidor bloquea excesos, limita a 3 órdenes impagas abiertas y deduplica reintentos en ventanas de 5 minutos."
            }
        ]
    }))
}

pub async fn verify_audit(State(state): State<Arc<AppState>>) -> Json<Value> {
    let st = state.store.read().await;
    let ok = st.audit_chain.verify(&state.config.audit_secret);
    Json(json!({
        "ok": ok,
        "entries": st.audit_chain.len(),
        "algorithm": "HMAC-SHA256-CHAIN"
    }))
}
