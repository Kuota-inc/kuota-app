//! Motor de Conciliación Bancaria en Tiempo Real (Fase 2).
//! - Recibe vouchers de WhatsApp / OCR y calcula huella SHA-256 antifraude (`DUPLICATE_SUSPECT`).
//! - Importa estados de cuenta CSV (BCP, BBVA, Interbank, Scotiabank, Yape, Plin).
//! - Cruza automáticamente vouchers contra ventas validadas de Android y filas bancarias.

use crate::db;
use crate::security::{api_error, require_session};
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::{
    domain::{BankEntryRecord, ReconciliationOverview, SaleStatus, UserRole, VoucherRecord},
    reconciliation::{parse_bank_statement_csv, parse_voucher_text, score_reconciliation_match},
};
use kuota_crypto::{random_id, sha256_hex};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

/// Ingesta interna compartida entre el endpoint REST del comercio y el Webhook de WhatsApp Cloud API.
pub async fn ingest_voucher_internal(
    state: &AppState,
    merchant_id: &str,
    source: &str,
    raw_text: &str,
    customer_phone: Option<String>,
    order_id: Option<String>,
) -> Result<VoucherRecord, String> {
    let parsed = parse_voucher_text(raw_text).ok_or_else(|| {
        "No pudimos detectar un monto en Soles (ej. S/ 64.50) en el texto del voucher.".to_string()
    })?;

    let fp = sha256_hex(format!("{merchant_id}|{}", parsed.fingerprint_material).as_bytes());
    let now_iso = Utc::now().to_rfc3339();
    let vid = random_id("vch", 6);

    let voucher = {
        let mut st = state.store.write().await;

        let is_duplicate = st
            .vouchers
            .iter()
            .any(|v| v.merchant_id == merchant_id && v.voucher_fingerprint == fp && v.status != "REJECTED");

        let mut rec = VoucherRecord {
            id: vid.clone(),
            merchant_id: merchant_id.to_string(),
            source: source.to_string(),
            channel: parsed.channel,
            amount_cents: parsed.amount_cents,
            operation_ref: parsed.operation_ref,
            security_code: parsed.security_code,
            payer_name: parsed.payer_name,
            customer_phone,
            order_id: order_id.or(parsed.order_id_hint),
            raw_text: raw_text.chars().take(600).collect(),
            voucher_fingerprint: fp,
            status: if is_duplicate {
                "DUPLICATE_SUSPECT".into()
            } else {
                "UNMATCHED".into()
            },
            confidence_score: if is_duplicate { 0 } else { parsed.confidence },
            match_reason: if is_duplicate {
                Some("DUPLICATE_VOUCHER_FINGERPRINT_SHA256".into())
            } else {
                None
            },
            matched_entry_id: None,
            matched_sale_id: None,
            reconciled_at: None,
            rejected_reason: None,
            created_at: now_iso.clone(),
        };

        if !is_duplicate {
            let store_ref = &mut *st;
            try_match_voucher_in_store(
                &mut rec,
                &store_ref.sales,
                &mut store_ref.bank_entries,
                &now_iso,
            );
        }

        st.vouchers.insert(0, rec.clone());
        st.audit_chain.append(
            &state.config.audit_secret,
            source,
            merchant_id,
            &format!("VOUCHER_{}", rec.status),
            &vid,
            now_iso,
        );
        rec
    };

    if let Some(ref pool) = state.pg_pool {
        db::persist_voucher(pool, &voucher).await;
    }

    state
        .publish_sync(
            merchant_id,
            "reconciliation",
            "voucher_ingested",
            Some(voucher.id.clone()),
            format!(
                "Voucher {} ({}) — estado {}",
                kuota_core::format_soles(voucher.amount_cents),
                voucher.channel,
                voucher.status
            ),
            Some(voucher.amount_cents),
        )
        .await;

    Ok(voucher)
}

