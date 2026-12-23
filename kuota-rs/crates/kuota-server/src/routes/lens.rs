//! Kuota Lens IA (Fase 2): Estándar Global GS1 GTIN Mod-10 + Grafo de Conocimiento Retail Perú (775)
//! + OpenFoodFacts HTTP + Gemini 2.5 Flash Vision (`GEMINI_API_KEY`) + detección de duplicados por presentación.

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
    domain::{GtinKnowledgeRecord, LensScanResult, ProductRecord, UserRole},
    lens::{
        extract_gtin_from_text, extract_presentation_token, inspect_gs1_gtin, is_duplicate_product,
    },
};
use kuota_crypto::random_id;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

async fn lookup_openfoodfacts(http: &reqwest::Client, gtin: &str, gtin14: &str, origin: &str) -> Option<GtinKnowledgeRecord> {
    let url = format!("https://world.openfoodfacts.org/api/v2/product/{gtin}.json");
    let resp = http.get(&url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.json::<Value>().await.ok()?;
    if body["status"].as_i64() != Some(1) {
        return None;
    }
    let p = &body["product"];
    let name = p["product_name_es"]
        .as_str()
        .or_else(|| p["product_name"].as_str())
        .map(str::trim)
        .filter(|s| s.len() >= 2)?;
    let brand = p["brands"]
        .as_str()
        .map(|s| s.split(',').next().unwrap_or("").trim().to_string())
        .filter(|s| !s.is_empty());
    let qty = p["quantity"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let canonical = match (&brand, &qty) {
        (Some(b), Some(q)) if !name.to_lowercase().contains(&q.to_lowercase()) => {
            if name.to_lowercase().contains(&b.to_lowercase()) {
                format!("{name} {q}")
            } else {
                format!("{name} {b} {q}")
            }
        }
        (_, Some(q)) if !name.to_lowercase().contains(&q.to_lowercase()) => format!("{name} {q}"),
        _ => name.to_string(),
    };
    Some(GtinKnowledgeRecord {
        gtin: gtin.to_string(),
        gtin14: gtin14.to_string(),
        gs1_origin: origin.to_string(),
        canonical_name: canonical,
        brand,
        presentation: qty,
        category: "Abarrotes y Consumo".into(),
        unit: "unidad".into(),
        description: p["generic_name_es"]
            .as_str()
            .or_else(|| p["generic_name"].as_str())
            .unwrap_or("Producto verificado vía registro abierto GS1.")
            .to_string(),
        median_price_cents: 0,
        sample_count: 1,
        source: "OPENFOODFACTS".into(),
    })
}

async fn resolve_gtin_record(state: &AppState, code: &str) -> Option<(kuota_core::lens::Gs1GtinInfo, Option<GtinKnowledgeRecord>)> {
    let info = inspect_gs1_gtin(code)?;

    // Capa 1: Grafo local en memoria
    {
        let st = state.store.read().await;
        if let Some(hit) = st.gtin_graph.get(&info.gtin) {
            return Some((info, Some(hit.clone())));
        }
    }

    // Capa 2: Grafo PostgreSQL `global_product_gtins`
    if let Some(ref pool) = state.pg_pool
        && let Some(hit) = db::lookup_gtin_knowledge(pool, &info.gtin).await
    {
        state
            .store
            .write()
            .await
            .gtin_graph
            .insert(info.gtin.clone(), hit.clone());
        return Some((info, Some(hit)));
    }

    // Capa 3: OpenFoodFacts (solo si hay conectividad y fuera de pruebas sin red)
    if let Some(hit) = lookup_openfoodfacts(&state.http, &info.gtin, &info.gtin14, &info.origin).await {
        state
            .store
            .write()
            .await
            .gtin_graph
            .insert(info.gtin.clone(), hit.clone());
        if let Some(ref pool) = state.pg_pool {
            db::persist_gtin_knowledge(pool, &hit).await;
        }
        return Some((info, Some(hit)));
    }

    Some((info, None))
}

pub async fn lookup_gtin(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
) -> Response {
    let Some((info, knowledge)) = resolve_gtin_record(&state, &code).await else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "GS1_GTIN_INVALID",
            "Código inválido según GS1 Mod-10 (rechaza RUCs de 11 dígitos y celulares de 9 dígitos).",
        );
    };
    Json(json!({
        "gs1": info,
        "knowledge": knowledge
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct AiScanPayload {
    #[serde(alias = "detected_barcode")]
    pub barcode: Option<String>,
    #[serde(alias = "hint")]
    pub hint_text: Option<String>,
    pub image_base64: Option<String>,
    pub mime_type: Option<String>,
}

async fn analyze_with_gemini_vision(
    state: &AppState,
    api_key: &str,
    image_b64: &str,
    mime_type: &str,
    hint: &str,
) -> Option<(String, Option<String>, Option<String>, String, i64, String)> {
    let url = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}"
    );
    let prompt = format!(
        "Identifica este producto comercial de retail en Perú. Contexto opcional: '{hint}'. \
         Responde SOLO en JSON estricto con claves: name, brand, presentation, category, price_soles, description."
    );
    let body = json!({
        "contents": [{
            "parts": [
                { "text": prompt },
                { "inline_data": { "mime_type": mime_type, "data": image_b64 } }
            ]
        }],
        "generationConfig": { "responseMimeType": "application/json" }
    });
    let resp = state.http.post(&url).json(&body).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val = resp.json::<Value>().await.ok()?;
    let txt = val["candidates"][0]["content"]["parts"][0]["text"].as_str()?;
    let parsed: Value = serde_json::from_str(txt).ok()?;
    let name = parsed["name"].as_str()?.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let brand = parsed["brand"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let pres = parsed["presentation"].as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let cat = parsed["category"].as_str().unwrap_or("General").trim().to_string();
    let price_cents = (parsed["price_soles"].as_f64().unwrap_or(15.0) * 100.0).round() as i64;
    let desc = parsed["description"].as_str().unwrap_or("Identificado por Kuota Lens Gemini Vision.").to_string();
    Some((name, brand, pres, cat, price_cents.max(100), desc))
}

pub async fn ai_scan_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<AiScanPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };

    let hint = payload.hint_text.as_deref().unwrap_or("").trim();
    let gs1_candidate = payload
        .barcode
        .as_deref()
        .and_then(inspect_gs1_gtin)
        .or_else(|| extract_gtin_from_text(hint));

    let mut result = if let Some(gs1) = gs1_candidate {
        let knowledge = resolve_gtin_record(&state, &gs1.gtin)
            .await
            .and_then(|(_, k)| k);
        if let Some(k) = knowledge {
            LensScanResult {
                engine: format!("GS1_GRAPH:{}", k.source),
                confidence: 97,
                gtin: Some(gs1.gtin),
                gtin14: Some(gs1.gtin14),
                gs1_origin: Some(gs1.origin),
                digital_link_uri: Some(gs1.digital_link_uri),
                suggested_name: k.canonical_name,
                brand: k.brand,
                presentation: k.presentation,
                category: k.category,
                suggested_price_cents: if k.median_price_cents > 0 { k.median_price_cents } else { 1500 },
                description: k.description,
                duplicate_product_id: None,
            }
        } else {
            let name = if !hint.is_empty() {
                hint.to_string()
            } else {
                format!("Producto GS1 {} ({})", gs1.gtin, gs1.origin)
            };
            LensScanResult {
                engine: "GS1_MOD10_VERIFIED".into(),
                confidence: 82,
                gtin: Some(gs1.gtin),
                gtin14: Some(gs1.gtin14),
                gs1_origin: Some(gs1.origin),
                digital_link_uri: Some(gs1.digital_link_uri),
                suggested_name: name,
                brand: None,
                presentation: extract_presentation_token(hint),
                category: "General".into(),
                suggested_price_cents: 1500,
                description: "Código GS1 válido verificado con dígito de control Mod-10.".into(),
                duplicate_product_id: None,
            }
        }
    } else if let (Some(api_key), Some(img_b64)) =
        (&state.config.gemini_api_key, payload.image_base64.as_deref().filter(|s| s.len() > 64))
    {
        let mime = payload.mime_type.as_deref().unwrap_or("image/jpeg");
        if let Some((name, brand, pres, cat, price_cents, desc)) =
            analyze_with_gemini_vision(&state, api_key, img_b64, mime, hint).await
        {
            LensScanResult {
                engine: "GEMINI_2_5_FLASH_VISION".into(),
                confidence: 92,
                gtin: None,
                gtin14: None,
                gs1_origin: None,
                digital_link_uri: None,
                suggested_name: name,
                brand,
                presentation: pres,
                category: cat,
                suggested_price_cents: price_cents,
                description: desc,
                duplicate_product_id: None,
            }
        } else {
            LensScanResult {
                engine: "KUOTA_LENS_FALLBACK".into(),
                confidence: 65,
                gtin: None,
                gtin14: None,
                gs1_origin: None,
                digital_link_uri: None,
                suggested_name: if !hint.is_empty() { hint.into() } else { "Producto comercial detectado".into() },
                brand: None,
                presentation: extract_presentation_token(hint),
                category: "General".into(),
                suggested_price_cents: 1500,
                description: "Revisa y confirma el nombre y precio antes de publicar en tu catálogo.".into(),
                duplicate_product_id: None,
            }
        }
    } else if !hint.is_empty() {
        let lower = hint.to_lowercase();
        let cat = if lower.contains("polo") || lower.contains("casaca") || lower.contains("jean") {
            "Moda y Confección"
        } else if lower.contains("leche") || lower.contains("arroz") || lower.contains("aceite") {
            "Abarrotes y Lácteos"
        } else if lower.contains("cafe") || lower.contains("café") || lower.contains("kola") || lower.contains("agua") {
            "Bebidas"
        } else {
            "General"
        };
        LensScanResult {
            engine: "KUOTA_LENS_SMART_LOCAL".into(),
            confidence: 80,
            gtin: None,
            gtin14: None,
            gs1_origin: None,
            digital_link_uri: None,
            suggested_name: hint.to_string(),
            brand: None,
            presentation: extract_presentation_token(hint),
            category: cat.into(),
            suggested_price_cents: 2500,
            description: format!("Producto catalogado con Kuota Lens IA ({cat})."),
            duplicate_product_id: None,
        }
    } else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "LENS_INPUT_REQUIRED",
            "Envía un código GS1/EAN-13, una foto (image_base64) o un texto descriptivo del producto.",
        );
    };

    // Detección de duplicados respetando presentación (400 g != 170 g)
    {
        let st = state.store.read().await;
        result.duplicate_product_id = st
            .products
            .values()
            .find(|p| {
                p.merchant_id == merchant_id
                    && p.active
                    && is_duplicate_product(
                        &p.name,
                        None,
                        &result.suggested_name,
                        result.presentation.as_deref(),
                    )
            })
            .map(|p| p.product_id.clone());
    }

    let catalog_count = state
        .store
        .read()
        .await
        .products
        .values()
        .filter(|p| p.merchant_id == merchant_id && p.active)
        .count();

    let mut out = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    out["catalog_count"] = json!(catalog_count);
    out["scan"] = json!({
        "recognized": result.confidence >= 40,
        "provider": if result.engine.contains("GEMINI") { "GEMINI_VISION" } else if result.gtin.is_some() { "KUOTA_GTIN_GRAPH" } else { "LOCAL_SMART" },
        "confidence": (result.confidence as f64) / 100.0,
        "name": result.suggested_name,
        "brand": result.brand,
        "category": result.category,
        "description": result.description,
        "suggested_price_cents": result.suggested_price_cents,
        "unit": "unidad",
        "sku": result.gtin.clone().unwrap_or_else(|| "KUOTA-LENS".into()),
        "barcode": result.gtin,
        "tags": [],
        "attributes": {
            "color": Value::Null,
            "presentation": result.presentation,
            "material": Value::Null
        },
        "visual_summary": result.description,
        "image_meta": {
            "mime_type": payload.mime_type.as_deref().unwrap_or("image/jpeg"),
            "bytes": payload.image_base64.as_ref().map(|s| s.len()).unwrap_or(0),
            "width": Value::Null,
            "height": Value::Null,
            "sha256": kuota_crypto::sha256_hex(payload.image_base64.as_deref().unwrap_or("").as_bytes())
        },
        "duplicate_match": Value::Null
    });
    Json(out).into_response()
}

