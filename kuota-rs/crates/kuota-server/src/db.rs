//! Capa SQLx PostgreSQL sobre las 64 migraciones reales de Kuota (`backend/migrations/*.sql`).
//! Cuando `DATABASE_URL` está configurado:
//! - Ejecuta migraciones pendientes ordenadas léxicamente y registra su historial en `public.schema_migrations`.
//! - Persiste de forma asíncrona caché RENIEC, eventos KYC Didit, grafo GS1 GTIN, vouchers y extractos bancarios.

use chrono::{Duration, Utc};
use kuota_core::domain::{
    BankEntryRecord, DniLookupResult, FaceMatchEvaluation, GtinKnowledgeRecord, KycStatusRecord,
    VoucherRecord,
};
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// Descubre los archivos `*.sql` de migración ordenados léxicamente (`0001_core.sql` .. `0064_*.sql`).
pub fn discover_migrations(dir: &Path) -> Vec<(String, String)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let mut files: Vec<(String, std::path::PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let path = e.path();
            if path.extension().and_then(|s| s.to_str()) == Some("sql") {
                let name = path.file_name()?.to_string_lossy().to_string();
                Some((name, path))
            } else {
                None
            }
        })
        .collect();
    files.sort_by(|a, b| a.0.cmp(&b.0));

    files
        .into_iter()
        .filter_map(|(name, path)| fs::read_to_string(path).ok().map(|sql| (name, sql)))
        .collect()
}

/// Aplica las migraciones pendientes en PostgreSQL con esquema 100 % compatible con `backend/src/db/migrate.ts`
/// (`public.schema_migrations(version, checksum, applied_at)`) y devuelve el total de migraciones registradas.
pub async fn apply_migrations(pool: &PgPool, dir: &Path) -> Result<usize, String> {
    let discovered = discover_migrations(dir);
    if discovered.is_empty() {
        if let Ok(cnt) = count_applied_migrations(pool).await
            && cnt > 0
        {
            tracing::info!(
                dir = %dir.display(),
                total_migrations = cnt,
                "Sin carpeta de migraciones SQL local; usando conteo existente en schema_migrations"
            );
            return Ok(cnt);
        }
        tracing::warn!(
            dir = %dir.display(),
            "Sin carpeta de migraciones SQL local y 0 migraciones registradas en schema_migrations"
        );
        return Ok(0);
    }

    if let Err(err) = sqlx::query(
        "CREATE TABLE IF NOT EXISTS public.schema_migrations (
            version TEXT PRIMARY KEY,
            checksum TEXT NOT NULL,
            applied_at TEXT NOT NULL
        )",
    )
    .execute(pool)
    .await
    {
        // Si el rol runtime no tiene permiso DDL, al menos devolvemos el conteo real ya aplicado.
        if let Ok(cnt) = count_applied_migrations(pool).await {
            tracing::info!(
                total_migrations = cnt,
                "Rol runtime sin permiso DDL; usando conteo de schema_migrations existente"
            );
            return Ok(cnt);
        }
        return Err(format!("Error creando tabla schema_migrations: {err}"));
    }

    let rows = sqlx::query("SELECT version FROM public.schema_migrations")
        .fetch_all(pool)
        .await
        .map_err(|e| format!("Error leyendo schema_migrations: {e}"))?;

    let mut applied: HashSet<String> = rows
        .into_iter()
        .filter_map(|r| r.try_get::<String, _>("version").ok())
        .collect();

    let mut newly_applied = 0usize;
    for (filename, sql) in &discovered {
        if applied.contains(filename) {
            continue;
        }
        let checksum = kuota_crypto::sha256_hex(sql.as_bytes());
        if let Err(err) = sqlx::raw_sql(sql).execute(pool).await {
            tracing::warn!(migration = %filename, error = %err, "Migración SQL omitida o ya aplicada parcialmente");
            continue;
        }
        let _ = sqlx::query(
            "INSERT INTO public.schema_migrations (version, checksum, applied_at) VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING",
        )
        .bind(filename)
        .bind(&checksum)
        .bind(Utc::now().to_rfc3339())
        .execute(pool)
        .await;
        applied.insert(filename.clone());
        newly_applied += 1;
    }

    tracing::info!(
        total_migrations = applied.len(),
        newly_applied,
        discovered = discovered.len(),
        "Migraciones PostgreSQL sincronizadas"
    );
    Ok(applied.len())
}