fn try_match_voucher_in_store(
    voucher: &mut VoucherRecord,
    sales: &[kuota_core::domain::SaleRecord],
    bank_entries: &mut [BankEntryRecord],
    now_iso: &str,
) {
    let mut best_sale: Option<(String, u8, String)> = None;
    for s in sales
        .iter()
        .filter(|s| s.merchant_id == voucher.merchant_id && s.status == SaleStatus::Validated)
    {
        let ch = format!("{:?}", s.source).to_uppercase();
        let res = score_reconciliation_match(
            voucher.amount_cents,
            &voucher.channel,
            voucher.operation_ref.as_deref(),
            voucher.security_code.as_deref(),
            voucher.payer_name.as_deref(),
            s.amount_cents,
            &ch,
            Some(&s.operation_ref),
            s.security_code.as_deref(),
            Some(&s.payer_name),
        );
        if res.score > best_sale.as_ref().map(|x| x.1).unwrap_or(0) {
            best_sale = Some((s.id.clone(), res.score, res.reason));
        }
    }

    let mut best_bank: Option<(usize, u8, String)> = None;
    for (idx, b) in bank_entries.iter().enumerate() {
        if b.merchant_id != voucher.merchant_id || b.status != "UNMATCHED" {
            continue;
        }
        let res = score_reconciliation_match(
            voucher.amount_cents,
            &voucher.channel,
            voucher.operation_ref.as_deref(),
            voucher.security_code.as_deref(),
            voucher.payer_name.as_deref(),
            b.amount_cents,
            &b.channel,
            b.operation_ref.as_deref(),
            b.security_code.as_deref(),
            b.payer_name.as_deref(),
        );
        if res.score > best_bank.as_ref().map(|x| x.1).unwrap_or(0) {
            best_bank = Some((idx, res.score, res.reason));
        }
    }

    let sale_score = best_sale.as_ref().map(|x| x.1).unwrap_or(0);
    let bank_score = best_bank.as_ref().map(|x| x.1).unwrap_or(0);

    if bank_score >= sale_score && bank_score >= 50 {
        let (idx, score, reason) = best_bank.unwrap();
        voucher.confidence_score = score;
        voucher.match_reason = Some(reason);
        voucher.matched_entry_id = Some(bank_entries[idx].id.clone());
        if score >= 75 {
            voucher.status = "RECONCILED".into();
            voucher.reconciled_at = Some(now_iso.to_string());
            bank_entries[idx].status = "MATCHED".into();
            bank_entries[idx].matched_voucher_id = Some(voucher.id.clone());
        } else {
            voucher.status = "REVIEW_REQUIRED".into();
        }
    } else if sale_score >= 50 {
        let (sale_id, score, reason) = best_sale.unwrap();
        voucher.confidence_score = score;
        voucher.match_reason = Some(reason);
        voucher.matched_sale_id = Some(sale_id);
        if score >= 75 {
            voucher.status = "RECONCILED".into();
            voucher.reconciled_at = Some(now_iso.to_string());
        } else {
            voucher.status = "REVIEW_REQUIRED".into();
        }
    }
}

pub async fn get_overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let st = state.store.read().await;
    let vouchers: Vec<VoucherRecord> = st
        .vouchers
        .iter()
        .filter(|v| v.merchant_id == merchant_id)
        .cloned()
        .collect();
    let bank_entries: Vec<BankEntryRecord> = st
        .bank_entries
        .iter()
        .filter(|b| b.merchant_id == merchant_id)
        .cloned()
        .collect();

    let mut reconciled_count = 0;
    let mut unmatched_count = 0;
    let mut review_count = 0;
    let mut duplicate_suspect_count = 0;
    let mut reconciled_cents = 0i64;
    let mut unmatched_cents = 0i64;

    for v in &vouchers {
        match v.status.as_str() {
            "RECONCILED" => {
                reconciled_count += 1;
                reconciled_cents += v.amount_cents;
            }
            "REVIEW_REQUIRED" => {
                review_count += 1;
                unmatched_cents += v.amount_cents;
            }
            "DUPLICATE_SUSPECT" => {
                duplicate_suspect_count += 1;
            }
            "REJECTED" => {}
            _ => {
                unmatched_count += 1;
                unmatched_cents += v.amount_cents;
            }
        }
    }

    Json(ReconciliationOverview {
        reconciled_count,
        unmatched_count,
        review_count,
        duplicate_suspect_count,
        reconciled_cents,
        unmatched_cents,
        bank_entries_count: bank_entries.len(),
        vouchers,
        bank_entries,
    })
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct IngestVoucherPayload {
    pub raw_text: String,
    pub source: Option<String>,
    pub customer_phone: Option<String>,
    pub order_id: Option<String>,
}

