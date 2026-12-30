//! Capa SQLx PostgreSQL sobre las 64 migraciones reales de Kuota (`backend/migrations/*.sql`).
//! Cuando `DATABASE_URL` está configurado:
//! - Ejecuta migraciones pendientes ordenadas léxicamente y registra su historial en `public.schema_migrations`.
//! - Persiste de forma asíncrona caché RENIEC, eventos KYC Didit, grafo GS1 GTIN, vouchers y extractos bancarios.

use chrono::{Duration, Utc};
use kuota_core::domain::{
    BankEntryRecord, DniLookupResult, FaceSecondOpinionRecord, GtinKnowledgeRecord, VoucherRecord,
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
        tracing::info!(dir = %dir.display(), "Sin carpeta de migraciones SQL local; omitiendo auto-migración");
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

/// Persiste únicamente la evidencia técnica de una verificación facial (cero imágenes ni embeddings).
#[allow(clippy::too_many_arguments)]
pub async fn persist_face_verification(
    pool: &PgPool,
    merchant_id: &str,
    kyc_request_id: Option<&str>,
    reference_type: &str,
    rec: &FaceSecondOpinionRecord,
    doc_sha: &str,
    selfie_sha: &str,
    anti_spoof_json: Option<&str>,
    faces_json: Option<&str>,
    elapsed_ms: Option<i32>,
) {
    let _ = sqlx::query(
        "INSERT INTO public.face_verifications
         (id, kyc_request_id, merchant_id, reference_type, mode, decision, distance,
          threshold_auto, threshold_reject, model, detector, metric, service_version,
          anti_spoof_json, faces_json, doc_image_sha256, selfie_image_sha256, elapsed_ms, error_code, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(&rec.verification_id)
    .bind(kyc_request_id)
    .bind(merchant_id)
    .bind(reference_type)
    .bind(&rec.mode)
    .bind(&rec.decision)
    .bind(rec.distance)
    .bind(rec.threshold_auto)
    .bind(rec.threshold_reject)
    .bind(&rec.model)
    .bind(&rec.detector)
    .bind(&rec.metric)
    .bind(&rec.service_version)
    .bind(anti_spoof_json)
    .bind(faces_json)
    .bind(doc_sha)
    .bind(selfie_sha)
    .bind(elapsed_ms)
    .bind(&rec.error_code)
    .bind(&rec.evaluated_at)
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
