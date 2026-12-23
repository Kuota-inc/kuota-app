pub mod archify;
pub mod auth;
pub mod buyer;
pub mod contenido;
pub mod cx;
pub mod growth;
pub mod health;
pub mod kyc;
pub mod landing;
pub mod lens;
pub mod mcp;
pub mod office;
pub mod payments;
pub mod reconciliation;
pub mod sales;
pub mod store;
pub mod studio;
pub mod whatsapp;

use crate::state::AppState;
use axum::{
    routing::{delete, get, post, put},
    Router,
};
use std::sync::Arc;
use tower_http::services::{ServeDir, ServeFile};

pub fn router(state: Arc<AppState>) -> Router {
    let api_v1 = Router::new()
        // Salud, estadísticas reales y bitácora HMAC
        .route("/health", get(health::health_ok))
        .route("/health/deep", get(health::health_deep))
        .route("/public/stats", get(health::public_stats))
        .route("/public/faq", get(health::public_faq))
        .route("/public/audit/verify", get(health::verify_audit))
        // Auth dual (Soy comercio / Quiero comprar) con scrypt compatible
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route("/auth/me", get(auth::me))
        .route("/auth/logout", post(auth::logout))
        // Comercio: Ventas, Validador Yape/Plin, SSE 10K+, ETag 304 y Facturación OSE
        .route("/merchants/me/sales", get(sales::list_sales))
        .route("/merchants/me/sales/summary", get(sales::sales_summary))
        .route("/merchants/me/sales/ingest-notification", post(sales::ingest_notification))
        .route("/merchants/me/sales/{sale_id}/void", post(sales::void_sale))
        .route("/merchants/me/sync/stream", get(sales::sync_stream))
        .route("/merchants/me/sync/state", get(sales::sync_state))
        .route("/merchants/me/billing", get(sales::get_billing).put(sales::update_billing))
        // KuotaPay / 360 Pay links + calculadora oficial
        .route("/pricing/compute", get(payments::compute_pricing))
        .route("/payment-links", get(payments::list_links).post(payments::create_link))
        .route("/payment-links/{link_id}/pay-sandbox", post(payments::pay_link_sandbox))
        // Tienda Agentic & Catálogo comercio + Órdenes 360 Pay + Kuota Lens IA
        .route("/store/me/products", get(store::list_my_products).post(store::create_product))
        .route("/store/me/products/{product_id}", delete(store::delete_product))
        .route("/store/me/products/ai-scan", post(lens::ai_scan_product))
        .route("/store/me/products/ai-confirm", post(lens::ai_confirm_product))
        .route("/lens/gtin/{code}", get(lens::lookup_gtin))
        .route("/store/public/{slug}", get(store::public_store_json))
        .route("/public/orders/{order_id}/pay-info", get(store::public_order_pay_info))
        .route("/sandbox/360pay/pay-order", post(store::pay_order_sandbox))
        // Fase 2: KYC Decolecta RENIEC/SUNAT + Didit Biometrics
        .route("/onboarding/kyc-capabilities", get(kyc::kyc_capabilities))
        .route("/onboarding/reniec/{dni}", get(kyc::lookup_reniec_dni))
        .route("/onboarding/sunat/{ruc}", get(kyc::lookup_sunat_ruc))
        .route("/merchants/me/kyc", get(kyc::get_my_kyc))
        .route("/merchants/me/kyc/start", post(kyc::start_my_kyc))
        .route("/webhooks/didit", post(kyc::didit_webhook))
        // Fase 2: WhatsApp Business Cloud API v21 + Agente Rocki IA
        .route(
            "/webhooks/whatsapp",
            get(whatsapp::verify_whatsapp_webhook).post(whatsapp::ingest_whatsapp_webhook),
        )
        .route("/agent/config", get(whatsapp::get_agent_config).put(whatsapp::update_agent_config))
        .route("/agent/conversations", get(whatsapp::list_conversations))
        .route("/agent/simulate-inbound", post(whatsapp::simulate_inbound))
        // Fase 2: Motor de Conciliación Bancaria en Tiempo Real
        .route("/merchants/me/reconciliation/overview", get(reconciliation::get_overview))
        .route("/merchants/me/reconciliation/vouchers", post(reconciliation::ingest_voucher))
        .route("/merchants/me/reconciliation/statements/import", post(reconciliation::import_bank_csv))
        .route("/merchants/me/reconciliation/run", post(reconciliation::run_reconciliation))
        .route("/merchants/me/reconciliation/vouchers/{voucher_id}/approve", post(reconciliation::approve_voucher))
        .route("/merchants/me/reconciliation/vouchers/{voucher_id}/reject", post(reconciliation::reject_voucher))
        // Comprador Agentic Commerce Fase 1 (Límites duros + Red de Comercios + Órdenes 360 Pay)
        .route("/buyer/me", get(buyer::get_profile))
        .route("/buyer/me/limits", put(buyer::update_limits))
        .route("/buyer/network/stores", get(buyer::list_network_stores))
        .route("/buyer/orders", get(buyer::list_orders).post(buyer::create_order))
        // MCP alias bajo /api/v1/mcp
        .route("/mcp", post(mcp::handle_mcp_rpc))
        // Ecosistema Kuota 100% Rust: Landing, Studio, Office, Growth, Contenido, CX y Archify
        .route("/public/complaints", get(landing::list_complaints).post(landing::create_complaint))
        .route("/studio/overview", get(studio::get_overview))
        .route("/studio/theme", put(studio::update_theme))
        .route("/studio/orders/{order_id}/status", post(studio::update_order_status))
        .route("/office/overview", get(office::get_overview))
        .route("/office/golive-readiness", get(office::get_golive_readiness))
        .route("/office/merchants", get(office::list_merchants))
        .route("/office/merchants/{merchant_id}/plan", post(office::update_merchant_plan))
        .route("/office/merchants/{merchant_id}/kyc-approve", post(office::approve_merchant_kyc))
        .route("/office/complaints/{sheet_number}/resolve", post(office::resolve_complaint))
        .route("/office/leads", post(office::create_lead))
        .route("/office/leads/{lead_id}/stage", post(office::update_lead_stage))
        .route("/growth/overview", get(growth::get_overview))
        .route("/growth/campaigns", post(growth::create_campaign))
        .route("/growth/campaigns/{campaign_id}/redeem", post(growth::redeem_campaign))
        .route("/growth/leads", post(growth::create_lead))
        .route("/growth/leads/{lead_id}/stage", post(growth::update_lead_stage))
        .route("/contenido/posts", get(contenido::list_posts).post(contenido::create_post))
        .route("/contenido/posts/{post_id}/status", post(contenido::update_post_status))
        .route("/contenido/generate", post(contenido::generate_copy))
        .route("/cx/overview", get(cx::get_overview))
        .route("/cx/calls", post(cx::create_call))
        .route("/cx/calls/{call_id}/resolve", post(cx::resolve_call))
        .route("/cx/voice/turn", post(cx::process_voice_turn))
        .route("/cx/livekit/token", post(cx::mint_livekit_token))
        .route("/cx/livekit/webhook", post(cx::ingest_livekit_or_sip_webhook))
        .route("/cx/sip/event", post(cx::ingest_livekit_or_sip_webhook))
        .route("/archify/audits", get(archify::list_audits))
        .route("/archify/audits/run", post(archify::run_audit))
        .route("/archify/audits/{audit_id}/export", get(archify::export_audit_markdown))
        .route("/archify/scan-url", post(archify::scan_live_url));

    let dist_dir = state.config.web_dist_dir.clone();
    let index_file = dist_dir.join("index.html");
    let spa = ServeDir::new(dist_dir).not_found_service(ServeFile::new(index_file));

    Router::new()
        .nest("/api/v1", api_v1)
        .route("/mcp", post(mcp::handle_mcp_rpc))
        .route("/.well-known/ucp", get(mcp::ucp_manifest))
        .route("/.well-known/assetlinks.json", get(health::android_assetlinks))
        .route("/kyc/callback", get(health::kyc_callback_ssr))
        .route("/landing", get(landing::ssr_landing_home))
        .route("/landing/payments", get(landing::ssr_landing_payments))
        .route("/landing/rocki", get(landing::ssr_landing_rocki))
        .route("/landing/agentic", get(landing::ssr_landing_agentic))
        .route("/landing/comprar-con-ia", get(landing::ssr_landing_comprar))
        .route(
            "/landing/libro-de-reclamaciones",
            get(landing::ssr_libro_reclamaciones).post(landing::ssr_submit_libro_reclamaciones),
        )
        .route("/landing/privacidad", get(landing::ssr_privacidad))
        .route("/landing/terminos", get(landing::ssr_terminos))
        .route("/t/{slug}", get(store::ssr_storefront_page))
        .route("/pay/order/{order_id}", get(store::ssr_pay_order_page))
        .fallback_service(spa)
        .with_state(state)
}
