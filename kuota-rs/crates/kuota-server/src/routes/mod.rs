pub mod archify;
pub mod auth;
pub mod buyer;
pub mod compat_auth;
pub mod compat_merchant_v2;
pub mod compat_v3_pos_agent_buyer;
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

use crate::security::api_error;
use crate::state::AppState;
use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    response::IntoResponse,
    routing::{any, delete, get, patch, post, put},
    Router,
};

async fn feature_off(label: &'static str) -> impl IntoResponse {
    api_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "FEATURE_OFF",
        &format!("{label} no está habilitado en esta etapa de lanzamiento de Kuota."),
    )
}

/// Rutas de desarrollo (simuladores) que no existen en producción.
async fn not_in_production() -> impl IntoResponse {
    api_error(StatusCode::NOT_FOUND, "NOT_FOUND", "Ruta no disponible en producción.")
}
use std::sync::Arc;
use tower_http::{
    limit::RequestBodyLimitLayer,
    services::{ServeDir, ServeFile},
};

pub fn router(state: Arc<AppState>) -> Router {
    let is_prod = state.config.is_prod;
    let api_v1 = Router::new()
        // Salud, estadísticas reales, FAQ, Legal, Catálogos y Geo
        .route("/health", get(health::health_ok))
        .route("/health/deep", get(health::health_deep))
        .route("/public/features", get(health::public_features))
        .route("/public/stats", get(health::public_stats))
        .route("/public/faq", get(health::public_faq))
        .route("/faq", get(compat_auth::get_faq_v2))
        .route("/public/audit/verify", get(health::verify_audit))
        .route("/legal/consents", post(compat_auth::record_legal_consent))
        .route("/catalogs/business-categories", get(compat_auth::get_business_categories))
        .route("/catalogs/provider-categories", get(compat_auth::get_business_categories))
        .route("/catalogs/seniority-ranges", get(compat_auth::get_seniority_ranges))
        .route("/catalogs/provider-seniority-ranges", get(compat_auth::get_seniority_ranges))
        .route("/geo/ip-lookup", get(compat_auth::geo_ip_lookup))
        .route("/geo/reverse", post(compat_auth::geo_reverse))
        .route("/geo/search", get(compat_auth::geo_search))
        .route("/kyc/business-lookup/{ruc}", get(compat_auth::kyc_business_lookup))
        .route("/kyc/sunat-stats", get(compat_auth::kyc_sunat_stats))
        // Auth dual (Soy comercio / Quiero comprar) + paridad 1:1 con frontend/src/
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route("/auth/me", get(auth::me))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/sessions", post(compat_auth::create_auth_session))
        .route("/auth/sessions/from-device", post(compat_auth::session_from_device))
        .route("/auth/sessions/current", delete(compat_auth::delete_current_session))
        .route("/auth/sessions/others/close", post(compat_auth::close_other_sessions))
        .route("/auth/token/refresh", post(compat_auth::refresh_auth_token))
        .route("/auth/step-up", post(compat_auth::issue_step_up))
        .route("/auth/pin/change", post(compat_auth::change_merchant_pin))
        .route("/auth/pin/recover/otp/start", post(compat_auth::start_otp_pin_recovery))
        .route("/auth/pin/recover/otp/complete", post(compat_auth::complete_otp_pin_recovery))
        .route("/auth/pin/recover/start", post(compat_auth::start_didit_pin_recovery))
        .route("/auth/pin/recover/complete", post(compat_auth::complete_didit_pin_recovery))
        .route("/auth/integrity/verify", post(compat_auth::verify_integrity))
        .route("/auth/biometric/enroll/start", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric/enroll/complete", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric/login/challenge", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric/login/verify", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric/revoke", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric-key", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric-challenge", post(compat_auth::biometric_stub_ok))
        .route("/auth/biometric-verify", post(compat_auth::biometric_stub_ok))
        // Onboarding v2 (R1-R6, A4 OTP, DNI Scan Gemini+Decolecta, PIN)
        .route("/onboarding/sessions", post(compat_auth::create_onboarding_session))
        .route("/onboarding/otp/send", post(compat_auth::send_otp))
        .route("/onboarding/otp/verify", post(compat_auth::verify_otp))
        .route("/onboarding/sessions/{session_id}/merchant-identity", post(compat_auth::save_merchant_identity))
        .route("/onboarding/merchant-kyc/{request_id}", get(compat_auth::get_onboarding_kyc))
        .route("/onboarding/merchant-kyc/{request_id}/verification", post(compat_auth::start_onboarding_verification))
        .route("/onboarding/sessions/{session_id}/merchant-activity", put(compat_auth::save_merchant_activity))
        .route("/onboarding/sessions/{session_id}/merchant-location", put(compat_auth::save_merchant_location))
        .route("/onboarding/sessions/{session_id}/products", put(compat_auth::save_onboarding_products))
        .route("/onboarding/sessions/{session_id}/complete", post(compat_auth::complete_onboarding))
        .route("/onboarding/sessions/{session_id}/security-pin", post(compat_auth::set_security_pin))
        .route("/onboarding/kyc-capabilities", get(kyc::kyc_capabilities))
        .route("/onboarding/reniec/{dni}", get(kyc::lookup_reniec_dni))
        .route("/onboarding/sunat/{ruc}", get(kyc::lookup_sunat_ruc))
        // Comercio: Home v2, Mis Productos, Ventas, Validador Yape/Plin, SSE 10K+, ERP, Cuenta y Facturación OSE
        .route("/merchants/me/v2/home", get(compat_merchant_v2::get_v2_home))
        .route("/merchants/me/home", get(compat_merchant_v2::get_v2_home))
        .route("/merchants/me/welcome-summary", get(compat_merchant_v2::get_v2_home))
        .route("/merchants/me/kuotear", get(compat_merchant_v2::get_v2_home))
        .route("/merchants/me/profile-access", get(compat_merchant_v2::get_profile_access))
        .route("/merchants/me/v2/products", get(compat_merchant_v2::get_v2_products))
        .route("/merchants/me/v2/products/{code}/interest", post(compat_merchant_v2::save_product_interest))
        .route("/merchants/me/v2/subscriptions", get(compat_merchant_v2::get_subscriptions).post(compat_merchant_v2::activate_subscription))
        .route("/merchants/me/v2/subscriptions/{id}/cancel", post(compat_merchant_v2::cancel_subscription))
        .route("/merchants/me/plan", get(compat_merchant_v2::get_plan).post(compat_merchant_v2::set_plan))
        .route("/merchants/me/account-profile", get(compat_merchant_v2::get_account_profile))
        .route("/merchants/me/business", put(compat_merchant_v2::update_business))
        .route("/merchants/me/avatar", put(compat_merchant_v2::set_avatar).delete(compat_merchant_v2::remove_avatar))
        .route("/merchants/me/formalize", post(compat_merchant_v2::formalize_merchant))
        .route("/merchants/me/ruc", post(compat_merchant_v2::formalize_merchant))
        .route("/merchants/me/ruc/lookup/{ruc}", get(compat_auth::kyc_business_lookup))
        .route("/merchants/me/sales/activate", post(compat_merchant_v2::activate_sales_profile))
        .route("/merchants/me/contacts/lookup", post(compat_merchant_v2::lookup_contact))
        .route("/merchants/me/sales", get(sales::list_sales).post(compat_merchant_v2::create_manual_sale))
        .route("/merchants/me/sales/summary", get(sales::sales_summary))
        .route("/merchants/me/sales/ingest-notification", post(sales::ingest_notification))
        .route("/merchants/me/sales/ingest", post(compat_merchant_v2::ingest_sales_batch))
        .route("/merchants/me/sales/ocr", post(compat_merchant_v2::create_manual_sale))
        .route("/merchants/me/sales/export", get(compat_merchant_v2::export_sales_csv))
        .route("/merchants/me/sales/insights", get(compat_merchant_v2::get_sales_insights))
        .route("/merchants/me/sales/{sale_id}", get(compat_merchant_v2::get_sale_detail))
        .route("/merchants/me/sales/{sale_id}/void", post(sales::void_sale))
        .route("/merchants/me/products", get(compat_merchant_v2::list_merchant_products).post(compat_merchant_v2::create_merchant_product))
        .route("/merchants/me/products/{product_id}", patch(compat_merchant_v2::update_merchant_product).delete(store::delete_product))
        .route("/merchants/me/products/by-barcode/{code}", get(compat_merchant_v2::find_product_by_barcode))
        .route("/merchants/me/products/quick-sale", post(compat_merchant_v2::quick_catalog_sale))
        .route("/merchants/me/products/bulk-import", post(compat_merchant_v2::bulk_import_products))
        .route("/merchants/me/boletas", get(compat_merchant_v2::get_boletas))
        .route("/merchants/me/boletas/{id}/pdf", get(compat_merchant_v2::get_boleta_html))
        .route("/merchants/me/boletas/{id}/resend", post(compat_merchant_v2::resend_boleta))
        .route("/merchants/me/settlements", get(compat_merchant_v2::get_settlements))
        .route("/merchants/me/settlements/export", get(compat_merchant_v2::export_settlements_csv))
        .route("/merchants/me/kuota-invoices", get(compat_merchant_v2::get_kuota_invoices))
        .route("/merchants/me/settlement-account", put(compat_merchant_v2::update_settlement_account))
        .route("/merchants/me/settlement-account/pending", delete(compat_merchant_v2::cancel_pending_settlement))
        .route("/merchants/me/daily-close", get(compat_merchant_v2::get_daily_close))
        .route("/merchants/me/daily-close/settings", put(compat_merchant_v2::save_daily_close_settings))
        .route("/merchants/me/daily-close/send", post(compat_merchant_v2::send_daily_close_now))
        .route("/merchants/me/goals", get(compat_merchant_v2::get_sales_goals).put(compat_merchant_v2::save_sales_goals))
        .route("/merchants/me/receivables", get(compat_merchant_v2::get_receivables).post(compat_merchant_v2::create_receivable))
        .route("/merchants/me/receivables/{id}", delete(compat_merchant_v2::delete_receivable))
        .route("/merchants/me/receivables/{id}/payments", post(compat_merchant_v2::pay_receivable))
        .route("/merchants/me/receivables/{id}/remind", post(compat_merchant_v2::remind_receivable))
        .route("/merchants/me/expenses", get(compat_merchant_v2::get_expenses).post(compat_merchant_v2::create_expense))
        .route("/merchants/me/expenses/{id}", delete(compat_merchant_v2::delete_expense))
        .route("/merchants/me/customers", get(compat_merchant_v2::get_customers_crm))
        .route("/merchants/me/accounting/monthly", get(compat_merchant_v2::get_monthly_accounting))
        .route("/merchants/me/arco-export", get(compat_merchant_v2::get_arco_export))
        .route("/merchants/me/cashier-link", get(compat_merchant_v2::get_cashier_link).post(compat_merchant_v2::create_cashier_link).delete(compat_merchant_v2::revoke_cashier_link))
        .route("/merchants/me/team", get(compat_merchant_v2::get_team).post(compat_merchant_v2::add_team_member))
        .route("/merchants/me/team/{id}", delete(compat_merchant_v2::remove_team_member))
        .route("/merchants/me/notifications/inbox", get(compat_merchant_v2::get_notifications_inbox))
        .route("/merchants/me/notifications/{id}/read", post(compat_merchant_v2::mark_notification_read))
        .route("/merchants/me/notifications/preferences", get(compat_merchant_v2::get_notification_prefs).put(compat_merchant_v2::save_notification_prefs))
        .route("/merchants/me/notifications/seen", post(compat_merchant_v2::mark_notification_read))
        .route("/merchants/me/payments/limits", get(compat_merchant_v2::get_payment_limits).put(compat_merchant_v2::update_payment_limits))
        .route("/merchants/me/payments/limits/pending", delete(compat_merchant_v2::get_payment_limits))
        .route("/merchants/me/payments/devices", get(compat_merchant_v2::get_payment_devices))
        .route("/merchants/me/payments/devices/{ref_id}", delete(compat_merchant_v2::revoke_payment_device))
        .route("/merchants/me/payments/alerts", get(compat_merchant_v2::get_payment_alerts))
        .route("/merchants/me/listener/telemetry", get(compat_merchant_v2::listener_telemetry).post(compat_merchant_v2::listener_telemetry))
        .route("/merchants/me/devices/push-token", post(compat_merchant_v2::register_push_token))
        .route("/merchants/me/devices/push-status", get(compat_merchant_v2::get_push_status))
        .route("/merchants/me/kyc", get(kyc::get_my_kyc))
        .route("/merchants/me/kyc/start", post(kyc::start_my_kyc))
        .route("/merchants/me/biometric-consent", delete(compat_merchant_v2::revoke_biometric_consent))
        .route("/merchants/me/account/delete", post(compat_merchant_v2::request_account_deletion))
        .route("/merchants/me/sync/stream", get(sales::sync_stream))
        .route("/merchants/me/sync/state", get(sales::sync_state))
        .route("/merchants/me/billing", get(sales::get_billing).put(sales::update_billing))
        // KuotaPay / 360 Pay POS links + calculadora oficial
        .route("/pricing/compute", get(payments::compute_pricing))
        .route("/payment-links", get(payments::list_links).post(payments::create_link))
        .route("/payment-links/quote", post(compat_v3_pos_agent_buyer::quote_payment_link))
        .route("/payment-links/overview", get(compat_v3_pos_agent_buyer::pos_overview))
        .route("/payment-links/bulk", post(compat_v3_pos_agent_buyer::create_bulk_links))
        .route("/payment-links/public/{code}", get(compat_v3_pos_agent_buyer::get_public_link))
        .route("/payment-links/{link_id}", get(compat_v3_pos_agent_buyer::get_payment_link))
        .route("/payment-links/{link_id}/detail", get(compat_v3_pos_agent_buyer::get_payment_link_detail))
        .route("/payment-links/{link_id}/issue", post(compat_v3_pos_agent_buyer::issue_payment_link))
        .route("/payment-links/{link_id}/cancel", post(compat_v3_pos_agent_buyer::cancel_payment_link))
        .route("/payment-links/{link_id}/sync-360pay", post(compat_v3_pos_agent_buyer::sync_link_360pay))
        .route("/payment-links/{link_id}/customer", patch(compat_v3_pos_agent_buyer::set_link_customer))
        .route("/payment-links/{link_id}/reminders", post(compat_v3_pos_agent_buyer::link_reminders))
        .route("/payment-links/{link_id}/refund", post(compat_v3_pos_agent_buyer::link_refund))
        .route("/payment-links/{link_id}/dispute", post(compat_v3_pos_agent_buyer::link_dispute))
        .route("/payment-links/{link_id}/pay-sandbox", post(payments::pay_link_sandbox))
        .route("/sandbox/360pay/pay", post(compat_v3_pos_agent_buyer::sandbox_360pay_link))
        // Tienda Agentic & Catálogo comercio + Órdenes 360 Pay + Kuota Lens IA
        .route("/store/me", get(compat_v3_pos_agent_buyer::get_my_store).put(compat_v3_pos_agent_buyer::save_my_store))
        .route("/store/me/publish", post(compat_v3_pos_agent_buyer::publish_or_pause_store))
        .route("/store/me/pause", post(compat_v3_pos_agent_buyer::publish_or_pause_store))
        .route("/store/me/products", get(store::list_my_products).post(store::create_product))
        .route("/store/me/products/{product_id}", put(compat_merchant_v2::update_merchant_product).delete(store::delete_product))
        .route("/store/me/products/{product_id}/suggest-description", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/products/ai-scan", post(lens::ai_scan_product))
        .route("/store/me/products/ai-confirm", post(lens::ai_confirm_product))
        .route("/store/me/delivery", get(compat_v3_pos_agent_buyer::store_delivery_methods).put(compat_v3_pos_agent_buyer::store_delivery_methods))
        .route("/store/me/agents", put(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/orders", get(compat_v3_pos_agent_buyer::get_my_store_orders))
        .route("/store/me/orders/{order_id}/accept", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/orders/{order_id}/reject", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/orders/{order_id}/ship", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/orders/{order_id}/deliver", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/orders/{order_id}/fulfill", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/refunds", get(compat_v3_pos_agent_buyer::buyer_empty_list))
        .route("/store/me/orders/{order_id}/refunds/{refund_id}/resolve", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/mcp-connectors", get(compat_v3_pos_agent_buyer::merchant_mcp_connectors).post(compat_v3_pos_agent_buyer::create_mcp_connector))
        .route("/store/me/mcp-connectors/{id}", delete(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/mcp-connectors/revoke-all", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/store/me/media", post(compat_v3_pos_agent_buyer::upload_store_media))
        .route("/store/me/search/reindex", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/lens/gtin/{code}", get(lens::lookup_gtin))
        .route("/store/public/{slug}", get(store::public_store_json))
        .route("/public/orders/{order_id}/pay-info", get(store::public_order_pay_info))
        .route("/sandbox/360pay/pay-order", post(store::pay_order_sandbox))
        // Webhooks Didit & WhatsApp Cloud API + Agente Rocki IA
        .route("/webhooks/didit", post(kyc::didit_webhook))
        .route(
            "/webhooks/whatsapp",
            get(whatsapp::verify_whatsapp_webhook).post(whatsapp::ingest_whatsapp_webhook),
        )
        .route("/agent/overview", get(compat_v3_pos_agent_buyer::agent_overview))
        .route("/agent/config", get(whatsapp::get_agent_config).put(whatsapp::update_agent_config))
        .route("/agent/connect", post(compat_v3_pos_agent_buyer::agent_whatsapp_quick_connect))
        .route("/agent/meta-cloud", put(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/agent/whatsapp/status", get(compat_v3_pos_agent_buyer::agent_whatsapp_status))
        .route("/agent/whatsapp/quick-connect", post(compat_v3_pos_agent_buyer::agent_whatsapp_quick_connect))
        .route("/agent/whatsapp/disconnect", post(compat_v3_pos_agent_buyer::agent_whatsapp_disconnect))
        .route("/agent/whatsapp/test", post(compat_v3_pos_agent_buyer::agent_whatsapp_test))
        .route("/agent/meta/embedded-signup/config", get(compat_v3_pos_agent_buyer::agent_meta_signup_config))
        .route("/agent/meta/embedded-signup/exchange", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/agent/brain/test", post(compat_v3_pos_agent_buyer::agent_brain_test))
        .route("/agent/conversations", get(whatsapp::list_conversations))
        .route("/agent/conversations/{id}", get(compat_v3_pos_agent_buyer::agent_conversation_detail))
        .route("/agent/conversations/{id}/takeover", post(compat_v3_pos_agent_buyer::agent_takeover_or_msg))
        .route("/agent/conversations/{id}/messages", post(compat_v3_pos_agent_buyer::agent_takeover_or_msg))
        .route("/agent/payments", get(compat_v3_pos_agent_buyer::agent_payments))
        .route("/agent/payments/{id}/cancel", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/agent/charge", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        // Conciliación Bancaria en Tiempo Real
        .route("/merchants/me/reconciliation/overview", get(reconciliation::get_overview))
        .route("/merchants/me/reconciliation/vouchers", post(reconciliation::ingest_voucher))
        .route("/merchants/me/reconciliation/vouchers/scan", post(reconciliation::ingest_voucher))
        .route("/merchants/me/reconciliation/statements/import", post(reconciliation::import_bank_csv))
        .route("/merchants/me/reconciliation/run", post(reconciliation::run_reconciliation))
        .route("/merchants/me/reconciliation/vouchers/{voucher_id}/approve", post(reconciliation::approve_voucher))
        .route("/merchants/me/reconciliation/vouchers/{voucher_id}/reject", post(reconciliation::reject_voucher))
        // Comprador Agentic Commerce ("Quiero comprar")
        .route("/buyer/register", post(compat_v3_pos_agent_buyer::register_buyer))
        .route("/buyer/activate-from-merchant", post(compat_v3_pos_agent_buyer::activate_buyer_from_merchant))
        .route("/buyer/me", get(buyer::get_profile))
        .route("/buyer/me/limits", put(buyer::update_limits))
        .route("/buyer/budget", get(compat_v3_pos_agent_buyer::get_buyer_budget).put(compat_v3_pos_agent_buyer::update_buyer_budget))
        .route("/buyer/preferences", put(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/profile", put(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/avatar", put(compat_v3_pos_agent_buyer::buyer_simple_ok).delete(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/logout", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/account/delete", post(compat_merchant_v2::request_account_deletion))
        .route("/buyer/pin/change", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/devices", get(compat_v3_pos_agent_buyer::buyer_empty_list))
        .route("/buyer/devices/{id}/revoke", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/network/stores", get(compat_v3_pos_agent_buyer::buyer_network_stores_v3))
        .route("/buyer/network/stores/{slug}", get(compat_v3_pos_agent_buyer::get_buyer_network_store_detail))
        .route("/buyer/agent/messages", get(compat_v3_pos_agent_buyer::get_buyer_agent_messages).post(compat_v3_pos_agent_buyer::send_buyer_agent_message))
        .route("/buyer/agent/voice", post(compat_v3_pos_agent_buyer::send_buyer_agent_voice))
        .route("/buyer/proposals/{proposal_id}/choose", post(compat_v3_pos_agent_buyer::choose_buyer_proposal))
        .route("/buyer/orders", get(buyer::list_orders).post(buyer::create_order))
        .route("/buyer/orders/direct", post(buyer::create_order))
        .route("/buyer/orders/{id}/confirm-delivery", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/orders/{id}/cancel", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/orders/{id}/rate", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/orders/{id}/refunds", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/learned-preferences", delete(compat_v3_pos_agent_buyer::buyer_empty_list))
        .route("/buyer/learned-preferences/{id}", delete(compat_v3_pos_agent_buyer::buyer_empty_list))
        .route("/buyer/mcp-connectors", get(compat_v3_pos_agent_buyer::buyer_mcp_connectors).post(compat_v3_pos_agent_buyer::create_mcp_connector))
        .route("/buyer/mcp-connectors/{id}", delete(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/mandates", get(compat_v3_pos_agent_buyer::buyer_mandates).post(compat_v3_pos_agent_buyer::create_buyer_mandate))
        .route("/buyer/mandates/{id}/revoke", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/buyer/wallet/txns", get(compat_v3_pos_agent_buyer::buyer_empty_list))
        .route("/buyer/agent/orders", get(compat_v3_pos_agent_buyer::buyer_empty_list))
        // Fase 4: Cashback y Red de Proveedores (BNPL/Crédito y Openpay se montan solo si su bandera está activa)
        .route("/merchants/me/phase4/summary", get(compat_v3_pos_agent_buyer::phase4_summary))
        .route("/merchants/me/cashback", get(compat_v3_pos_agent_buyer::get_cashback))
        .route("/merchants/me/cashback/withdraw", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
        .route("/merchants/me/network/suppliers", get(compat_v3_pos_agent_buyer::get_network_suppliers))
        .route("/merchants/me/network/my-supplier", get(compat_v3_pos_agent_buyer::get_my_supplier).put(compat_v3_pos_agent_buyer::get_my_supplier))
        // MCP alias bajo /api/v1/mcp (Agentic Commerce siempre activo)
        .route("/mcp", post(mcp::handle_mcp_rpc))
        // Libro de Reclamaciones: el registro es público; el listado (PII) exige token de administración en el handler.
        .route("/public/complaints", get(landing::list_complaints).post(landing::create_complaint));

    // Simuladores de desarrollo: nunca montados en producción.
    let api_v1 = if is_prod {
        api_v1
            .route("/dev/settle-pending", any(not_in_production))
            .route("/agent/simulate-inbound", any(not_in_production))
    } else {
        api_v1
            .route("/dev/settle-pending", post(compat_v3_pos_agent_buyer::dev_settle_pending))
            .route("/agent/simulate-inbound", post(whatsapp::simulate_inbound))
    };

    // Superficies internas del ecosistema (Studio, Growth, Contenido, Office, CX, Archify):
    // todas detrás de `security::admin_gate`. Los módulos apagados responden 503 FEATURE_OFF sin token.
    let admin_v1: Router<Arc<AppState>> = Router::new()
        .route("/studio/overview", get(studio::get_overview))
        .route("/studio/theme", put(studio::update_theme))
        .route("/studio/orders/{order_id}/status", post(studio::update_order_status))
        .route("/growth/overview", get(growth::get_overview))
        .route("/growth/campaigns", post(growth::create_campaign))
        .route("/growth/campaigns/{campaign_id}/redeem", post(growth::redeem_campaign))
        .route("/growth/leads", post(growth::create_lead))
        .route("/growth/leads/{lead_id}/stage", post(growth::update_lead_stage))
        .route("/contenido/posts", get(contenido::list_posts).post(contenido::create_post))
        .route("/contenido/posts/{post_id}/status", post(contenido::update_post_status))
        .route("/contenido/generate", post(contenido::generate_copy));

    let f = &state.config.features;
    let api_v1 = if f.credit {
        api_v1
            .route("/merchants/me/bnpl", get(compat_v3_pos_agent_buyer::get_bnpl))
            .route("/merchants/me/bnpl/orders", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/merchants/me/bnpl/orders/{id}/pay", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/merchants/me/bnpl/orders/{id}/convert", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/credit/line", get(compat_v3_pos_agent_buyer::get_credit_line))
            .route("/credit/levels", get(compat_v3_pos_agent_buyer::get_credit_levels))
            .route("/credit/score/me", get(compat_v3_pos_agent_buyer::get_credit_score))
            .route("/credit/scoring/signals", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/credit/purchases/active", get(compat_v3_pos_agent_buyer::get_active_credit_purchase))
            .route("/credit/simulations", post(compat_v3_pos_agent_buyer::simulate_credit))
            .route("/credit/purchases", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/credit/installments/{id}/pay", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
            .route("/credit/purchases/{id}/settle", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
    } else {
        api_v1
            .route("/credit/{*rest}", any(|| feature_off("Crédito y líneas BNPL")))
            .route("/merchants/me/bnpl", any(|| feature_off("Crédito y líneas BNPL")))
            .route("/merchants/me/bnpl/{*rest}", any(|| feature_off("Crédito y líneas BNPL")))
    };

    let api_v1 = if f.openpay {
        api_v1.route("/sandbox/openpay/pay", post(compat_v3_pos_agent_buyer::buyer_simple_ok))
    } else {
        api_v1
            .route("/sandbox/openpay/pay", any(|| feature_off("Openpay")))
            .route("/webhooks/openpay", any(|| feature_off("Openpay")))
    };

    let (api_v1, admin_v1) = if f.office {
        let admin_v1 = admin_v1
            .route("/office/overview", get(office::get_overview))
            .route("/office/golive-readiness", get(office::get_golive_readiness))
            .route("/office/merchants", get(office::list_merchants))
            .route("/office/merchants/{merchant_id}/plan", post(office::update_merchant_plan))
            .route("/office/merchants/{merchant_id}/kyc-approve", post(office::approve_merchant_kyc))
            .route("/office/merchants/{merchant_id}/kyc-review", post(office::review_merchant_kyc))
            .route("/office/kyc/face-metrics", get(office::get_kyc_face_metrics))
            .route("/office/complaints/{sheet_number}/resolve", post(office::resolve_complaint))
            .route("/office/leads", post(office::create_lead))
            .route("/office/leads/{lead_id}/stage", post(office::update_lead_stage));
        (api_v1, admin_v1)
    } else {
        (api_v1.route("/office/{*rest}", any(|| feature_off("Kuota Office"))), admin_v1)
    };

    let (api_v1, admin_v1) = if f.cx_voice {
        let admin_v1 = admin_v1
            .route("/cx/overview", get(cx::get_overview))
            .route("/cx/calls", post(cx::create_call))
            .route("/cx/calls/{call_id}/resolve", post(cx::resolve_call))
            .route("/cx/voice/turn", post(cx::process_voice_turn))
            .route("/cx/livekit/token", post(cx::mint_livekit_token));
        // Webhooks de LiveKit/SIP: llegan de proveedores externos, quedan fuera del gate de administración.
        let api_v1 = api_v1
            .route("/cx/livekit/webhook", post(cx::ingest_livekit_or_sip_webhook))
            .route("/cx/sip/event", post(cx::ingest_livekit_or_sip_webhook));
        (api_v1, admin_v1)
    } else {
        (api_v1.route("/cx/{*rest}", any(|| feature_off("Kuota CX Voz"))), admin_v1)
    };

    let (api_v1, admin_v1) = if f.archify {
        let admin_v1 = admin_v1
            .route("/archify/audits", get(archify::list_audits))
            .route("/archify/audits/run", post(archify::run_audit))
            .route("/archify/audits/{audit_id}/export", get(archify::export_audit_markdown))
            .route("/archify/scan-url", post(archify::scan_live_url));
        (api_v1, admin_v1)
    } else {
        (api_v1.route("/archify/{*rest}", any(|| feature_off("Kuota Archify"))), admin_v1)
    };

    let admin_v1 = admin_v1.route_layer(axum::middleware::from_fn_with_state(
        state.clone(),
        crate::security::admin_gate,
    ));
    let api_v1 = api_v1.merge(admin_v1);

    let api_v1 = if !f.openwa {
        api_v1
            .route("/openwa/{*rest}", any(|| feature_off("OpenWA")))
            .route("/agent/openwa/{*rest}", any(|| feature_off("OpenWA")))
    } else {
        api_v1
    };

    let api_v1 = if !f.tiktok {
        api_v1.route("/tiktok/{*rest}", any(|| feature_off("Integración TikTok")))
    } else {
        api_v1
    };

    let api_v1 = api_v1
        .layer(RequestBodyLimitLayer::new(4 * 1024 * 1024))
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024));

    // Subrouter con límite dedicado de 8 MB únicamente para paquetes KYC con imágenes base64
    // (DNI frente + reverso + selfie comprimidos a 1280px); el resto de API mantiene 4 MB estrictos.
    let kyc_upload_v1 = Router::new()
        .route("/onboarding/dni/scan", post(compat_auth::scan_dni_document))
        .route("/onboarding/merchant-kyc/{request_id}/documents", post(compat_auth::submit_onboarding_kyc_docs))
        .route("/merchants/me/kyc/documents", post(compat_merchant_v2::submit_self_kyc_docs))
        .layer(RequestBodyLimitLayer::new(8 * 1024 * 1024))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024));

    let api_v1 = api_v1.merge(kyc_upload_v1);

    let dist_dir = state.config.web_dist_dir.clone();
    let index_file = dist_dir.join("index.html");
    let spa = ServeDir::new(dist_dir).not_found_service(ServeFile::new(index_file));

    Router::new()
        .nest("/api/v1", api_v1)
        .route("/mcp", post(mcp::handle_mcp_rpc))
        .route("/.well-known/ucp", get(mcp::ucp_manifest))
        .route("/.well-known/assetlinks.json", get(health::android_assetlinks))
        .route("/kyc/callback", get(health::kyc_callback_ssr))
        .route("/legal/privacidad", get(landing::ssr_privacidad))
        .route("/legal/terminos", get(landing::ssr_terminos))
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
