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

struct HealthEvaluation {
    healthy: bool,
    status: &'static str,
    storage_mode: String,
    database_connected: bool,
    database_error: Option<String>,
    migrations_applied: usize,
    sandbox_blocked: bool,
    payments_live: bool,
    errors: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
fn build_health_evaluation(
    is_prod: bool,
    sandbox: bool,
    sandbox_blocked: bool,
    payments_live: bool,
    database_url_configured: bool,
    has_pg_pool: bool,
    initial_storage_mode: &str,
    database_connected: bool,
    live_db_err: Option<String>,
    migrations_applied: usize,
    migration_err: Option<String>,
) -> HealthEvaluation {
    let in_memory_sandbox_allowed = !is_prod && sandbox && !database_url_configured;

    let mut errors: Vec<String> = Vec::new();
    if sandbox_blocked {
        errors.push(
            "SANDBOX_BLOCKED: KUOTA_SANDBOX está habilitado en producción; pagos bloqueados (503)."
                .into(),
        );
    }

    let storage_mode = if database_connected {
        initial_storage_mode.to_string()
    } else if has_pg_pool {
        "DATABASE_UNREACHABLE".to_string()
    } else {
        initial_storage_mode.to_string()
    };

    if !database_connected && !in_memory_sandbox_allowed {
        let detail = live_db_err.clone().unwrap_or_else(|| {
            "No hay conexión activa a PostgreSQL (DATABASE_URL faltante o inalcanzable).".into()
        });
        errors.push(format!("{storage_mode}: {detail}"));
    }

    if database_connected && is_prod && migrations_applied == 0 {
        let detail = migration_err.unwrap_or_else(|| {
            "PostgreSQL conectado pero schema_migrations reporta 0 migraciones aplicadas.".into()
        });
        errors.push(format!("MIGRATIONS_NOT_APPLIED: {detail}"));
    } else if let Some(merr) = migration_err
        && is_prod
    {
        errors.push(format!("MIGRATIONS_ERROR: {merr}"));
    }

    let healthy = errors.is_empty();
    let status = if healthy {
        if in_memory_sandbox_allowed {
            "SANDBOX_IN_MEMORY"
        } else {
            "OK"
        }
    } else {
        "UNHEALTHY"
    };

    HealthEvaluation {
        healthy,
        status,
        storage_mode,
        database_connected,
        database_error: live_db_err,
        migrations_applied,
        sandbox_blocked,
        payments_live,
        errors,
    }
}

async fn evaluate_health(state: &AppState) -> HealthEvaluation {
    let migrations_applied = state.current_migrations_applied().await;
    let startup_db_err = state.database_error.read().await.clone();
    let migration_err = state.migration_error.read().await.clone();

    let (database_connected, live_db_err) = match state.pg_pool {
        Some(ref pool) => match sqlx::query("SELECT 1").execute(pool).await {
            Ok(_) => (true, None),
            Err(err) => (false, Some(format!("PostgreSQL SELECT 1 falló: {err}"))),
        },
        None => (false, startup_db_err),
    };

    build_health_evaluation(
        state.config.is_prod,
        state.config.sandbox,
        state.config.sandbox_blocked,
        state.config.payments_live(),
        state.config.database_url.is_some(),
        state.pg_pool.is_some(),
        &state.storage_mode,
        database_connected,
        live_db_err,
        migrations_applied,
        migration_err,
    )
}

pub async fn health_ok(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let eval = evaluate_health(&state).await;
    let code = if eval.healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(json!({
            "ok": eval.healthy,
            "status": eval.status,
            "environment": if state.config.is_prod { "production" } else { "development" },
            "engine": "kuota-rust-axum",
            "version": KUOTA_API_VERSION,
            "storage_mode": eval.storage_mode,
            "database_connected": eval.database_connected,
            "database_error": eval.database_error,
            "migrations_applied": eval.migrations_applied,
            "sandbox": state.config.sandbox,
            "sandbox_blocked": eval.sandbox_blocked,
            "errors": eval.errors,
        })),
    )
}

pub async fn health_deep(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let eval = evaluate_health(&state).await;
    let st = state.store.read().await;
    let code = if eval.healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(DeepHealthResponse {
            ok: eval.healthy,
            status: eval.status.into(),
            environment: if state.config.is_prod {
                "production".into()
            } else {
                "development".into()
            },
            engine: "kuota-rust-axum-tokio".into(),
            version: KUOTA_API_VERSION.into(),
            latest_app_version_code: KUOTA_LATEST_APP_VERSION_CODE,
            storage_mode: eval.storage_mode,
            database_connected: eval.database_connected,
            database_error: eval.database_error,
            sandbox: state.config.sandbox,
            sandbox_blocked: eval.sandbox_blocked,
            payments_live: eval.payments_live,
            migrations_applied: eval.migrations_applied,
            errors: eval.errors,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prod_without_db_is_unhealthy() {
        let ev = build_health_evaluation(
            true,
            false,
            false,
            false,
            false,
            false,
            "DATABASE_MISSING",
            false,
            Some("DATABASE_URL no está configurada".into()),
            0,
            None,
        );
        assert!(!ev.healthy);
        assert_eq!(ev.status, "UNHEALTHY");
        assert!(!ev.database_connected);
        assert_eq!(ev.storage_mode, "DATABASE_MISSING");
        assert!(ev.errors.iter().any(|e| e.contains("DATABASE_MISSING")));
    }

    #[test]
    fn prod_with_db_and_zero_migrations_is_unhealthy() {
        let ev = build_health_evaluation(
            true,
            false,
            false,
            true,
            true,
            true,
            "POSTGRESQL_POOL",
            true,
            None,
            0,
            None,
        );
        assert!(!ev.healthy);
        assert_eq!(ev.status, "UNHEALTHY");
        assert!(ev.database_connected);
        assert!(ev.errors.iter().any(|e| e.contains("MIGRATIONS_NOT_APPLIED")));
    }

    #[test]
    fn prod_with_db_and_migrations_applied_is_healthy() {
        let ev = build_health_evaluation(
            true,
            false,
            false,
            true,
            true,
            true,
            "POSTGRESQL_POOL",
            true,
            None,
            73,
            None,
        );
        assert!(ev.healthy);
        assert_eq!(ev.status, "OK");
        assert!(ev.database_connected);
        assert!(ev.errors.is_empty());
    }

    #[test]
    fn prod_with_dropped_db_pool_marks_database_unreachable() {
        let ev = build_health_evaluation(
            true,
            false,
            false,
            true,
            true,
            true,
            "POSTGRESQL_POOL",
            false,
            Some("PostgreSQL SELECT 1 falló: connection reset".into()),
            73,
            None,
        );
        assert!(!ev.healthy);
        assert_eq!(ev.status, "UNHEALTHY");
        assert_eq!(ev.storage_mode, "DATABASE_UNREACHABLE");
        assert!(ev.errors.iter().any(|e| e.contains("DATABASE_UNREACHABLE")));
    }
}
