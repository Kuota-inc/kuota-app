use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum UserRole {
    Merchant,
    Buyer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SaleSource {
    Yape,
    Plin,
    Bank,
    PaymentLink,
    AgentQr,
    AgentPos,
    Cash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SaleStatus {
    Validated,
    Pending,
    Voided,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MerchantSummary {
    pub id: String,
    pub business_name: String,
    pub owner_name: String,
    pub phone: String,
    pub dni: String,
    pub ruc: Option<String>,
    pub ruc_verified: bool,
    pub category: String,
    pub district: String,
    pub store_slug: String,
    pub plan_id: String,
    pub billing_series: String,
    pub billing_enabled: bool,
    pub ose_configured: bool,
    #[serde(default)]
    pub identity_level: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuyerProfile {
    pub id: String,
    pub full_name: String,
    pub phone: String,
    pub district: String,
    pub limits_configured: bool,
    pub monthly_limit_cents: i64,
    pub per_order_max_cents: i64,
    pub daily_limit_cents: Option<i64>,
    pub spent_this_month_cents: i64,
    pub pending_orders_cents: i64,
    pub unpaid_orders_count: u32,
    pub remaining_month_cents: i64,
    pub preferred_categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaleRecord {
    pub id: String,
    pub merchant_id: String,
    pub source: SaleSource,
    pub status: SaleStatus,
    pub amount_cents: i64,
    pub fee_cents: i64,
    pub net_cents: i64,
    pub payer_name: String,
    pub operation_ref: String,
    pub security_code: Option<String>,
    pub concept: String,
    pub boleta_number: Option<String>,
    pub verified: bool,
    pub occurred_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SalesSummary {
    pub period: String,
    pub total_revenue_cents: i64,
    pub validated_count: usize,
    pub yape_cents: i64,
    pub plin_cents: i64,
    pub kuota_payments_cents: i64,
    pub agent_cents: i64,
    pub estimated_pos_savings_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaymentLinkRecord {
    pub id: String,
    pub merchant_id: String,
    pub payment_code: String,
    pub amount_cents: i64,
    pub fee_base_cents: i64,
    pub fee_igv_cents: i64,
    pub fee_total_cents: i64,
    pub net_cents: i64,
    pub concept: String,
    pub customer_name: Option<String>,
    pub status: String,
    pub checkout_url: String,
    pub boleta_number: Option<String>,
    pub created_at: String,
    pub expires_at: String,
    pub paid_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductRecord {
    pub product_id: String,
    pub merchant_id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub price_cents: i64,
    pub compare_at_price_cents: Option<i64>,
    pub stock: Option<i32>,
    pub sku: Option<String>,
    pub variants: Vec<String>,
    pub active: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreDirectoryEntry {
    pub merchant_id: String,
    pub slug: String,
    pub name: String,
    pub category: String,
    pub district: String,
    pub ruc_verified: bool,
    pub product_count: usize,
    pub tagline: String,
    pub sample_products: Vec<ProductRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderItemInput {
    pub product_id: String,
    pub qty: u32,
    pub variant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderItemSnapshot {
    pub product_id: String,
    pub name: String,
    pub price_cents: i64,
    pub qty: u32,
    pub variant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreOrderRecord {
    pub id: String,
    pub merchant_id: String,
    pub store_slug: String,
    pub store_name: String,
    pub buyer_id: Option<String>,
    pub buyer_name: String,
    pub status: String,
    pub items: Vec<OrderItemSnapshot>,
    pub subtotal_cents: i64,
    pub shipping_cents: i64,
    pub total_cents: i64,
    pub delivery_type: String,
    pub payment_code: String,
    pub checkout_url: String,
    pub boleta_number: Option<String>,
    pub delivery_code: Option<String>,
    pub channel: String,
    pub created_at: String,
    pub expires_at: String,
    pub paid_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncEvent {
    pub version: u64,
    pub merchant_id: String,
    pub topic: String,
    pub action: String,
    pub entity_id: Option<String>,
    pub summary: String,
    pub amount_cents: Option<i64>,
    pub ts: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeepHealthResponse {
    pub ok: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub environment: String,
    pub engine: String,
    pub version: String,
    pub latest_app_version_code: u32,
    pub storage_mode: String,
    #[serde(default)]
    pub database_connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_error: Option<String>,
    pub sandbox: bool,
    #[serde(default)]
    pub sandbox_blocked: bool,
    #[serde(default)]
    pub payments_live: bool,
    #[serde(default)]
    pub migrations_applied: usize,
    #[serde(default)]
    pub errors: Vec<String>,
    pub active_sse_connections: usize,
    pub max_sse_connections: usize,
    pub merchants_count: usize,
    pub buyers_count: usize,
    pub sales_count: usize,
    pub orders_count: usize,
    pub uptime_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KycCapabilities {
    pub reniec_live: bool,
    pub reniec_provider: String,
    pub ocr_live: bool,
    pub ocr_provider: String,
    pub didit_live: bool,
    #[serde(default = "default_face_match_mode")]
    pub local_face_match_mode: String,
    pub whatsapp_live: bool,
    pub pay360_live: bool,
    pub postgres_live: bool,
    pub migrations_applied: usize,
    pub sandbox: bool,
}

fn default_face_match_mode() -> String {
    "OFF".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DniLookupResult {
    pub dni: String,
    pub nombres: String,
    pub apellido_paterno: String,
    pub apellido_materno: String,
    pub full_name: String,
    pub source: String,
    pub verified: bool,
    pub cached: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RucLookupResult {
    pub ruc: String,
    pub razon_social: String,
    pub estado: String,
    pub condicion: String,
    pub direccion: Option<String>,
    pub source: String,
    pub verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FaceMatchBand {
    PassMatch,
    GrayZone,
    FailMismatch,
    RetryCapture,
    WorkerError,
}

impl FaceMatchBand {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::PassMatch => "PASS_MATCH",
            Self::GrayZone => "GRAY_ZONE",
            Self::FailMismatch => "FAIL_MISMATCH",
            Self::RetryCapture => "RETRY_CAPTURE",
            Self::WorkerError => "WORKER_ERROR",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FaceMatchEvaluation {
    pub id: String,
    pub kyc_request_id: String,
    pub merchant_id: String,
    pub mode: String,
    pub model_id: String,
    pub detector_id: String,
    pub threshold_low: f32,
    pub threshold_high: f32,
    pub cosine_score: Option<f32>,
    pub decision_band: FaceMatchBand,
    pub dni_det_score: Option<f32>,
    pub selfie_det_score: Option<f32>,
    pub quality_code: String,
    pub quality_issues: Vec<String>,
    pub guidance: Option<String>,
    pub dni_front_hmac_sha256: String,
    pub selfie_hmac_sha256: String,
    pub latency_ms: u32,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KycStatusRecord {
    pub merchant_id: String,
    #[serde(default)]
    pub request_id: Option<String>,
    pub status: String,
    pub provider: String,
    pub session_id: Option<String>,
    pub verification_url: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    pub decision_reason: Option<String>,
    pub verified_dni: Option<String>,
    pub verified_name: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfigRecord {
    pub merchant_id: String,
    pub enabled: bool,
    pub bot_name: String,
    pub phone_number_id: Option<String>,
    pub meta_connected: bool,
    pub business_hours: String,
    pub ai_disclosure_enabled: bool,
    pub personal_shield_enabled: bool,
    pub auto_reconcile_vouchers: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConversationMessage {
    pub id: String,
    pub merchant_id: String,
    pub customer_phone: String,
    pub direction: String,
    pub text: String,
    pub wamid: Option<String>,
    pub voucher_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GtinKnowledgeRecord {
    pub gtin: String,
    pub gtin14: String,
    pub gs1_origin: String,
    pub canonical_name: String,
    pub brand: Option<String>,
    pub presentation: Option<String>,
    pub category: String,
    pub unit: String,
    pub description: String,
    pub median_price_cents: i64,
    pub sample_count: i32,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LensScanResult {
    pub engine: String,
    pub confidence: u8,
    pub gtin: Option<String>,
    pub gtin14: Option<String>,
    pub gs1_origin: Option<String>,
    pub digital_link_uri: Option<String>,
    pub suggested_name: String,
    pub brand: Option<String>,
    pub presentation: Option<String>,
    pub category: String,
    pub suggested_price_cents: i64,
    pub description: String,
    pub duplicate_product_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoucherRecord {
    pub id: String,
    pub merchant_id: String,
    pub source: String,
    pub channel: String,
    pub amount_cents: i64,
    pub operation_ref: Option<String>,
    pub security_code: Option<String>,
    pub payer_name: Option<String>,
    pub customer_phone: Option<String>,
    pub order_id: Option<String>,
    pub raw_text: String,
    pub voucher_fingerprint: String,
    pub status: String,
    pub confidence_score: u8,
    pub match_reason: Option<String>,
    pub matched_entry_id: Option<String>,
    pub matched_sale_id: Option<String>,
    pub reconciled_at: Option<String>,
    pub rejected_reason: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BankEntryRecord {
    pub id: String,
    pub merchant_id: String,
    pub source: String,
    pub bank_name: String,
    pub channel: String,
    pub amount_cents: i64,
    pub operation_ref: Option<String>,
    pub security_code: Option<String>,
    pub payer_name: Option<String>,
    pub description: String,
    pub occurred_at: String,
    pub status: String,
    pub matched_voucher_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReconciliationOverview {
    pub reconciled_count: usize,
    pub unmatched_count: usize,
    pub review_count: usize,
    pub duplicate_suspect_count: usize,
    pub reconciled_cents: i64,
    pub unmatched_cents: i64,
    pub bank_entries_count: usize,
    pub vouchers: Vec<VoucherRecord>,
    pub bank_entries: Vec<BankEntryRecord>,
}

// ============================================================================
// Ecosistema Kuota 100 % Rust: Landing, Office/Growth, Contenido, CX y Archify
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComplaintRecord {
    pub sheet_number: String,
    pub full_name: String,
    pub doc_type: String,
    pub doc_number: String,
    pub email: String,
    pub phone: String,
    pub complaint_type: String,
    pub detail: String,
    pub request: String,
    #[serde(default = "default_open_status")]
    pub status: String,
    #[serde(default)]
    pub resolution_note: Option<String>,
    pub created_at: String,
}

fn default_open_status() -> String {
    "OPEN".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrowthLeadRecord {
    pub id: String,
    pub business_name: String,
    pub owner_name: String,
    pub phone: String,
    pub district: String,
    pub category: String,
    pub weekly_volume_cents: i64,
    pub stage: String,
    pub assigned_to: String,
    pub notes: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoLiveCheck {
    pub key: String,
    pub label: String,
    pub ok: bool,
    pub provider: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfficeOverview {
    pub total_merchants: usize,
    pub verified_ruc_count: usize,
    pub total_buyers: usize,
    pub mrr_cents: i64,
    pub gmv_today_cents: i64,
    pub active_products: usize,
    pub open_complaints: usize,
    pub leads_count: usize,
    pub active_leads_count: usize,
    pub readiness_score_pct: u8,
    pub checks: Vec<GoLiveCheck>,
    pub leads: Vec<GrowthLeadRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContentPostRecord {
    pub id: String,
    pub title: String,
    pub channel: String,
    pub status: String,
    pub hook: String,
    pub body: String,
    pub cta: String,
    pub hashtags: Vec<String>,
    pub author: String,
    pub scheduled_for: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CxCallRecord {
    pub id: String,
    pub caller_phone: String,
    pub caller_name: String,
    pub merchant_id: Option<String>,
    pub queue: String,
    pub channel: String,
    pub status: String,
    pub handled_by: String,
    pub wait_seconds: u32,
    pub duration_seconds: u32,
    pub room_name: String,
    pub transcript: Vec<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CxOverview {
    pub active_calls: usize,
    pub queued_calls: usize,
    pub resolved_today: usize,
    pub ai_deflection_pct: u8,
    pub sla_under_20s_pct: u8,
    pub livekit_configured: bool,
    pub livekit_url: String,
    pub calls: Vec<CxCallRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveKitTokenResponse {
    pub token: String,
    pub room_name: String,
    pub identity: String,
    pub livekit_url: String,
    pub expires_in_seconds: u64,
    pub algorithm: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchifyFinding {
    pub id: String,
    pub severity: String,
    pub category: String,
    pub title: String,
    pub recommendation: String,
    pub passed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchifyAuditReport {
    pub id: String,
    pub target: String,
    pub overall_score: u8,
    pub security_score: u8,
    pub architecture_score: u8,
    pub performance_score: u8,
    pub compliance_score: u8,
    pub rust_unsafe_free: bool,
    pub findings: Vec<ArchifyFinding>,
    pub created_at: String,
}

// ============================================================================
// Kuota Studio · Kuota Growth · Kuota CX Voice AI · Kuota Arch URL Scanner
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreStudioTheme {
    pub merchant_id: String,
    pub slug: String,
    pub display_name: String,
    pub tagline: String,
    pub primary_hex: String,
    pub accent_hex: String,
    pub whatsapp_number: String,
    pub pickup_address: String,
    pub delivery_enabled: bool,
    pub delivery_fee_cents: i64,
    pub auto_sunat_boleta: bool,
    pub published: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudioOverview {
    pub theme: StoreStudioTheme,
    pub public_url: String,
    pub qr_payload: String,
    pub active_products: usize,
    pub total_orders: usize,
    pub paid_orders_cents: i64,
    pub orders: Vec<StoreOrderRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrowthCampaignRecord {
    pub id: String,
    pub code: String,
    pub name: String,
    pub channel: String,
    pub incentive: String,
    pub redemptions: u32,
    pub target_signups: u32,
    pub active: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrowthOverview {
    pub total_leads: usize,
    pub new_leads: usize,
    pub contacted_leads: usize,
    pub demo_leads: usize,
    pub active_leads: usize,
    pub conversion_rate_pct: u8,
    pub weekly_pipeline_gmv_cents: i64,
    pub active_campaigns: usize,
    pub total_redemptions: u32,
    pub campaigns: Vec<GrowthCampaignRecord>,
    pub leads: Vec<GrowthLeadRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfficeMerchantRow {
    pub id: String,
    pub business_name: String,
    pub owner_name: String,
    pub phone: String,
    pub district: String,
    pub plan_id: String,
    pub ruc: Option<String>,
    pub kyc_status: String,
    pub store_slug: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceTurnResponse {
    pub call_id: String,
    pub agent_reply: String,
    pub intent: String,
    pub escalate_to_human: bool,
    pub send_whatsapp_kyc: bool,
    pub opt_out_dnc: bool,
    pub prompt_injection_blocked: bool,
    pub engine: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveUrlScanReport {
    pub id: String,
    pub url: String,
    pub http_status: u16,
    pub latency_ms: u64,
    pub https_enforced: bool,
    pub overall_score: u8,
    pub headers_checked: Vec<ArchifyFinding>,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthResponse {
    pub role: UserRole,
    pub token: String,
    pub merchant: Option<MerchantSummary>,
    pub buyer: Option<BuyerProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiErrorEnvelope {
    pub error: ApiErrorBody,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiErrorBody {
    pub code: String,
    pub message: String,
}
