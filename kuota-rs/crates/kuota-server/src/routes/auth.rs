use crate::security::{api_error, extract_bearer};
use crate::state::{AppState, BuyerEntity, MerchantEntity, SessionRecord};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use chrono::Utc;
use kuota_core::{
    domain::{AuthResponse, BuyerProfile, MerchantSummary, UserRole},
    identity::{normalize_pe_phone, validate_dni, validate_ruc},
    pin_policy::pin_problem,
};
use kuota_crypto::{hash_pin, random_id, random_token, verify_pin};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct RegisterRequest {
    pub role: UserRole,
    pub phone: String,
    pub pin: String,
    pub full_name: String,
    pub business_name: Option<String>,
    pub dni: Option<String>,
    pub ruc: Option<String>,
    pub category: Option<String>,
    pub district: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    pub role: UserRole,
    pub phone: String,
    pub pin: String,
}

fn slugify(input: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in input.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.len() >= 3 {
        trimmed
    } else {
        format!("tienda-{}", random_id("k", 3))
    }
}

pub async fn register(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RegisterRequest>,
) -> impl IntoResponse {
    let Some(phone) = normalize_pe_phone(&body.phone) else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PHONE_INVALID",
            "Ingresa un celular peruano válido de 9 dígitos (empieza con 9).",
        );
    };
    let full_name = body.full_name.trim().to_string();
    if full_name.len() < 2 {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "NAME_REQUIRED",
            "Ingresa tu nombre completo.",
        );
    }
    if let Some(problem) = pin_problem(&body.pin, body.dni.as_deref(), Some(&phone)) {
        return api_error(StatusCode::UNPROCESSABLE_ENTITY, "PIN_WEAK", problem);
    }
    // S0-sec2: en producción, solo se crean cuentas con celular verificado por OTP.
    if let Err(res) = crate::routes::compat_auth::require_verified_phone(&state, &phone).await {
        return res;
    }
    let Ok(pin_hash) = hash_pin(&state.config.pin_pepper, &body.pin) else {
        return api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CRYPTO_ERROR",
            "No pudimos proteger tu PIN.",
        );
    };

    let mut st = state.store.write().await;
    let now_iso = Utc::now().to_rfc3339();
    let token = random_token(24);

    match body.role {
        UserRole::Merchant => {
            if st.merchants.values().any(|m| m.summary.phone == phone) {
                return api_error(
                    StatusCode::CONFLICT,
                    "MERCHANT_EXISTS",
                    "Ya existe un comercio registrado con este celular. Inicia sesión con tu PIN.",
                );
            }
            let dni = body.dni.unwrap_or_default().trim().to_string();
            if !validate_dni(&dni) {
                return api_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "DNI_INVALID",
                    "Ingresa un DNI peruano válido de 8 dígitos.",
                );
            }
            let ruc_opt = body
                .ruc
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty());
            if let Some(ref r) = ruc_opt
                && !validate_ruc(r)
            {
                return api_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "RUC_INVALID",
                    "El RUC ingresado no pasa la validación oficial SUNAT (11 dígitos módulo 11).",
                );
            }
            let business_name = body
                .business_name
                .map(|s| s.trim().to_string())
                .filter(|s| s.len() >= 2)
                .unwrap_or_else(|| format!("Negocio de {full_name}"));
            let id = random_id("mer", 6);
            let mut slug = slugify(&business_name);
            if st.merchants.values().any(|m| m.summary.store_slug == slug) {
                slug = format!("{slug}-{}", &id[id.len() - 4..]);
            }
            let summary = MerchantSummary {
                id: id.clone(),
                business_name,
                owner_name: full_name,
                phone,
                dni,
                ruc_verified: ruc_opt.is_some(),
                ruc: ruc_opt,
                category: body.category.unwrap_or_else(|| "Comercio general".into()),
                district: body.district.unwrap_or_else(|| "Lima".into()),
                store_slug: slug,
                plan_id: "FREEMIUM".into(),
                billing_series: "B001".into(),
                billing_enabled: true,
                ose_configured: false,
            };
            st.merchants.insert(
                id.clone(),
                MerchantEntity {
                    summary: summary.clone(),
                    pin_hash,
                    ose_provider: None,
                    ose_api_url: None,
                    ose_api_token_enc: None,
                },
            );
            st.sessions.insert(
                token.clone(),
                SessionRecord {
                    token: token.clone(),
                    role: UserRole::Merchant,
                    subject_id: id.clone(),
                    created_at: now_iso.clone(),
                },
            );
            st.audit_chain.append(
                &state.config.audit_secret,
                "MERCHANT",
                &id,
                "MERCHANT_REGISTERED",
                &id,
                now_iso,
            );
            (
                StatusCode::CREATED,
                Json(AuthResponse {
                    role: UserRole::Merchant,
                    token,
                    merchant: Some(summary),
                    buyer: None,
                }),
            )
                .into_response()
        }
        UserRole::Buyer => {
            if st.buyers.values().any(|b| b.profile.phone == phone) {
                return api_error(
                    StatusCode::CONFLICT,
                    "BUYER_EXISTS",
                    "Ya existe una cuenta comprador con este celular. Inicia sesión con tu PIN.",
                );
            }
            let id = random_id("buy", 6);
            let profile = BuyerProfile {
                id: id.clone(),
                full_name,
                phone,
                district: body.district.unwrap_or_else(|| "Lima".into()),
                limits_configured: false,
                monthly_limit_cents: 0,
                per_order_max_cents: 0,
                daily_limit_cents: None,
                spent_this_month_cents: 0,
                pending_orders_cents: 0,
                unpaid_orders_count: 0,
                remaining_month_cents: 0,
                preferred_categories: vec![],
            };
            st.buyers.insert(
                id.clone(),
                BuyerEntity {
                    profile: profile.clone(),
                    pin_hash,
                },
            );
            st.sessions.insert(
                token.clone(),
                SessionRecord {
                    token: token.clone(),
                    role: UserRole::Buyer,
                    subject_id: id.clone(),
                    created_at: now_iso.clone(),
                },
            );
            st.audit_chain.append(
                &state.config.audit_secret,
                "BUYER",
                &id,
                "BUYER_REGISTERED",
                &id,
                now_iso,
            );
            (
                StatusCode::CREATED,
                Json(AuthResponse {
                    role: UserRole::Buyer,
                    token,
                    merchant: None,
                    buyer: Some(profile),
                }),
            )
                .into_response()
        }
    }
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    Json(body): Json<LoginRequest>,
) -> impl IntoResponse {
    let Some(phone) = normalize_pe_phone(&body.phone) else {
        return api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "PHONE_INVALID",
            "Ingresa un celular peruano de 9 dígitos.",
        );
    };

    let mut st = state.store.write().await;
    let now_iso = Utc::now().to_rfc3339();

    match body.role {
        UserRole::Merchant => {
            let found = st
                .merchants
                .values()
                .find(|m| m.summary.phone == phone)
                .cloned();
            let Some(m) = found else {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "INVALID_CREDENTIALS",
                    "Celular o PIN incorrecto.",
                );
            };
            if !verify_pin(&state.config.pin_pepper, &body.pin, &m.pin_hash) {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "INVALID_CREDENTIALS",
                    "Celular o PIN incorrecto.",
                );
            }
            let token = random_token(24);
            st.sessions.insert(
                token.clone(),
                SessionRecord {
                    token: token.clone(),
                    role: UserRole::Merchant,
                    subject_id: m.summary.id.clone(),
                    created_at: now_iso.clone(),
                },
            );
            st.audit_chain.append(
                &state.config.audit_secret,
                "MERCHANT",
                &m.summary.id,
                "MERCHANT_LOGIN",
                &m.summary.id,
                now_iso,
            );
            Json(AuthResponse {
                role: UserRole::Merchant,
                token,
                merchant: Some(m.summary),
                buyer: None,
            })
            .into_response()
        }
        UserRole::Buyer => {
            let found = st
                .buyers
                .values()
                .find(|b| b.profile.phone == phone)
                .cloned();
            let Some(b) = found else {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "INVALID_CREDENTIALS",
                    "Celular o PIN incorrecto.",
                );
            };
            if !verify_pin(&state.config.pin_pepper, &body.pin, &b.pin_hash) {
                return api_error(
                    StatusCode::UNAUTHORIZED,
                    "INVALID_CREDENTIALS",
                    "Celular o PIN incorrecto.",
                );
            }
            let token = random_token(24);
            st.sessions.insert(
                token.clone(),
                SessionRecord {
                    token: token.clone(),
                    role: UserRole::Buyer,
                    subject_id: b.profile.id.clone(),
                    created_at: now_iso.clone(),
                },
            );
            st.audit_chain.append(
                &state.config.audit_secret,
                "BUYER",
                &b.profile.id,
                "BUYER_LOGIN",
                &b.profile.id,
                now_iso,
            );
            Json(AuthResponse {
                role: UserRole::Buyer,
                token,
                merchant: None,
                buyer: Some(b.profile),
            })
            .into_response()
        }
    }
}

pub async fn me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> impl IntoResponse {
    let Some(token) = extract_bearer(&headers) else {
        return api_error(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Sesión requerida.");
    };
    let st = state.store.read().await;
    let Some(sess) = st.sessions.get(&token) else {
        return api_error(StatusCode::UNAUTHORIZED, "SESSION_INVALID", "Sesión inválida.");
    };
    match sess.role {
        UserRole::Merchant => {
            let m = st.merchants.get(&sess.subject_id).map(|e| e.summary.clone());
            Json(AuthResponse {
                role: UserRole::Merchant,
                token,
                merchant: m,
                buyer: None,
            })
            .into_response()
        }
        UserRole::Buyer => {
            let b = st.buyers.get(&sess.subject_id).map(|e| e.profile.clone());
            Json(AuthResponse {
                role: UserRole::Buyer,
                token,
                merchant: None,
                buyer: b,
            })
            .into_response()
        }
    }
}

pub async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> impl IntoResponse {
    if let Some(token) = extract_bearer(&headers) {
        state.store.write().await.sessions.remove(&token);
    }
    StatusCode::NO_CONTENT
}