pub async fn count_applied_migrations(pool: &PgPool) -> Result<usize, String> {
    let row = sqlx::query("SELECT COUNT(*)::BIGINT AS cnt FROM public.schema_migrations")
        .fetch_one(pool)
        .await
        .map_err(|e| format!("Error contando schema_migrations: {e}"))?;
    let cnt: i64 = row.try_get("cnt").unwrap_or(0);
    Ok(cnt.max(0) as usize)
}

/// Persiste un documento JSONB del ecosistema Rust en `public.kuota_rust_documents` (migración 0065).
pub async fn persist_document<T: serde::Serialize>(
    pool: &PgPool,
    collection: &str,
    doc_id: &str,
    value: &T,
) {
    let Ok(payload) = serde_json::to_value(value) else {
        return;
    };
    let _ = sqlx::query(
        "INSERT INTO public.kuota_rust_documents (collection, doc_id, payload, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (collection, doc_id) DO UPDATE SET
           payload = EXCLUDED.payload,
           updated_at = NOW()",
    )
    .bind(collection)
    .bind(doc_id)
    .bind(payload)
    .execute(pool)
    .await;
}

/// Lee un documento JSONB específico por colección y clave desde PostgreSQL 18.
pub async fn load_document<T: serde::de::DeserializeOwned>(
    pool: &PgPool,
    collection: &str,
    doc_id: &str,
) -> Option<T> {
    let row = sqlx::query(
        "SELECT payload FROM public.kuota_rust_documents WHERE collection = $1 AND doc_id = $2",
    )
    .bind(collection)
    .bind(doc_id)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()?;
    let val: serde_json::Value = row.try_get("payload").ok()?;
    serde_json::from_value::<T>(val).ok()
}

/// Lee todos los documentos persistidos de una colección desde PostgreSQL 18.
pub async fn load_collection<T: serde::de::DeserializeOwned>(
    pool: &PgPool,
    collection: &str,
) -> Vec<T> {
    let Ok(rows) = sqlx::query(
        "SELECT payload FROM public.kuota_rust_documents
         WHERE collection = $1 ORDER BY updated_at DESC LIMIT 500",
    )
    .bind(collection)
    .fetch_all(pool)
    .await
    else {
        return vec![];
    };
    rows.into_iter()
        .filter_map(|r| {
            let val: serde_json::Value = r.try_get("payload").ok()?;
            serde_json::from_value::<T>(val).ok()
        })
        .collect()
}

pub async fn lookup_reniec_cache(pool: &PgPool, dni: &str) -> Option<DniLookupResult> {
    let row = sqlx::query(
        "SELECT dni, nombres, apellido_paterno, apellido_materno, full_name, source, expires_at
         FROM public.reniec_identity_cache WHERE dni = $1",
    )
    .bind(dni)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()?;

    let expires_at: String = row.try_get("expires_at").ok()?;
    if let Ok(exp) = chrono::DateTime::parse_from_rfc3339(&expires_at)
        && exp.with_timezone(&Utc) <= Utc::now()
    {
        return None;
    }

    Some(DniLookupResult {
        dni: row.try_get("dni").ok()?,
        nombres: row.try_get("nombres").ok()?,
        apellido_paterno: row.try_get("apellido_paterno").ok()?,
        apellido_materno: row.try_get("apellido_materno").ok()?,
        full_name: row.try_get("full_name").ok()?,
        source: row.try_get("source").unwrap_or_else(|_| "DECOLECTA".into()),
        verified: true,
        cached: true,
    })
}

pub async fn persist_reniec_cache(pool: &PgPool, res: &DniLookupResult) {
    let now = Utc::now();
    let expires = now + Duration::days(30);
    let _ = sqlx::query(
        "INSERT INTO public.reniec_identity_cache
         (dni, nombres, apellido_paterno, apellido_materno, full_name, verification_digit, source, cached_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8)
         ON CONFLICT (dni) DO UPDATE SET
           nombres = EXCLUDED.nombres,
           apellido_paterno = EXCLUDED.apellido_paterno,
           apellido_materno = EXCLUDED.apellido_materno,
           full_name = EXCLUDED.full_name,
           source = EXCLUDED.source,
           cached_at = EXCLUDED.cached_at,
           expires_at = EXCLUDED.expires_at",
    )
    .bind(&res.dni)
    .bind(&res.nombres)
    .bind(&res.apellido_paterno)
    .bind(&res.apellido_materno)
    .bind(&res.full_name)
    .bind(&res.source)
    .bind(now.to_rfc3339())
    .bind(expires.to_rfc3339())
    .execute(pool)
    .await;
}

