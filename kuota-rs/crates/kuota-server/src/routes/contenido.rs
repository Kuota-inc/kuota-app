//! Superficie 3 del Ecosistema Rust: Kuota Contenido (`kuota-contenido`).
//! - Estudio editorial multi-canal (LinkedIn, TikTok, Instagram, WhatsApp Status)
//!   con generador de copy IA (Gemini 2.5 Flash en vivo o plantillas MYPE Perú) y tablero Kanban.

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use kuota_core::domain::ContentPostRecord;
use kuota_crypto::random_id;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub async fn list_posts(State(state): State<Arc<AppState>>) -> Json<Value> {
    let st = state.store.read().await;
    Json(json!({ "items": st.content_posts }))
}

#[derive(Debug, Deserialize)]
pub struct CreatePostPayload {
    pub title: String,
    pub channel: Option<String>,
    pub hook: Option<String>,
    pub body: String,
    pub cta: Option<String>,
    pub hashtags: Option<Vec<String>>,
    pub author: Option<String>,
}

pub async fn create_post(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreatePostPayload>,
) -> Response {
    if payload.title.trim().len() < 3 || payload.body.trim().len() < 5 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "POST_INVALID",
            "Título y cuerpo del contenido son obligatorios.",
        );
    }
    let now_iso = Utc::now().to_rfc3339();
    let post = ContentPostRecord {
        id: random_id("post", 5),
        title: payload.title.trim().to_string(),
        channel: payload
            .channel
            .unwrap_or_else(|| "LINKEDIN".into())
            .to_uppercase(),
        status: "DRAFT".into(),
        hook: payload.hook.unwrap_or_default(),
        body: payload.body.trim().to_string(),
        cta: payload
            .cta
            .unwrap_or_else(|| "Conoce más en kuota.pro".into()),
        hashtags: payload
            .hashtags
            .unwrap_or_else(|| vec!["#Kuota".into(), "#FintechPeru".into(), "#MYPES".into()]),
        author: payload.author.unwrap_or_else(|| "Equipo Kuota".into()),
        scheduled_for: None,
        updated_at: now_iso,
    };
    state.store.write().await.content_posts.insert(0, post.clone());
    state.persist_doc("content_posts", &post.id, &post).await;
    (StatusCode::CREATED, Json(post)).into_response()
}

#[derive(Debug, Deserialize)]
pub struct UpdatePostStatusPayload {
    pub status: String,
}

pub async fn update_post_status(
    State(state): State<Arc<AppState>>,
    Path(post_id): Path<String>,
    Json(payload): Json<UpdatePostStatusPayload>,
) -> Response {
    let status = payload.status.trim().to_uppercase();
    if !matches!(status.as_str(), "IDEA" | "DRAFT" | "REVIEW" | "SCHEDULED" | "PUBLISHED") {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_STATUS",
            "Estado editorial inválido.",
        );
    }
    let updated = {
        let mut st = state.store.write().await;
        let Some(p) = st.content_posts.iter_mut().find(|p| p.id == post_id) else {
            return api_error(StatusCode::NOT_FOUND, "POST_NOT_FOUND", "Publicación no encontrada.");
        };
        p.status = status;
        p.updated_at = Utc::now().to_rfc3339();
        p.clone()
    };
    state.persist_doc("content_posts", &updated.id, &updated).await;
    Json(updated).into_response()
}

#[derive(Debug, Deserialize)]
pub struct GenerateCopyPayload {
    pub topic: String,
    pub channel: Option<String>,
}

pub async fn generate_copy(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<GenerateCopyPayload>,
) -> Response {
    let topic = payload.topic.trim();
    if topic.len() < 3 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "TOPIC_REQUIRED",
            "Escribe un tema (ej. ahorro frente a POS 3.45% en Gamarra).",
        );
    }
    let channel = payload
        .channel
        .unwrap_or_else(|| "LINKEDIN".into())
        .to_uppercase();

    if let Some(ref api_key) = state.config.gemini_api_key {
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={api_key}"
        );
        let prompt = format!(
            "Eres copywriter senior de Kuota Perú (fintech MYPE de Gamarra, validador Yape/Plin 0%, KuotaPay 1% + IGV, Agentic Commerce). \
             Crea un post de alto impacto para {channel} sobre: '{topic}'. \
             Responde SOLO JSON estricto con claves: title, hook, body, cta, hashtags (array de 4 strings)."
        );
        if let Ok(resp) = state
            .http
            .post(&url)
            .json(&json!({
                "contents": [{ "parts": [{ "text": prompt }] }],
                "generationConfig": { "responseMimeType": "application/json" }
            }))
            .send()
            .await
            && resp.status().is_success()
            && let Ok(val) = resp.json::<Value>().await
            && let Some(txt) = val["candidates"][0]["content"]["parts"][0]["text"].as_str()
            && let Ok(parsed) = serde_json::from_str::<Value>(txt)
        {
            return Json(json!({ "engine": "GEMINI_2_5_FLASH", "channel": channel, "draft": parsed }))
                .into_response();
        }
    }

    let draft = json!({
        "title": format!("{topic} — Kuota Perú"),
        "hook": format!("¿Sabías que una MYPE peruana deja de ganar miles de soles al año por no automatizar {topic}?"),
        "body": format!("En Kuota resolvemos {topic} con infraestructura nativa en Rust: validamos Yape y Plin en tiempo real al 0%, cobramos con KuotaPay al 1% + IGV directo a tu CCI y conectamos tu catálogo a WhatsApp y agentes de IA."),
        "cta": "Activa tu comercio gratis hoy en kuota.pro",
        "hashtags": ["#Kuota", "#FintechPeru", "#Gamarra", "#EmprendimientoPeru"]
    });
    Json(json!({ "engine": "KUOTA_BRAND_ENGINE", "channel": channel, "draft": draft })).into_response()
}
