use crate::state::AppState;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{Html, IntoResponse},
    Json,
};
use kuota_core::{
    domain::DeepHealthResponse, KUOTA_API_VERSION, KUOTA_LATEST_APP_VERSION_CODE, KUOTA_LEGAL_VERSION,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{atomic::Ordering, Arc};

pub async fn health_ok() -> Json<Value> {
    Json(json!({
        "ok": true,
        "engine": "kuota-rust-axum",
        "version": KUOTA_API_VERSION,
    }))
}

pub async fn health_deep(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let migrations_applied = state.current_migrations_applied().await;
    let st = state.store.read().await;
    let pg_ok = if let Some(ref pool) = state.pg_pool {
        sqlx::query("SELECT 1").execute(pool).await.is_ok()
    } else {
        true
    };
    let sandbox_blocked = state.config.sandbox_blocked;
    let payments_live = state.config.payments_live();
    let healthy = pg_ok && !sandbox_blocked;
    let code = if healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(DeepHealthResponse {
            ok: healthy,
            engine: "kuota-rust-axum-tokio".into(),
            version: KUOTA_API_VERSION.into(),
            latest_app_version_code: KUOTA_LATEST_APP_VERSION_CODE,
            storage_mode: state.storage_mode.clone(),
            sandbox: state.config.sandbox,
            sandbox_blocked,
            payments_live,
            migrations_applied,
            active_sse_connections: state.active_sse.load(Ordering::Relaxed),
            max_sse_connections: state.config.max_sse_connections,
            merchants_count: st.merchants.len(),
            buyers_count: st.buyers.len(),
            sales_count: st.sales.len(),
            orders_count: st.orders.len(),
            uptime_seconds: state.started_at.elapsed().as_secs(),
        }),
    )
}

/// Frente 5: banderas públicas de módulos de lanzamiento para el frontend.
pub async fn public_features(State(state): State<Arc<AppState>>) -> Json<Value> {
    let f = &state.config.features;
    Json(json!({
        "features": {
            "cx_voice": f.cx_voice,
            "openpay": f.openpay,
            "openwa": f.openwa,
            "face_match": f.face_match,
            "tiktok": f.tiktok,
            "office": f.office,
            "archify": f.archify,
            "credit": f.credit,
            "agentic_commerce": true
        }
    }))
}

/// Digital Asset Links oficial para Android App Links (`pe.kuota.app`).
pub async fn android_assetlinks(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!([
        {
            "relation": ["delegate_permission/common.handle_all_urls"],
            "target": {
                "namespace": "android_app",
                "package_name": state.config.android_package,
                "sha256_cert_fingerprints": state.config.android_sha256_fingerprints
            }
        }
    ]))
}

/// Retorno biométrico Didit KYC 100 % SSR en Rust (0 JS) con deep-link hacia la app Android `pe.kuota.app`.
pub async fn kyc_callback_ssr(Query(q): Query<HashMap<String, String>>) -> Html<String> {
    let raw_status = q
        .get("status")
        .map(|s| s.trim().to_uppercase())
        .unwrap_or_else(|| "COMPLETED".into());
    let (badge, headline, detail) = match raw_status.as_str() {
        "APPROVED" | "COMPLETED" | "VERIFIED" => (
            "VERIFICADO",
            "Identidad biométrica recibida",
            "Tu verificación DNI + liveness Didit v3 fue registrada. Ya puedes volver a Kuota App.",
        ),
        "DECLINED" | "REJECTED" => (
            "REVISIÓN REQUERIDA",
            "No pudimos validar tu documento",
            "Vuelve a Kuota App para reintentar el escaneo con mejor iluminación.",
        ),
        _ => (
            "EN PROCESO",
            "Validando tu identidad",
            "Estamos confirmando tu verificación con Didit v3 y RENIEC. Te avisaremos en la app.",
        ),
    };
    let safe_session: String = q
        .get("verificationSessionId")
        .or_else(|| q.get("session_id"))
        .map(|s| {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .take(64)
                .collect()
        })
        .unwrap_or_default();
    let deep_link = if safe_session.is_empty() {
        "kuota://kyc/callback".to_string()
    } else {
        format!("kuota://kyc/callback?session_id={safe_session}")
    };
    Html(format!(
        r#"<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kuota KYC · {headline}</title>
<style>body{{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;padding:20px}}
.card{{max-width:440px;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:28px;box-shadow:0 12px 32px rgba(15,23,42,.08)}}
.badge{{display:inline-block;padding:4px 10px;border-radius:999px;background:#e0f2fe;color:#0369a1;font-weight:700;font-size:12px;letter-spacing:.04em}}
h1{{margin:14px 0 8px;font-size:22px}}p{{color:#475569;line-height:1.5;margin:0 0 22px}}
.btn{{display:block;text-align:center;padding:13px 18px;border-radius:12px;text-decoration:none;font-weight:700;margin-bottom:10px}}
.primary{{background:#0052ff;color:#fff}}.secondary{{background:#f1f5f9;color:#0f172a}}</style></head>
<body><main class="card"><span class="badge">{badge}</span><h1>{headline}</h1><p>{detail}</p>
<a class="btn primary" href="{deep_link}">Volver a Kuota App</a>
<a class="btn secondary" href="/">Abrir Kuota Web</a></main></body></html>"#
    ))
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