pub async fn ingest_voucher(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<IngestVoucherPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let source = payload.source.as_deref().unwrap_or("MANUAL_OCR");
    match ingest_voucher_internal(
        &state,
        &merchant_id,
        source,
        &payload.raw_text,
        payload.customer_phone,
        payload.order_id,
    )
    .await
    {
        Ok(v) => (StatusCode::CREATED, Json(v)).into_response(),
        Err(msg) => api_error(StatusCode::UNPROCESSABLE_ENTITY, "VOUCHER_PARSE_ERROR", msg),
    }
}

#[derive(Debug, Deserialize)]
pub struct ImportCsvPayload {
    pub bank_name: String,
    pub csv_text: String,
}

pub async fn import_bank_csv(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<ImportCsvPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };

    let parsed_rows = parse_bank_statement_csv(&payload.csv_text, &payload.bank_name);
    if parsed_rows.is_empty() {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "CSV_EMPTY",
            "No encontramos abonos positivos válidos en el CSV bancario.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    let mut inserted: Vec<(BankEntryRecord, String)> = Vec::new();
    let mut skipped_duplicates = 0usize;
    let mut auto_reconciled = 0usize;

    {
        let mut st = state.store.write().await;
        for row in parsed_rows {
            let dedupe_hash = sha256_hex(format!("{merchant_id}|{}", row.dedupe_material).as_bytes());
            if st.bank_dedupe_hashes.contains(&dedupe_hash) {
                skipped_duplicates += 1;
                continue;
            }
            st.bank_dedupe_hashes.insert(dedupe_hash.clone());
            let entry = BankEntryRecord {
                id: random_id("bnk", 6),
                merchant_id: merchant_id.clone(),
                source: "CSV_IMPORT".into(),
                bank_name: row.bank_name,
                channel: row.channel,
                amount_cents: row.amount_cents,
                operation_ref: row.operation_ref,
                security_code: row.security_code,
                payer_name: row.payer_name,
                description: row.description,
                occurred_at: row.occurred_at,
                status: "UNMATCHED".into(),
                matched_voucher_id: None,
                created_at: now_iso.clone(),
            };
            st.bank_entries.insert(0, entry.clone());
            inserted.push((entry, dedupe_hash));
        }

        // Cruce automático inmediato contra vouchers pendientes
        let sales_snapshot = st.sales.clone();
        let mut bank_entries_tmp = std::mem::take(&mut st.bank_entries);
        for v in st
            .vouchers
            .iter_mut()
            .filter(|v| v.merchant_id == merchant_id && matches!(v.status.as_str(), "UNMATCHED" | "REVIEW_REQUIRED"))
        {
            let before = v.status.clone();
            try_match_voucher_in_store(v, &sales_snapshot, &mut bank_entries_tmp, &now_iso);
            if before != "RECONCILED" && v.status == "RECONCILED" {
                auto_reconciled += 1;
            }
        }
        st.bank_entries = bank_entries_tmp;

        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "BANK_CSV_IMPORTED",
            &payload.bank_name,
            now_iso,
        );
    }

    if let Some(ref pool) = state.pg_pool {
        for (entry, hash) in &inserted {
            db::persist_bank_entry(pool, entry, hash).await;
        }
    }

    state
        .publish_sync(
            &merchant_id,
            "reconciliation",
            "csv_imported",
            None,
            format!(
                "CSV {} importado: {} abonos ({} conciliados)",
                payload.bank_name,
                inserted.len(),
                auto_reconciled
            ),
            None,
        )
        .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "imported": inserted.len(),
            "skipped_duplicates": skipped_duplicates,
            "auto_reconciled": auto_reconciled
        })),
    )
        .into_response()
}