#[derive(Debug, Deserialize)]
pub struct AiConfirmPayload {
    pub name: String,
    pub price_cents: i64,
    pub stock: Option<i32>,
    pub category: Option<String>,
    pub description: Option<String>,
    #[serde(alias = "barcode")]
    pub gtin: Option<String>,
    pub brand: Option<String>,
    pub presentation: Option<String>,
}

pub async fn ai_confirm_product(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(payload): Json<AiConfirmPayload>,
) -> Response {
    let merchant_id = match require_session(&state, &headers, UserRole::Merchant).await {
        Ok(id) => id,
        Err(res) => return res,
    };

    if payload.name.trim().len() < 2 || payload.price_cents <= 0 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_PRODUCT",
            "Nombre del producto y precio mayor a S/ 0.00 son obligatorios.",
        );
    }

    let now_iso = Utc::now().to_rfc3339();
    let pid = random_id("prod", 6);
    let gs1_info = payload.gtin.as_deref().and_then(inspect_gs1_gtin);
    let sku = gs1_info
        .as_ref()
        .map(|g| g.gtin.clone())
        .or_else(|| Some(format!("LENS-{}", &pid[5..].to_uppercase())));
    let cat = payload
        .category
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "General".into());
    let desc = payload
        .description
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Publicado mediante Kuota Lens IA.".into());

    let product = ProductRecord {
        product_id: pid.clone(),
        merchant_id: merchant_id.clone(),
        name: payload.name.trim().to_string(),
        description: desc.clone(),
        category: cat.clone(),
        price_cents: payload.price_cents,
        compare_at_price_cents: None,
        stock: payload.stock.or(Some(10)),
        sku,
        variants: vec![],
        active: true,
        updated_at: now_iso.clone(),
    };

    let mut graph_record: Option<GtinKnowledgeRecord> = None;

    {
        let mut st = state.store.write().await;
        st.products.insert(pid.clone(), product.clone());

        // Contribución anonimizada al Grafo Global GS1 GTIN (cero PII del comercio)
        if let Some(gs1) = gs1_info {
            let entry = st
                .gtin_graph
                .entry(gs1.gtin.clone())
                .and_modify(|e| {
                    e.sample_count += 1;
                    if e.median_price_cents > 0 {
                        e.median_price_cents = (e.median_price_cents + payload.price_cents) / 2;
                    } else {
                        e.median_price_cents = payload.price_cents;
                    }
                })
                .or_insert_with(|| GtinKnowledgeRecord {
                    gtin: gs1.gtin.clone(),
                    gtin14: gs1.gtin14.clone(),
                    gs1_origin: gs1.origin.clone(),
                    canonical_name: product.name.clone(),
                    brand: payload.brand.clone(),
                    presentation: payload.presentation.clone(),
                    category: cat,
                    unit: "unidad".into(),
                    description: desc,
                    median_price_cents: payload.price_cents,
                    sample_count: 1,
                    source: "MERCHANT_CONFIRMED".into(),
                })
                .clone();
            graph_record = Some(entry);
        }

        st.audit_chain.append(
            &state.config.audit_secret,
            "MERCHANT",
            &merchant_id,
            "LENS_PRODUCT_CONFIRMED",
            &pid,
            now_iso,
        );
    }

    if let (Some(pool), Some(rec)) = (&state.pg_pool, &graph_record) {
        db::persist_gtin_knowledge(pool, rec).await;
    }

    state
        .publish_sync(
            &merchant_id,
            "catalog",
            "lens_product_added",
            Some(pid),
            format!("Kuota Lens agregó {} al catálogo", product.name),
            Some(product.price_cents),
        )
        .await;

    let catalog_count = state
        .store
        .read()
        .await
        .products
        .values()
        .filter(|p| p.merchant_id == merchant_id && p.active)
        .count();
    state.persist_doc("products", &product.product_id, &product).await;

    (
        StatusCode::CREATED,
        Json(json!({
            "product": product,
            "media_url": Value::Null,
            "catalog_count": catalog_count,
            "updated_existing": false,
            "gtin_graph_enriched": graph_record.is_some()
        })),
    )
        .into_response()
}