pub async fn persist_kyc_webhook_event(
    pool: &PgPool,
    event_id: &str,
    session_id: &str,
    status: &str,
) {
    let _ = sqlx::query(
        "INSERT INTO public.kyc_webhook_events (event_id, session_id, status, received_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(event_id)
    .bind(session_id)
    .bind(status)
    .bind(Utc::now().to_rfc3339())
    .execute(pool)
    .await;
}

/// Persiste el estado y resumen no biométrico de KYC en `public.kyc_requests` y `public.merchant_profiles`.
/// Respeta Ley 29733 (jamás guarda imágenes ni plantillas biométricas) y guarda P0-09 (no degrada APPROVED).
pub async fn persist_kyc_request(
    pool: &PgPool,
    rec: &KycStatusRecord,
    onboarding_session_id: Option<&str>,
    summary_json: &serde_json::Value,
) {
    let public_id = rec
        .request_id
        .clone()
        .unwrap_or_else(|| format!("kyc_{}", rec.merchant_id));
    let id = format!("kycr_{}", rec.merchant_id);
    let progress_pct: i32 = match rec.status.as_str() {
        "APPROVED" | "REJECTED" | "DECLINED" => 100,
        "IN_REVIEW" => 80,
        "IN_PROGRESS" => 50,
        _ => 0,
    };
    let verified_at = matches!(rec.status.as_str(), "APPROVED" | "REJECTED" | "DECLINED")
        .then(|| rec.updated_at.clone());
    let summary_str = summary_json.to_string();

    let res = sqlx::query(
        "INSERT INTO public.kyc_requests
         (id, merchant_id, session_id, public_id, status, progress_pct, provider,
          provider_session_id, verification_url, decision_status, decision_reason,
          decision_summary_json, verified_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (id) DO UPDATE SET
           merchant_id = COALESCE(EXCLUDED.merchant_id, public.kyc_requests.merchant_id),
           status = CASE
             WHEN public.kyc_requests.status = 'APPROVED' THEN 'APPROVED'
             ELSE EXCLUDED.status
           END,
           progress_pct = CASE
             WHEN public.kyc_requests.status = 'APPROVED' THEN 100
             ELSE EXCLUDED.progress_pct
           END,
           provider = EXCLUDED.provider,
           provider_session_id = COALESCE(EXCLUDED.provider_session_id, public.kyc_requests.provider_session_id),
           verification_url = COALESCE(EXCLUDED.verification_url, public.kyc_requests.verification_url),
           decision_status = CASE
             WHEN public.kyc_requests.status = 'APPROVED' THEN public.kyc_requests.decision_status
             ELSE EXCLUDED.decision_status
           END,
           decision_reason = CASE
             WHEN public.kyc_requests.status = 'APPROVED' THEN public.kyc_requests.decision_reason
             ELSE EXCLUDED.decision_reason
           END,
           decision_summary_json = EXCLUDED.decision_summary_json,
           verified_at = COALESCE(public.kyc_requests.verified_at, EXCLUDED.verified_at),
           updated_at = EXCLUDED.updated_at",
    )
    .bind(&id)
    .bind(&rec.merchant_id)
    .bind(onboarding_session_id)
    .bind(&public_id)
    .bind(&rec.status)
    .bind(progress_pct)
    .bind(&rec.provider)
    .bind(&rec.session_id)
    .bind(&rec.verification_url)
    .bind(&rec.status)
    .bind(&rec.decision_reason)
    .bind(&summary_str)
    .bind(&verified_at)
    .bind(&rec.updated_at)
    .execute(pool)
    .await;

    if let Err(err) = res {
        tracing::warn!(error = %err, merchant_id = %rec.merchant_id, "No se pudo persistir kyc_requests (migración 0066 o permisos)");
    }

    let _ = sqlx::query(
        "UPDATE public.merchant_profiles
         SET kyc_status = CASE WHEN kyc_status = 'APPROVED' THEN 'APPROVED' ELSE $1 END,
             updated_at = $2
         WHERE id = $3",
    )
    .bind(&rec.status)
    .bind(&rec.updated_at)
    .bind(&rec.merchant_id)
    .execute(pool)
    .await;
}

/// Sincroniza `identity_level` (0, 1 o 2) en `public.merchant_profiles` (migración 0071) sin degradar.
pub async fn update_merchant_identity_level(
    pool: &PgPool,
    merchant_id: &str,
    identity_level: u8,
    updated_at: &str,
) {
    let lvl = i16::from(identity_level.min(2));
    let _ = sqlx::query(
        "UPDATE public.merchant_profiles
         SET identity_level = GREATEST(COALESCE(identity_level, 0), $1),
             updated_at = $2
         WHERE id = $3",
    )
    .bind(lvl)
    .bind(updated_at)
    .bind(merchant_id)
    .execute(pool)
    .await;
}

/// Hidrata registros KYC desde `public.kyc_requests` tras un reinicio en Railway.
pub async fn load_kyc_records(pool: &PgPool) -> Vec<KycStatusRecord> {
    let Ok(rows) = sqlx::query(
        "SELECT merchant_id, public_id, status, provider, provider_session_id,
                verification_url, decision_reason, updated_at
         FROM public.kyc_requests
         WHERE merchant_id IS NOT NULL
         ORDER BY updated_at DESC
         LIMIT 500",
    )
    .fetch_all(pool)
    .await
    else {
        return vec![];
    };
    rows.into_iter()
        .filter_map(|r| {
            let merchant_id: String = r.try_get("merchant_id").ok()?;
            let verification_url: Option<String> = r.try_get("verification_url").ok().flatten();
            Some(KycStatusRecord {
                merchant_id,
                request_id: r.try_get("public_id").ok(),
                status: r.try_get("status").unwrap_or_else(|_| "NOT_STARTED".into()),
                provider: r.try_get("provider").unwrap_or_else(|_| "DIDIT".into()),
                session_id: r.try_get("provider_session_id").ok().flatten(),
                url: verification_url.clone(),
                verification_url,
                decision_reason: r.try_get("decision_reason").ok().flatten(),
                verified_dni: None,
                verified_name: None,
                updated_at: r
                    .try_get("updated_at")
                    .unwrap_or_else(|_| Utc::now().to_rfc3339()),
            })
        })
        .collect()
}

/// P0-8: verifica topes diarios de sesiones Didit en `public.didit_session_log` (por comercio 24h y global día UTC)
/// y registra la nueva sesión cuando el cupo está disponible.
pub async fn check_and_log_didit_session(
    pool: &PgPool,
    merchant_key: &str,
    session_type: &str,
    per_merchant_cap: u32,
    global_cap: u32,
) -> Result<(), (u16, &'static str, &'static str)> {
    let since_24h = (Utc::now() - Duration::hours(24)).to_rfc3339();
    let today_utc = format!("{}T00:00:00+00:00", Utc::now().format("%Y-%m-%d"));

    let merchant_count = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.didit_session_log
         WHERE merchant_key = $1 AND created_at >= $2",
    )
    .bind(merchant_key)
    .bind(&since_24h)
    .fetch_one(pool)
    .await
    .and_then(|r| r.try_get::<i64, _>("cnt"));

    let global_count = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.didit_session_log
         WHERE created_at >= $1",
    )
    .bind(&today_utc)
    .fetch_one(pool)
    .await
    .and_then(|r| r.try_get::<i64, _>("cnt"));

    if let (Ok(mc), Ok(gc)) = (merchant_count, global_count) {
        if mc >= i64::from(per_merchant_cap) {
            return Err((
                429,
                "DIDIT_MERCHANT_CAP_EXCEEDED",
                "Límite diario de verificaciones Didit alcanzado para este comercio. Inténtalo en 24 horas.",
            ));
        }
        if gc >= i64::from(global_cap) {
            return Err((
                429,
                "DIDIT_GLOBAL_CAP_EXCEEDED",
                "Capacidad diaria de verificaciones agotada. Intenta mañana.",
            ));
        }
        let log_id = kuota_crypto::random_id("dsl", 8);
        let _ = sqlx::query(
            "INSERT INTO public.didit_session_log (id, merchant_key, type, created_at)
             VALUES ($1, $2, $3, $4)",
        )
        .bind(&log_id)
        .bind(merchant_key)
        .bind(session_type)
        .bind(Utc::now().to_rfc3339())
        .execute(pool)
        .await;
    }
    Ok(())
}

