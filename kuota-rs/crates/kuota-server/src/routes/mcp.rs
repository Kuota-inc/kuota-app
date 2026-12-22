use crate::state::AppState;
use axum::{extract::State, response::IntoResponse, Json};
use kuota_core::{format_soles, KUOTA_API_VERSION};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    pub params: Option<Value>,
}

pub async fn ucp_manifest(State(state): State<Arc<AppState>>) -> Json<Value> {
    let origin = &state.config.public_origin;
    Json(json!({
        "ucp": {
            "version": "2026-01",
            "provider": "Kuota Peru (Rust Engine)",
            "api_version": KUOTA_API_VERSION,
            "mcp_endpoint": format!("{origin}/mcp"),
            "payment_rail": "360PAY_NO_CUSTODY",
            "currency": "PEN",
            "country": "PE",
            "capabilities": ["catalog_search", "store_directory", "checkout_360pay", "order_status"]
        }
    }))
}

pub async fn handle_mcp_rpc(
    State(state): State<Arc<AppState>>,
    Json(req): Json<JsonRpcRequest>,
) -> impl IntoResponse {
    let id = req.id.unwrap_or(Value::Null);
    match req.method.as_str() {
        "initialize" => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {
                    "name": "kuota-agentic-commerce-rs",
                    "version": KUOTA_API_VERSION
                },
                "capabilities": { "tools": {} }
            }
        })),
        "tools/list" => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [
                    {
                        "name": "kuota_list_stores",
                        "description": "Lista los comercios verificados activos en la Red Kuota Commerce.",
                        "inputSchema": { "type": "object", "properties": {} }
                    },
                    {
                        "name": "kuota_search_catalog",
                        "description": "Busca productos con stock real y precio en Soles (PEN) por palabra clave.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "query": { "type": "string" } },
                            "required": ["query"]
                        }
                    },
                    {
                        "name": "kuota_get_order_status",
                        "description": "Consulta el estado y código de pago 360 Pay de una orden por order_id.",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "order_id": { "type": "string" } },
                            "required": ["order_id"]
                        }
                    }
                ]
            }
        })),
        "tools/call" => {
            let params = req.params.unwrap_or_else(|| json!({}));
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let st = state.store.read().await;

            match tool_name {
                "kuota_list_stores" => {
                    let list: Vec<Value> = st
                        .merchants
                        .values()
                        .map(|m| {
                            json!({
                                "slug": m.summary.store_slug,
                                "name": m.summary.business_name,
                                "category": m.summary.category,
                                "district": m.summary.district,
                                "ruc_verified": m.summary.ruc_verified,
                                "storefront_url": format!("{}/t/{}", state.config.public_origin, m.summary.store_slug)
                            })
                        })
                        .collect();
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&list).unwrap_or_default() }],
                            "structuredContent": { "stores": list }
                        }
                    }))
                }
                "kuota_search_catalog" => {
                    let q = args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_lowercase();
                    let matches: Vec<Value> = st
                        .products
                        .values()
                        .filter(|p| {
                            p.active
                                && (q.is_empty()
                                    || p.name.to_lowercase().contains(&q)
                                    || p.category.to_lowercase().contains(&q)
                                    || p.description.to_lowercase().contains(&q))
                        })
                        .map(|p| {
                            let store_slug = st
                                .merchants
                                .get(&p.merchant_id)
                                .map(|m| m.summary.store_slug.clone())
                                .unwrap_or_default();
                            json!({
                                "product_id": p.product_id,
                                "name": p.name,
                                "price_cents": p.price_cents,
                                "price_formatted": format_soles(p.price_cents),
                                "stock": p.stock,
                                "store_slug": store_slug,
                                "variants": p.variants
                            })
                        })
                        .collect();
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&matches).unwrap_or_default() }],
                            "structuredContent": { "query": q, "items": matches }
                        }
                    }))
                }
                "kuota_get_order_status" => {
                    let oid = args.get("order_id").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some(ord) = st.orders.get(oid) {
                        let summary = json!({
                            "order_id": ord.id,
                            "status": ord.status,
                            "total_formatted": format_soles(ord.total_cents),
                            "payment_code": ord.payment_code,
                            "checkout_url": ord.checkout_url,
                            "boleta_number": ord.boleta_number
                        });
                        Json(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": serde_json::to_string_pretty(&summary).unwrap_or_default() }],
                                "structuredContent": summary
                            }
                        }))
                    } else {
                        Json(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32004, "message": "Orden no encontrada." }
                        }))
                    }
                }
                _ => Json(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Tool desconocida: {tool_name}") }
                })),
            }
        }
        other => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Método MCP no soportado: {other}") }
        })),
    }
}