pub async fn run_reconciliation(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let now_iso = Utc::now().to_rfc3339();
    let mut newly_reconciled = 0usize;
    let mut updated_vouchers = Vec::new();

    {
        let mut st = state.store.write().await;
        let sales_snapshot = st.sales.clone();
        let mut bank_entries_tmp = std::mem::take(&mut st.bank_entries);
        for v in st
            .vouchers
            .iter_mut()
            .filter(|v| v.merchant_id == merchant_id && matches!(v.status.as_str(), "UNMATCHED" | "REVIEW_REQUIRED"))
        {
            let before = v.status.clone();
            try_match_voucher_in_store(v, &sales_snapshot, &mut bank_entries_tmp, &now_iso);
            if before != v.status {
                if v.status == "RECONCILED" {
                    newly_reconciled += 1;
                }
                updated_vouchers.push(v.clone());
            }
        }
        st.bank_entries = bank_entries_tmp;
    }

    if let Some(ref pool) = state.pg_pool {
        for v in &updated_vouchers {
            db::persist_voucher(pool, v).await;
        }
    }

    Json(json!({
        "ok": true,
        "newly_reconciled": newly_reconciled,
        "updated": updated_vouchers.len()
    }))
    .into_response()
}

pub async fn approve_voucher(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(voucher_id): Path<String>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let now_iso = Utc::now().to_rfc3339();
    let updated = {
        let mut st = state.store.write().await;
        let Some(v) = st
            .vouchers
            .iter_mut()
            .find(|v| v.id == voucher_id && v.merchant_id == merchant_id)
        else {
            return api_error(StatusCode::NOT_FOUND, "VOUCHER_NOT_FOUND", "Voucher no encontrado.");
        };
        v.status = "RECONCILED".into();
        v.confidence_score = 100;
        v.match_reason = Some("MANUAL_MERCHANT_APPROVAL".into());
        v.reconciled_at = Some(now_iso.clone());
        let cloned = v.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "VOUCHER_APPROVED_MANUAL",
            &voucher_id,
            now_iso,
        );
        cloned
    };

    if let Some(ref pool) = state.pg_pool {
        db::persist_voucher(pool, &updated).await;
    }
    Json(updated).into_response()
}

#[derive(Debug, Deserialize)]
pub struct RejectVoucherPayload {
    pub reason: Option<String>,
}

pub async fn reject_voucher(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(voucher_id): Path<String>,
    Json(payload): Json<RejectVoucherPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };
    let now_iso = Utc::now().to_rfc3339();
    let reason = payload
        .reason
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Comprobante no coincide con abono bancario".into());

    let updated = {
        let mut st = state.store.write().await;
        let Some(v) = st
            .vouchers
            .iter_mut()
            .find(|v| v.id == voucher_id && v.merchant_id == merchant_id)
        else {
            return api_error(StatusCode::NOT_FOUND, "VOUCHER_NOT_FOUND", "Voucher no encontrado.");
        };
        v.status = "REJECTED".into();
        v.rejected_reason = Some(reason);
        let cloned = v.clone();
        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "VOUCHER_REJECTED",
            &voucher_id,
            now_iso,
        );
        cloned
    };

    if let Some(ref pool) = state.pg_pool {
        db::persist_voucher(pool, &updated).await;
    }
    Json(updated).into_response()
}