/// Persiste consentimiento legal/biométrico en `public.legal_consents` (migraciones 0061 + 0066).
#[allow(clippy::too_many_arguments)]
pub async fn persist_legal_consent(
    pool: &PgPool,
    id: &str,
    actor_type: &str,
    actor_id: Option<&str>,
    phone: Option<&str>,
    privacy_version: &str,
    terms_version: &str,
    cross_border_accepted: bool,
    marketing_opt_in: bool,
    biometric_kyc_accepted: bool,
    biometric_notice_version: Option<&str>,
    source: &str,
    ip_hash: Option<&str>,
    created_at: &str,
) {
    let res = sqlx::query(
        "INSERT INTO public.legal_consents
         (id, actor_type, actor_id, phone, privacy_version, terms_version,
          cross_border_accepted, marketing_opt_in, biometric_kyc_accepted,
          biometric_notice_version, source, ip_hash, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(actor_type)
    .bind(actor_id)
    .bind(phone)
    .bind(privacy_version)
    .bind(terms_version)
    .bind(cross_border_accepted)
    .bind(marketing_opt_in)
    .bind(biometric_kyc_accepted)
    .bind(biometric_notice_version)
    .bind(source)
    .bind(ip_hash)
    .bind(created_at)
    .execute(pool)
    .await;

    if res.is_err() {
        // Fallback si la migración 0066 todavía está aplicándose en segundo plano
        let _ = sqlx::query(
            "INSERT INTO public.legal_consents
             (id, actor_type, actor_id, phone, privacy_version, terms_version,
              cross_border_accepted, marketing_opt_in, source, ip_hash, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(id)
        .bind(actor_type)
        .bind(actor_id)
        .bind(phone)
        .bind(privacy_version)
        .bind(terms_version)
        .bind(cross_border_accepted)
        .bind(marketing_opt_in)
        .bind(source)
        .bind(ip_hash)
        .bind(created_at)
        .execute(pool)
        .await;
    }
}

/// Persiste una evaluación facial no biométrica en `public.kyc_face_evaluations` (migración 0067).
/// Jamás guarda imágenes, crops, landmarks ni embeddings (Ley N.° 29733).
pub async fn persist_face_evaluation(pool: &PgPool, ev: &FaceMatchEvaluation) {
    let issues_json =
        serde_json::to_string(&ev.quality_issues).unwrap_or_else(|_| "[]".to_string());
    let _ = sqlx::query(
        "INSERT INTO public.kyc_face_evaluations
         (id, kyc_request_id, merchant_id, mode, model_id, detector_id, threshold_low, threshold_high,
          cosine_score, decision_band, dni_det_score, selfie_det_score, quality_code,
          quality_issues_json, dni_front_hmac_sha256, selfie_hmac_sha256, latency_ms, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(&ev.id)
    .bind(&ev.kyc_request_id)
    .bind(&ev.merchant_id)
    .bind(&ev.mode)
    .bind(&ev.model_id)
    .bind(&ev.detector_id)
    .bind(ev.threshold_low as f64)
    .bind(ev.threshold_high as f64)
    .bind(ev.cosine_score.map(|s| s as f64))
    .bind(ev.decision_band.as_str())
    .bind(ev.dni_det_score.map(|s| s as f64))
    .bind(ev.selfie_det_score.map(|s| s as f64))
    .bind(&ev.quality_code)
    .bind(&issues_json)
    .bind(&ev.dni_front_hmac_sha256)
    .bind(&ev.selfie_hmac_sha256)
    .bind(ev.latency_ms as i32)
    .bind(&ev.created_at)
    .execute(pool)
    .await;
}

/// Cuenta rechazos faciales (`FAIL_MISMATCH`) en las últimas 24 h para la regla de 3 intentos.
pub async fn count_recent_face_mismatches(pool: &PgPool, merchant_id: &str) -> Option<usize> {
    let since_24h = (Utc::now() - Duration::hours(24)).to_rfc3339();
    let row = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.kyc_face_evaluations
         WHERE merchant_id = $1 AND decision_band = 'FAIL_MISMATCH' AND created_at >= $2",
    )
    .bind(merchant_id)
    .bind(&since_24h)
    .fetch_one(pool)
    .await
    .ok()?;
    let cnt: i64 = row.try_get("cnt").ok()?;
    Some(cnt.max(0) as usize)
}

/// Purga automática de retención (180 días, Ley N.° 29733) sobre `public.kyc_face_evaluations`.
pub async fn purge_expired_face_evaluations(pool: &PgPool, retention_days: i64) -> u64 {
    let cutoff = (Utc::now() - Duration::days(retention_days.max(1))).to_rfc3339();
    let sql_deleted = sqlx::query("DELETE FROM public.kyc_face_evaluations WHERE created_at < $1")
        .bind(&cutoff)
        .execute(pool)
        .await
        .map(|r| r.rows_affected())
        .unwrap_or(0);
    let _ = sqlx::query(
        "DELETE FROM public.kuota_rust_documents
         WHERE collection = 'kyc_face_evaluations'
           AND updated_at < NOW() - ($1::INT * INTERVAL '1 day')",
    )
    .bind(retention_days.max(1) as i32)
    .execute(pool)
    .await;
    sql_deleted
}

/// Supresión ARCO inmediata de evaluaciones faciales de un comercio (sin tocar obligaciones tributarias).
pub async fn purge_merchant_face_evaluations(pool: &PgPool, merchant_id: &str) {
    let _ = sqlx::query("DELETE FROM public.kyc_face_evaluations WHERE merchant_id = $1")
        .bind(merchant_id)
        .execute(pool)
        .await;
    let _ = sqlx::query(
        "DELETE FROM public.kuota_rust_documents
         WHERE collection = 'kyc_face_evaluations'
           AND payload->>'merchant_id' = $1",
    )
    .bind(merchant_id)
    .execute(pool)
    .await;
}

/// Persiste una solicitud de eliminación de cuenta ARCO en `public.account_deletion_requests` (0032 + 0035).
pub async fn persist_account_deletion_request(
    pool: &PgPool,
    id: &str,
    actor_type: &str,
    actor_id: &str,
    reason: &str,
    source: &str,
    requested_at: &str,
) {
    let _ = sqlx::query(
        "INSERT INTO public.account_deletion_requests
         (id, actor_type, actor_id, reason, status, source, requested_at)
         VALUES ($1, $2, $3, $4, 'REQUESTED', $5, $6)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(actor_type)
    .bind(actor_id)
    .bind(reason)
    .bind(source)
    .bind(requested_at)
    .execute(pool)
    .await;
}

/// Revoca en PostgreSQL el consentimiento biométrico de un comercio (Ley N.° 29733).
pub async fn revoke_merchant_biometric_consent(pool: &PgPool, merchant_id: &str, revoked_at: &str) {
    let _ = sqlx::query(
        "UPDATE public.legal_consents
         SET biometric_kyc_accepted = FALSE,
             biometric_face_accepted = FALSE,
             biometric_revoked_at = COALESCE(biometric_revoked_at, $2)
         WHERE actor_id = $1",
    )
    .bind(merchant_id)
    .bind(revoked_at)
    .execute(pool)
    .await;
}

pub async fn lookup_gtin_knowledge(pool: &PgPool, gtin: &str) -> Option<GtinKnowledgeRecord> {
    let row = sqlx::query(
        "SELECT gtin, gtin14, gs1_origin, canonical_name, brand, presentation, category, unit,
                COALESCE(description, '') AS description, median_price_cents, sample_count, source
         FROM public.global_product_gtins WHERE gtin = $1 OR gtin14 = $1 LIMIT 1",
    )
    .bind(gtin)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()?;

    Some(GtinKnowledgeRecord {
        gtin: row.try_get("gtin").ok()?,
        gtin14: row.try_get("gtin14").ok()?,
        gs1_origin: row.try_get("gs1_origin").unwrap_or_else(|_| "GS1 Internacional".into()),
        canonical_name: row.try_get("canonical_name").ok()?,
        brand: row.try_get("brand").ok(),
        presentation: row.try_get("presentation").ok(),
        category: row.try_get("category").unwrap_or_else(|_| "General".into()),
        unit: row.try_get("unit").unwrap_or_else(|_| "unidad".into()),
        description: row.try_get("description").unwrap_or_default(),
        median_price_cents: row.try_get::<i32, _>("median_price_cents").unwrap_or(0) as i64,
        sample_count: row.try_get("sample_count").unwrap_or(1),
        source: row.try_get("source").unwrap_or_else(|_| "PG_GRAPH".into()),
    })
}

pub async fn persist_gtin_knowledge(pool: &PgPool, rec: &GtinKnowledgeRecord) {
    let _ = sqlx::query(
        "INSERT INTO public.global_product_gtins
         (gtin, gtin14, gs1_origin, canonical_name, brand, presentation, category, unit, description, median_price_cents, sample_count, source, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
         ON CONFLICT (gtin) DO UPDATE SET
           canonical_name = EXCLUDED.canonical_name,
           brand = COALESCE(EXCLUDED.brand, public.global_product_gtins.brand),
           presentation = COALESCE(EXCLUDED.presentation, public.global_product_gtins.presentation),
           category = EXCLUDED.category,
           median_price_cents = CASE
             WHEN EXCLUDED.median_price_cents > 0 THEN ((public.global_product_gtins.median_price_cents + EXCLUDED.median_price_cents) / 2)
             ELSE public.global_product_gtins.median_price_cents
           END,
           sample_count = public.global_product_gtins.sample_count + 1,
           updated_at = NOW()",
    )
    .bind(&rec.gtin)
    .bind(&rec.gtin14)
    .bind(&rec.gs1_origin)
    .bind(&rec.canonical_name)
    .bind(&rec.brand)
    .bind(&rec.presentation)
    .bind(&rec.category)
    .bind(&rec.unit)
    .bind(&rec.description)
    .bind(rec.median_price_cents as i32)
    .bind(rec.sample_count)
    .bind(&rec.source)
    .execute(pool)
    .await;
}

pub async fn persist_voucher(pool: &PgPool, v: &VoucherRecord) {
    let _ = sqlx::query(
        "INSERT INTO public.payment_vouchers
         (id, merchant_id, source, channel, amount_cents, operation_ref, security_code, payer_name,
          customer_phone, order_id, raw_text, voucher_fingerprint, status, confidence_score,
          match_reason, matched_entry_id, matched_sale_id, reconciled_at, rejected_reason, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           confidence_score = EXCLUDED.confidence_score,
           match_reason = EXCLUDED.match_reason,
           matched_entry_id = EXCLUDED.matched_entry_id,
           matched_sale_id = EXCLUDED.matched_sale_id,
           reconciled_at = EXCLUDED.reconciled_at,
           rejected_reason = EXCLUDED.rejected_reason",
    )
    .bind(&v.id)
    .bind(&v.merchant_id)
    .bind(&v.source)
    .bind(&v.channel)
    .bind(v.amount_cents as i32)
    .bind(&v.operation_ref)
    .bind(&v.security_code)
    .bind(&v.payer_name)
    .bind(&v.customer_phone)
    .bind(&v.order_id)
    .bind(&v.raw_text)
    .bind(&v.voucher_fingerprint)
    .bind(&v.status)
    .bind(v.confidence_score as i32)
    .bind(&v.match_reason)
    .bind(&v.matched_entry_id)
    .bind(&v.matched_sale_id)
    .bind(&v.reconciled_at)
    .bind(&v.rejected_reason)
    .bind(&v.created_at)
    .execute(pool)
    .await;
}

pub async fn persist_bank_entry(pool: &PgPool, e: &BankEntryRecord, dedupe_hash: &str) {
    let _ = sqlx::query(
        "INSERT INTO public.bank_statement_entries
         (id, merchant_id, source, bank_name, channel, amount_cents, currency, operation_ref,
          security_code, payer_name, description, occurred_at, dedupe_hash, status, matched_voucher_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'PEN',$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (merchant_id, dedupe_hash) DO NOTHING",
    )
    .bind(&e.id)
    .bind(&e.merchant_id)
    .bind(&e.source)
    .bind(&e.bank_name)
    .bind(&e.channel)
    .bind(e.amount_cents as i32)
    .bind(&e.operation_ref)
    .bind(&e.security_code)
    .bind(&e.payer_name)
    .bind(&e.description)
    .bind(&e.occurred_at)
    .bind(dedupe_hash)
    .bind(&e.status)
    .bind(&e.matched_voucher_id)
    .bind(&e.created_at)
    .execute(pool)
    .await;
}

/// Persiste un intento de envío OTP en `public.otp_send_log` (migración 0070).
pub async fn insert_otp_send_log(pool: &PgPool, entry: &crate::state::OtpSendLogEntry) {
    let _ = sqlx::query(
        "INSERT INTO public.otp_send_log
         (id, phone, ip, purpose, provider, delivered, error_code, cost_usd_micros, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(&entry.id)
    .bind(&entry.phone)
    .bind(&entry.ip)
    .bind(&entry.purpose)
    .bind(&entry.provider)
    .bind(entry.delivered)
    .bind(&entry.error_code)
    .bind(entry.cost_usd_micros)
    .bind(entry.created_at.to_rfc3339())
    .execute(pool)
    .await;
}

/// Consulta en `public.otp_send_log` los conteos por teléfono (última hora, últimas 24 h),
/// conteo global del día UTC y último envío al teléfono.
pub async fn query_otp_cap_counts(
    pool: &PgPool,
    phone: &str,
    now: chrono::DateTime<Utc>,
) -> Option<(usize, usize, usize, Option<chrono::DateTime<Utc>>)> {
    let since_hour = (now - Duration::hours(1)).to_rfc3339();
    let since_day_rolling = (now - Duration::hours(24)).to_rfc3339();
    let since_utc_day = now
        .date_naive()
        .and_hms_opt(0, 0, 0)?
        .and_utc()
        .to_rfc3339();

    let hour_cnt: i64 = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.otp_send_log WHERE phone = $1 AND created_at >= $2",
    )
    .bind(phone)
    .bind(&since_hour)
    .fetch_one(pool)
    .await
    .ok()?
    .try_get("cnt")
    .unwrap_or(0);

    let day_cnt: i64 = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.otp_send_log WHERE phone = $1 AND created_at >= $2",
    )
    .bind(phone)
    .bind(&since_day_rolling)
    .fetch_one(pool)
    .await
    .ok()?
    .try_get("cnt")
    .unwrap_or(0);

    let global_cnt: i64 = sqlx::query(
        "SELECT COUNT(*)::BIGINT AS cnt FROM public.otp_send_log WHERE created_at >= $1",
    )
    .bind(&since_utc_day)
    .fetch_one(pool)
    .await
    .ok()?
    .try_get("cnt")
    .unwrap_or(0);

    let latest_raw: Option<String> = sqlx::query(
        "SELECT created_at FROM public.otp_send_log WHERE phone = $1 ORDER BY created_at DESC LIMIT 1",
    )
    .bind(phone)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()
    .and_then(|r| r.try_get::<String, _>("created_at").ok());

    let latest = latest_raw
        .as_deref()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&Utc));

    Some((
        hour_cnt.max(0) as usize,
        day_cnt.max(0) as usize,
        global_cnt.max(0) as usize,
        latest,
    ))
}

/// Gasto acumulado de SMS hoy (UTC) en microdólares en `public.otp_send_log`.
pub async fn query_sms_daily_spent_micros(
    pool: &PgPool,
    since_utc_day: chrono::DateTime<Utc>,
) -> Option<i64> {
    let row = sqlx::query(
        "SELECT COALESCE(SUM(cost_usd_micros), 0)::BIGINT AS spent
         FROM public.otp_send_log
         WHERE provider = 'TWILIO_SMS' AND created_at >= $1",
    )
    .bind(since_utc_day.to_rfc3339())
    .fetch_one(pool)
    .await
    .ok()?;
    Some(row.try_get::<i64, _>("spent").unwrap_or(0).max(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn discovers_real_backend_sql_migrations() {
        // Desde `crates/kuota-server`, el directorio de migraciones de Kuota está en `../../../backend/migrations`
        let mig_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../backend/migrations");
        if mig_dir.exists() {
            let discovered = discover_migrations(&mig_dir);
            assert!(
                discovered.len() >= 60,
                "Se esperaban >= 60 migraciones SQL de Kuota, encontradas: {}",
                discovered.len()
            );
            assert_eq!(discovered[0].0, "0001_core.sql");
        }
    }
}
