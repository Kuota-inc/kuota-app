use crate::config::AppConfig;
use crate::db;
use chrono::{Duration, Utc};
use kuota_core::domain::*;
use kuota_core::pricing::{compute_fees, DEFAULT_FEE_BPS};
use kuota_crypto::{hash_pin, random_id, sha256_hex, AuditChain};
use sqlx::{postgres::PgPoolOptions, PgPool};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Instant;
use tokio::sync::{broadcast, RwLock};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MerchantEntity {
    pub summary: MerchantSummary,
    pub pin_hash: String,
    pub ose_provider: Option<String>,
    pub ose_api_url: Option<String>,
    pub ose_api_token_enc: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct BuyerEntity {
    pub profile: BuyerProfile,
    pub pin_hash: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SessionRecord {
    pub token: String,
    pub role: UserRole,
    pub subject_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct IdempotencyEntry {
    pub order_id: String,
    pub expires_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct OtpSendLogEntry {
    pub id: String,
    pub phone: String,
    pub ip: Option<String>,
    pub purpose: String,
    pub provider: String,
    pub delivered: bool,
    pub error_code: Option<String>,
    pub cost_usd_micros: i64,
    pub created_at: chrono::DateTime<Utc>,
}

#[derive(Debug, Default)]
pub struct MemoryStore {
    pub merchants: HashMap<String, MerchantEntity>,
    pub buyers: HashMap<String, BuyerEntity>,
    pub sessions: HashMap<String, SessionRecord>,
    pub sales: Vec<SaleRecord>,
    pub payment_links: HashMap<String, PaymentLinkRecord>,
    pub products: HashMap<String, ProductRecord>,
    pub orders: HashMap<String, StoreOrderRecord>,
    pub buyer_idempotency: HashMap<String, IdempotencyEntry>,
    pub boleta_seq: u64,
    pub audit_chain: AuditChain,
    pub last_event_by_merchant: HashMap<String, SyncEvent>,
    // Fase 2: KYC Didit/RENIEC + Segunda opinión facial + WhatsApp Cloud API + Kuota Lens GTIN + Conciliación
    pub kyc_by_merchant: HashMap<String, KycStatusRecord>,
    pub kyc_webhook_events: HashSet<String>,
    pub didit_sessions_log: Vec<(String, String, chrono::DateTime<Utc>)>,
    pub onboarding_kyc_requests: HashMap<String, serde_json::Value>,
    pub face_evaluations: Vec<FaceMatchEvaluation>,
    pub account_deletion_requests: Vec<serde_json::Value>,
    pub reniec_cache: HashMap<String, DniLookupResult>,
    pub agent_configs: HashMap<String, AgentConfigRecord>,
    pub agent_meta_tokens_enc: HashMap<String, String>,
    pub agent_conversations: Vec<AgentConversationMessage>,
    pub whatsapp_seen_wamids: HashSet<String>,
    pub gtin_graph: HashMap<String, GtinKnowledgeRecord>,
    pub vouchers: Vec<VoucherRecord>,
    pub bank_entries: Vec<BankEntryRecord>,
    pub bank_dedupe_hashes: HashSet<String>,
    // Ecosistema completo Rust: Landing (Libro Reclamaciones), Office, Growth, Studio, Contenido, CX y Archify
    pub complaints: Vec<ComplaintRecord>,
    pub growth_leads: Vec<GrowthLeadRecord>,
    pub growth_campaigns: Vec<GrowthCampaignRecord>,
    pub studio_themes: HashMap<String, StoreStudioTheme>,
    pub content_posts: Vec<ContentPostRecord>,
    pub cx_calls: Vec<CxCallRecord>,
    pub archify_audits: Vec<ArchifyAuditReport>,
    pub archify_url_scans: Vec<LiveUrlScanReport>,
    // Paridad 1:1 completa con frontend/src/ (Onboarding, OTP, ERP, POS, Agente, Comprador, Fase 4)
    pub onboarding_sessions: HashMap<String, serde_json::Value>,
    pub otps: HashMap<String, serde_json::Value>,
    pub otp_send_log: Vec<OtpSendLogEntry>,
    pub merchant_extras: HashMap<String, serde_json::Value>,
    pub buyer_extras: HashMap<String, serde_json::Value>,
    pub payment_link_extras: HashMap<String, serde_json::Value>,
    pub legal_consents: Vec<serde_json::Value>,
}

pub struct AppState {
    pub config: AppConfig,
    pub pg_pool: Option<PgPool>,
    pub migrations_applied: std::sync::Arc<AtomicUsize>,
    pub storage_mode: String,
    pub database_error: std::sync::Arc<RwLock<Option<String>>>,
    pub migration_error: std::sync::Arc<RwLock<Option<String>>>,
    pub http: reqwest::Client,
    pub store: std::sync::Arc<RwLock<MemoryStore>>,
    pub sync_tx: broadcast::Sender<SyncEvent>,
    pub sync_version: AtomicU64,
    pub active_sse: AtomicUsize,
    pub rate_limits: RwLock<HashMap<String, (u32, Instant)>>,
    pub started_at: Instant,
}

impl AppState {
    pub async fn initialize(config: AppConfig) -> Self {
        let mut pg_pool = None;
        let migrations_applied = std::sync::Arc::new(AtomicUsize::new(0));
        let migration_error = std::sync::Arc::new(RwLock::new(None));

        let (sync_tx, _) = broadcast::channel(4096);
        let mut initial_store = MemoryStore::default();
        if !config.is_prod {
            seed_demo_data(&mut initial_store, &config);
        }
        let store = std::sync::Arc::new(RwLock::new(initial_store));

        let (storage_mode, database_error_init) = if let Some(ref url) = config.database_url {
            match PgPoolOptions::new()
                .max_connections(20)
                .acquire_timeout(std::time::Duration::from_secs(5))
                .connect(url)
                .await
            {
                Ok(pool) => {
                    tracing::info!("Conectado a PostgreSQL (pool 20 conexiones)");
                    // Ejecutar migraciones e hidratación durable en segundo plano (timeout 5 s) para no bloquear el puerto HTTP
                    let mig_counter = migrations_applied.clone();
                    let mig_dir = config.migrations_dir.clone();
                    let mig_url_opt = config.migrate_database_url.clone();
                    let mig_err_arc = migration_error.clone();
                    let runtime_pool = pool.clone();
                    let store_arc = store.clone();
                    tokio::spawn(run_background_migrations(
                        mig_url_opt,
                        runtime_pool,
                        mig_dir,
                        mig_counter,
                        mig_err_arc,
                        store_arc,
                    ));
                    pg_pool = Some(pool);
                    ("POSTGRESQL_POOL".to_string(), None)
                }
                Err(err) => {
                    let msg = format!("No se pudo conectar a PostgreSQL (DATABASE_URL): {err}");
                    tracing::error!(
                        error = %err,
                        is_prod = config.is_prod,
                        "[CRITICAL] {msg}. El servidor arranca degradado sin base de datos y /api/v1/health + /api/v1/health/deep responderán 503."
                    );
                    ("DATABASE_UNREACHABLE".to_string(), Some(msg))
                }
            }
        } else if config.sandbox && !config.is_prod {
            tracing::warn!(
                "DATABASE_URL no configurada; operando en modo IN_MEMORY_SANDBOX (solo desarrollo/pruebas)."
            );
            ("IN_MEMORY_SANDBOX".to_string(), None)
        } else {
            let msg = "DATABASE_URL no está configurada; no hay conexión a PostgreSQL.".to_string();
            tracing::error!(
                is_prod = config.is_prod,
                sandbox = config.sandbox,
                "[CRITICAL] {msg} El servidor arranca degradado sin base de datos y /api/v1/health + /api/v1/health/deep responderán 503."
            );
            ("DATABASE_MISSING".to_string(), Some(msg))
        };

        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .user_agent("KuotaRustServer/5.25.0")
            .build()
            .expect("reqwest client rustls");

        Self {
            config,
            pg_pool,
            migrations_applied,
            storage_mode,
            database_error: std::sync::Arc::new(RwLock::new(database_error_init)),
            migration_error,
            http,
            store,
            sync_tx,
            sync_version: AtomicU64::new(1),
            active_sse: AtomicUsize::new(0),
            rate_limits: RwLock::new(HashMap::new()),
            started_at: Instant::now(),
        }
    }

    pub async fn persist_doc<T: serde::Serialize>(&self, collection: &str, doc_id: &str, value: &T) {
        if let Some(ref pool) = self.pg_pool {
            db::persist_document(pool, collection, doc_id, value).await;
        }
    }

    /// Devuelve el total real de migraciones aplicadas (si el contador aún está en 0 tras
    /// un arranque en frío en Railway, consulta `schema_migrations` directamente en <5 ms).
    pub async fn current_migrations_applied(&self) -> usize {
        let cached = self.migrations_applied.load(Ordering::Relaxed);
        if cached > 0 {
            return cached;
        }
        if let Some(ref pool) = self.pg_pool
            && let Ok(cnt) = db::count_applied_migrations(pool).await
            && cnt > 0
        {
            self.migrations_applied.store(cnt, Ordering::Relaxed);
            return cnt;
        }
        0
    }

    pub fn next_sync_version(&self) -> u64 {
        self.sync_version.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub async fn publish_sync(
        &self,
        merchant_id: &str,
        topic: &str,
        action: &str,
        entity_id: Option<String>,
        summary: String,
        amount_cents: Option<i64>,
    ) -> SyncEvent {
        let ev = SyncEvent {
            version: self.next_sync_version(),
            merchant_id: merchant_id.to_string(),
            topic: topic.to_string(),
            action: action.to_string(),
            entity_id,
            summary,
            amount_cents,
            ts: Utc::now().to_rfc3339(),
        };
        {
            let mut st = self.store.write().await;
            st.last_event_by_merchant
                .insert(merchant_id.to_string(), ev.clone());
        }
        let _ = self.sync_tx.send(ev.clone());
        ev
    }
}

async fn run_background_migrations(
    mig_url_opt: Option<String>,
    runtime_pool: PgPool,
    mig_dir: std::path::PathBuf,
    mig_counter: std::sync::Arc<AtomicUsize>,
    mig_error: std::sync::Arc<RwLock<Option<String>>>,
    store: std::sync::Arc<RwLock<MemoryStore>>,
) {
    let applied_res = if let Some(mig_url) = mig_url_opt {
        match PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(std::time::Duration::from_secs(5))
            .connect(&mig_url)
            .await
        {
            Ok(mig_pool) => {
                let res = db::apply_migrations(&mig_pool, &mig_dir).await;
                mig_pool.close().await;
                res
            }
            Err(err) => {
                tracing::warn!(error = %err, "MIGRATE_DATABASE_URL no disponible; intentando lectura sobre pool runtime");
                db::apply_migrations(&runtime_pool, &mig_dir).await
            }
        }
    } else {
        db::apply_migrations(&runtime_pool, &mig_dir).await
    };
    match applied_res {
        Ok(count) => {
            mig_counter.store(count, Ordering::Relaxed);
            *mig_error.write().await = None;
        }
        Err(err) => {
            tracing::error!(error = %err, "[CRITICAL] Error sincronizando migraciones SQLx en segundo plano");
            *mig_error.write().await = Some(err);
        }
    }

    // Purga automática de retención 180 días sobre evaluaciones faciales (Ley N.° 29733)
    let purged_face = db::purge_expired_face_evaluations(&runtime_pool, 180).await;
    if purged_face > 0 {
        tracing::info!(purged_face, "Evaluaciones faciales expiradas (>180 días) purgadas");
    }
    let cutoff_180 = (Utc::now() - Duration::days(180)).to_rfc3339();

    // Hidratar estado persistido desde public.kuota_rust_documents (migración 0065)
    let persisted_merchants: Vec<MerchantEntity> = db::load_collection(&runtime_pool, "merchants").await;
    let persisted_buyers: Vec<BuyerEntity> = db::load_collection(&runtime_pool, "buyers").await;
    let persisted_sessions: Vec<SessionRecord> = db::load_collection(&runtime_pool, "sessions").await;
    let persisted_sales: Vec<SaleRecord> = db::load_collection(&runtime_pool, "sales").await;
    let persisted_products: Vec<ProductRecord> = db::load_collection(&runtime_pool, "products").await;
    let persisted_links: Vec<PaymentLinkRecord> = db::load_collection(&runtime_pool, "payment_links").await;
    let persisted_orders: Vec<StoreOrderRecord> = db::load_collection(&runtime_pool, "orders").await;
    let persisted_m_extras: Vec<serde_json::Value> = db::load_collection(&runtime_pool, "merchant_extras").await;
    let persisted_b_extras: Vec<serde_json::Value> = db::load_collection(&runtime_pool, "buyer_extras").await;
    let themes: Vec<StoreStudioTheme> = db::load_collection(&runtime_pool, "studio_themes").await;
    let campaigns: Vec<GrowthCampaignRecord> = db::load_collection(&runtime_pool, "growth_campaigns").await;
    let leads: Vec<GrowthLeadRecord> = db::load_collection(&runtime_pool, "growth_leads").await;
    let complaints: Vec<ComplaintRecord> = db::load_collection(&runtime_pool, "complaints").await;
    let posts: Vec<ContentPostRecord> = db::load_collection(&runtime_pool, "content_posts").await;
    let calls: Vec<CxCallRecord> = db::load_collection(&runtime_pool, "cx_calls").await;
    let audits: Vec<ArchifyAuditReport> = db::load_collection(&runtime_pool, "archify_audits").await;
    let url_scans: Vec<LiveUrlScanReport> = db::load_collection(&runtime_pool, "archify_url_scans").await;
    let persisted_kyc_docs: Vec<KycStatusRecord> = db::load_collection(&runtime_pool, "kyc_records").await;
    let persisted_kyc_sql: Vec<KycStatusRecord> = db::load_kyc_records(&runtime_pool).await;
    let persisted_consents: Vec<serde_json::Value> = db::load_collection(&runtime_pool, "legal_consents").await;
    let persisted_face_evals: Vec<FaceMatchEvaluation> = db::load_collection(&runtime_pool, "kyc_face_evaluations").await;
    let persisted_deletions: Vec<serde_json::Value> = db::load_collection(&runtime_pool, "account_deletion_requests").await;

    let mut hydrated = 0usize;
    {
        let mut st = store.write().await;
        for m in persisted_merchants {
            st.merchants.insert(m.summary.id.clone(), m);
            hydrated += 1;
        }
        for b in persisted_buyers {
            st.buyers.insert(b.profile.id.clone(), b);
            hydrated += 1;
        }
        for sess in persisted_sessions {
            st.sessions.insert(sess.token.clone(), sess);
            hydrated += 1;
        }
        for sale in persisted_sales {
            if let Some(pos) = st.sales.iter().position(|x| x.id == sale.id) {
                st.sales[pos] = sale;
            } else {
                st.sales.insert(0, sale);
            }
            hydrated += 1;
        }
        for prod in persisted_products {
            st.products.insert(prod.product_id.clone(), prod);
            hydrated += 1;
        }
        for lnk in persisted_links {
            st.payment_links.insert(lnk.id.clone(), lnk);
            hydrated += 1;
        }
        for ord in persisted_orders {
            st.orders.insert(ord.id.clone(), ord);
            hydrated += 1;
        }
        for ex in persisted_m_extras {
            if let Some(id) = ex.get("_merchant_id").and_then(|v| v.as_str()) {
                st.merchant_extras.insert(id.to_string(), ex);
                hydrated += 1;
            }
        }
        for ex in persisted_b_extras {
            if let Some(id) = ex.get("_buyer_id").and_then(|v| v.as_str()) {
                st.buyer_extras.insert(id.to_string(), ex);
                hydrated += 1;
            }
        }
        for t in themes {
            st.studio_themes.insert(t.merchant_id.clone(), t);
            hydrated += 1;
        }
        for c in campaigns {
            if !st.growth_campaigns.iter().any(|x| x.id == c.id) {
                st.growth_campaigns.insert(0, c);
                hydrated += 1;
            }
        }
        for l in leads {
            if let Some(pos) = st.growth_leads.iter().position(|x| x.id == l.id) {
                st.growth_leads[pos] = l;
            } else {
                st.growth_leads.insert(0, l);
            }
            hydrated += 1;
        }
        for comp in complaints {
            if let Some(pos) = st.complaints.iter().position(|x| x.sheet_number == comp.sheet_number) {
                st.complaints[pos] = comp;
            } else {
                st.complaints.insert(0, comp);
            }
            hydrated += 1;
        }
        for p in posts {
            if let Some(pos) = st.content_posts.iter().position(|x| x.id == p.id) {
                st.content_posts[pos] = p;
            } else {
                st.content_posts.insert(0, p);
            }
            hydrated += 1;
        }
        for call in calls {
            if let Some(pos) = st.cx_calls.iter().position(|x| x.id == call.id) {
                st.cx_calls[pos] = call;
            } else {
                st.cx_calls.insert(0, call);
            }
            hydrated += 1;
        }
        for a in audits {
            if !st.archify_audits.iter().any(|x| x.id == a.id) {
                st.archify_audits.insert(0, a);
                hydrated += 1;
            }
        }
        for s in url_scans {
            if !st.archify_url_scans.iter().any(|x| x.id == s.id) {
                st.archify_url_scans.insert(0, s);
                hydrated += 1;
            }
        }
        for k in persisted_kyc_sql.into_iter().chain(persisted_kyc_docs) {
            let keep_existing_approved = st
                .kyc_by_merchant
                .get(&k.merchant_id)
                .is_some_and(|cur| cur.status == "APPROVED" && k.status != "APPROVED");
            if !keep_existing_approved {
                st.kyc_by_merchant.insert(k.merchant_id.clone(), k);
                hydrated += 1;
            }
        }
        for c in persisted_consents {
            st.legal_consents.push(c);
            hydrated += 1;
        }
        for fe in persisted_face_evals {
            if fe.created_at >= cutoff_180 {
                st.face_evaluations.push(fe);
                hydrated += 1;
            }
        }
        for d in persisted_deletions {
            st.account_deletion_requests.push(d);
            hydrated += 1;
        }
    }
    if hydrated > 0 {
        tracing::info!(hydrated, "Estado durable del ecosistema Rust hidratado desde PostgreSQL");
    }
}

fn seed_demo_data(store: &mut MemoryStore, cfg: &AppConfig) {
    let now = Utc::now();
    let now_iso = now.to_rfc3339();
    let default_pin_hash =
        hash_pin(&cfg.pin_pepper, "847295").expect("scrypt PIN demo válido");

    // 1. Comercio principal: Moda Gamarra Studio (Formal con RUC 20 verificado)
    let m1_id = "mer_gamarra_01".to_string();
    store.merchants.insert(
        m1_id.clone(),
        MerchantEntity {
            summary: MerchantSummary {
                id: m1_id.clone(),
                business_name: "Moda Gamarra Studio".into(),
                owner_name: "José Gonzales".into(),
                phone: "999111222".into(),
                dni: "45123890".into(),
                ruc: Some("20131312955".into()),
                ruc_verified: true,
                category: "Moda y Confección".into(),
                district: "La Victoria · Gamarra".into(),
                store_slug: "moda-gamarra".into(),
                plan_id: "PRO".into(),
                billing_series: "B001".into(),
                billing_enabled: true,
                ose_configured: false,
                identity_level: 1,
            },
            pin_hash: default_pin_hash.clone(),
            ose_provider: None,
            ose_api_url: None,
            ose_api_token_enc: None,
        },
    );

    // 2. Segundo comercio en la Red Kuota Commerce: Café & Tostaduría Barranco
    let m2_id = "mer_barranco_02".to_string();
    store.merchants.insert(
        m2_id.clone(),
        MerchantEntity {
            summary: MerchantSummary {
                id: m2_id.clone(),
                business_name: "Café & Tostaduría Barranco".into(),
                owner_name: "Lucía Paredes".into(),
                phone: "999333444".into(),
                dni: "46223344".into(),
                ruc: Some("20601234561".into()),
                ruc_verified: true,
                category: "Café y Alimentos".into(),
                district: "Barranco".into(),
                store_slug: "cafe-barranco".into(),
                plan_id: "BASIC".into(),
                billing_series: "B001".into(),
                billing_enabled: true,
                ose_configured: false,
                identity_level: 1,
            },
            pin_hash: default_pin_hash.clone(),
            ose_provider: None,
            ose_api_url: None,
            ose_api_token_enc: None,
        },
    );

    // Productos reales en catálogo
    let seed_products = vec![
        ProductRecord {
            product_id: "prod_polo_pima".into(),
            merchant_id: m1_id.clone(),
            name: "Polo Algodón Pima Peruano 20/1".into(),
            description: "Algodón Pima 100% peruano, costura reforzada, ideal para reventa o uso diario.".into(),
            category: "Polos".into(),
            price_cents: 4900,
            compare_at_price_cents: Some(6500),
            stock: Some(24),
            sku: Some("PIMA-NEG-01".into()),
            variants: vec!["Talla S".into(), "Talla M".into(), "Talla L".into(), "Talla XL".into()],
            active: true,
            updated_at: now_iso.clone(),
        },
        ProductRecord {
            product_id: "prod_casaca_bomber".into(),
            merchant_id: m1_id.clone(),
            name: "Casaca Bomber Lima Oversize".into(),
            description: "Tela taslan impermeable con forro térmico acolchado y cierres metálicos.".into(),
            category: "Casacas".into(),
            price_cents: 12900,
            compare_at_price_cents: Some(15900),
            stock: Some(9),
            sku: Some("BOMB-LIM-02".into()),
            variants: vec!["Negro M".into(), "Negro L".into(), "Azul Marino L".into()],
            active: true,
            updated_at: now_iso.clone(),
        },
        ProductRecord {
            product_id: "prod_pack_6_polos".into(),
            merchant_id: m1_id.clone(),
            name: "Pack Mayorista 6 Polos Pima Surtidos".into(),
            description: "Lote directo de taller en Gamarra con boleta electrónica SUNAT automática.".into(),
            category: "Mayorista".into(),
            price_cents: 22000,
            compare_at_price_cents: Some(27000),
            stock: Some(15),
            sku: Some("PACK-6-PIMA".into()),
            variants: vec!["Surtido S-M-L".into(), "Solo Negro".into()],
            active: true,
            updated_at: now_iso.clone(),
        },
        ProductRecord {
            product_id: "prod_cafe_villa_rica".into(),
            merchant_id: m2_id.clone(),
            name: "Café de Especialidad Villa Rica 500 g".into(),
            description: "Tueste medio artesanal, notas de chocolate amargo y panela, cosecha 2026.".into(),
            category: "Café en grano".into(),
            price_cents: 4200,
            compare_at_price_cents: None,
            stock: Some(30),
            sku: Some("CAF-VR-500".into()),
            variants: vec!["Grano entero".into(), "Molido prensa".into(), "Molido espresso".into()],
            active: true,
            updated_at: now_iso.clone(),
        },
        ProductRecord {
            product_id: "prod_cold_brew_pack".into(),
            merchant_id: m2_id.clone(),
            name: "Pack 4 Cold Brew Barranco 350 ml".into(),
            description: "Extracción en frío de 18 horas listo para servir con hielo.".into(),
            category: "Bebidas".into(),
            price_cents: 5600,
            compare_at_price_cents: Some(6400),
            stock: Some(12),
            sku: Some("CB-PACK-4".into()),
            variants: vec!["Clásico".into(), "Naranja & Canela".into()],
            active: true,
            updated_at: now_iso.clone(),
        },
    ];
    for p in seed_products {
        store.products.insert(p.product_id.clone(), p);
    }

    // Ventas iniciales validadas del día
    let fee_pos = compute_fees(22000, DEFAULT_FEE_BPS);
    store.boleta_seq = 142;
    store.sales = vec![
        SaleRecord {
            id: "sale_seed_01".into(),
            merchant_id: m1_id.clone(),
            source: SaleSource::Yape,
            status: SaleStatus::Validated,
            amount_cents: 12900,
            fee_cents: 0,
            net_cents: 12900,
            payer_name: "Carlos Mendoza".into(),
            operation_ref: "SEG-482".into(),
            security_code: Some("482".into()),
            concept: "Casaca Bomber Lima Oversize".into(),
            boleta_number: None,
            verified: true,
            occurred_at: (now - Duration::minutes(42)).to_rfc3339(),
        },
        SaleRecord {
            id: "sale_seed_02".into(),
            merchant_id: m1_id.clone(),
            source: SaleSource::Plin,
            status: SaleStatus::Validated,
            amount_cents: 4900,
            fee_cents: 0,
            net_cents: 4900,
            payer_name: "María Quispe".into(),
            operation_ref: "OP-90814".into(),
            security_code: None,
            concept: "Polo Algodón Pima Peruano".into(),
            boleta_number: None,
            verified: true,
            occurred_at: (now - Duration::minutes(19)).to_rfc3339(),
        },
        SaleRecord {
            id: "sale_seed_03".into(),
            merchant_id: m1_id.clone(),
            source: SaleSource::PaymentLink,
            status: SaleStatus::Validated,
            amount_cents: 22000,
            fee_cents: fee_pos.total_fee_cents,
            net_cents: fee_pos.net_cents,
            payer_name: "Inversiones Rímac SAC".into(),
            operation_ref: "360P-774102".into(),
            security_code: None,
            concept: "Pack Mayorista 6 Polos Pima".into(),
            boleta_number: Some("B001-000142".into()),
            verified: true,
            occurred_at: (now - Duration::minutes(7)).to_rfc3339(),
        },
    ];

    // Comprador demo (sin límites configurados al inicio para demostrar el Hard-Gate Fase 1)
    let b1_id = "buy_ana_01".to_string();
    store.buyers.insert(
        b1_id.clone(),
        BuyerEntity {
            profile: BuyerProfile {
                id: b1_id,
                full_name: "Ana Torres".into(),
                phone: "999888777".into(),
                district: "Miraflores".into(),
                limits_configured: false,
                monthly_limit_cents: 0,
                per_order_max_cents: 0,
                daily_limit_cents: None,
                spent_this_month_cents: 0,
                pending_orders_cents: 0,
                unpaid_orders_count: 0,
                remaining_month_cents: 0,
                preferred_categories: vec!["Moda y Confección".into(), "Café y Alimentos".into()],
            },
            pin_hash: default_pin_hash,
        },
    );

    // Link KuotaPay demo
    let lnk_id = random_id("lnk", 6);
    let lf = compute_fees(15000, DEFAULT_FEE_BPS);
    store.payment_links.insert(
        lnk_id.clone(),
        PaymentLinkRecord {
            id: lnk_id.clone(),
            merchant_id: m1_id.clone(),
            payment_code: "360P-884192".into(),
            amount_cents: 15000,
            fee_base_cents: lf.base_cents,
            fee_igv_cents: lf.igv_cents,
            fee_total_cents: lf.total_fee_cents,
            net_cents: lf.net_cents,
            concept: "Adelanto lote polos Pima".into(),
            customer_name: Some("Diego Salazar".into()),
            status: "ACTIVE".into(),
            checkout_url: format!("{}/pay/link/{lnk_id}", cfg.public_origin),
            boleta_number: None,
            created_at: now_iso.clone(),
            expires_at: (now + Duration::hours(24)).to_rfc3339(),
            paid_at: None,
        },
    );

    // Fase 2 Seed · KYC Didit inicial
    store.kyc_by_merchant.insert(
        m1_id.clone(),
        KycStatusRecord {
            merchant_id: m1_id.clone(),
            request_id: None,
            status: "NOT_STARTED".into(),
            provider: if cfg.didit_live() { "DIDIT" } else { "SANDBOX" }.into(),
            session_id: None,
            verification_url: None,
            url: None,
            decision_reason: None,
            verified_dni: None,
            verified_name: None,
            updated_at: now_iso.clone(),
        },
    );

    // Fase 2 Seed · Configuración Agente WhatsApp Rocki IA
    store.agent_configs.insert(
        m1_id.clone(),
        AgentConfigRecord {
            merchant_id: m1_id.clone(),
            enabled: true,
            bot_name: "Rocki".into(),
            phone_number_id: cfg.whatsapp_phone_number_id.clone(),
            meta_connected: cfg.whatsapp_live(),
            business_hours: "09:00-21:00".into(),
            ai_disclosure_enabled: true,
            personal_shield_enabled: true,
            auto_reconcile_vouchers: true,
            updated_at: now_iso.clone(),
        },
    );

    // Fase 2 Seed · Grafo GS1 GTIN Perú (prefijo 775, Mod-10 verificados)
    let seed_gtins = vec![
        GtinKnowledgeRecord {
            gtin: "7750182002455".into(),
            gtin14: "07750182002455".into(),
            gs1_origin: "Perú (GS1 775)".into(),
            canonical_name: "Leche Evaporada Gloria Azul 400 g".into(),
            brand: Some("Gloria".into()),
            presentation: Some("400 g".into()),
            category: "Abarrotes y Lácteos".into(),
            unit: "lata".into(),
            description: "Leche evaporada entera lata azul 400 g (Estándar GS1 Perú 775).".into(),
            median_price_cents: 450,
            sample_count: 184,
            source: "KUOTA_GS1_GRAPH".into(),
        },
        GtinKnowledgeRecord {
            gtin: "7750182001052".into(),
            gtin14: "07750182001052".into(),
            gs1_origin: "Perú (GS1 775)".into(),
            canonical_name: "Inca Kola Sabor Original 500 ml".into(),
            brand: Some("Inca Kola".into()),
            presentation: Some("500 ml".into()),
            category: "Bebidas".into(),
            unit: "botella".into(),
            description: "Gaseosa Inca Kola botella PET personal 500 ml.".into(),
            median_price_cents: 350,
            sample_count: 312,
            source: "KUOTA_GS1_GRAPH".into(),
        },
        GtinKnowledgeRecord {
            gtin: "7750885001205".into(),
            gtin14: "07750885001205".into(),
            gs1_origin: "Perú (GS1 775)".into(),
            canonical_name: "Café Instantáneo Altomayo Gourmet 200 g".into(),
            brand: Some("Altomayo".into()),
            presentation: Some("200 g".into()),
            category: "Café y Alimentos".into(),
            unit: "frasco".into(),
            description: "Café liofilizado gourmet peruano frasco de 200 g.".into(),
            median_price_cents: 2690,
            sample_count: 79,
            source: "KUOTA_GS1_GRAPH".into(),
        },
    ];
    for g in seed_gtins {
        store.gtin_graph.insert(g.gtin.clone(), g);
    }

    // Fase 2 Seed · Conciliación Bancaria (1 voucher auto-conciliado con sale_seed_01)
    let seed_fp = sha256_hex(b"v1|YAPE|12900|482|carlos mendoza");
    store.vouchers.push(VoucherRecord {
        id: "vch_seed_01".into(),
        merchant_id: m1_id.clone(),
        source: "WHATSAPP".into(),
        channel: "YAPE".into(),
        amount_cents: 12900,
        operation_ref: Some("SEG-482".into()),
        security_code: Some("482".into()),
        payer_name: Some("Carlos Mendoza".into()),
        customer_phone: Some("987111222".into()),
        order_id: None,
        raw_text: "Envío voucher Yape S/ 129.00 · Cód. seguridad: 482 · Pagador: Carlos Mendoza".into(),
        voucher_fingerprint: seed_fp,
        status: "RECONCILED".into(),
        confidence_score: 100,
        match_reason: Some("EXACT_AMOUNT+EXACT_OP_REF+EXACT_SECURITY_CODE+SAME_CHANNEL+PAYER_MATCH".into()),
        matched_entry_id: None,
        matched_sale_id: Some("sale_seed_01".into()),
        reconciled_at: Some((now - Duration::minutes(40)).to_rfc3339()),
        rejected_reason: None,
        created_at: (now - Duration::minutes(41)).to_rfc3339(),
    });

    // Seed Kuota Studio themes & Kuota Growth campaigns
    store.studio_themes.insert(
        m1_id.clone(),
        StoreStudioTheme {
            merchant_id: m1_id.clone(),
            slug: "moda-gamarra".into(),
            display_name: "Moda Gamarra Studio".into(),
            tagline: "Algodón Pima peruano directo de taller · Boleta SUNAT al instante".into(),
            primary_hex: "#1A3BB0".into(),
            accent_hex: "#0B2545".into(),
            whatsapp_number: "51999111222".into(),
            pickup_address: "Galería Guizado, Jr. Gamarra 742, La Victoria".into(),
            delivery_enabled: true,
            delivery_fee_cents: 1200,
            auto_sunat_boleta: true,
            published: true,
            updated_at: now_iso.clone(),
        },
    );

    store.growth_campaigns = vec![
        GrowthCampaignRecord {
            id: "cmp_gam_01".into(),
            code: "GAMARRA1G".into(),
            name: "Lanzamiento Gamarra Científica Founders".into(),
            channel: "CAMPO_GAMARRA".into(),
            incentive: "Primer mes Plan Basic S/ 0 + Validador Yape gratis".into(),
            redemptions: 42,
            target_signups: 100,
            active: true,
            created_at: (now - Duration::days(3)).to_rfc3339(),
        },
        GrowthCampaignRecord {
            id: "cmp_ref_02".into(),
            code: "KUOTAPAY1".into(),
            name: "Migración desde POS 3.45% a KuotaPay 1%".into(),
            channel: "LINKEDIN_TIKTOK".into(),
            incentive: "Bono S/ 30 en comisiones KuotaPay al completar 5 cobros".into(),
            redemptions: 19,
            target_signups: 80,
            active: true,
            created_at: (now - Duration::days(1)).to_rfc3339(),
        },
    ];

    // Seed Ecosistema Completo Rust: Growth Leads, Contenido, CX VoIP y Archify
    store.growth_leads = vec![
        GrowthLeadRecord {
            id: "lead_gam_01".into(),
            business_name: "Confecciones Textiles San Pedro".into(),
            owner_name: "Miriam Salazar".into(),
            phone: "987441122".into(),
            district: "La Victoria · Gamarra".into(),
            category: "Moda y Confección".into(),
            weekly_volume_cents: 1_850_000,
            stage: "DEMO".into(),
            assigned_to: "Josué Lovatón".into(),
            notes: "Interesada en reemplazar POS 3.45% por KuotaPay 1% + validador Yape.".into(),
            created_at: (now - Duration::hours(18)).to_rfc3339(),
        },
        GrowthLeadRecord {
            id: "lead_sur_02".into(),
            business_name: "Importaciones Tech Polvos Azules".into(),
            owner_name: "Renzo Huerta".into(),
            phone: "984220011".into(),
            district: "La Victoria".into(),
            category: "Electrónica".into(),
            weekly_volume_cents: 2_600_000,
            stage: "CONTACTED".into(),
            assigned_to: "José Gonzales".into(),
            notes: "Quiere catálogo en Kuota Commerce + Kuota Lens GS1 para 400 SKUs.".into(),
            created_at: (now - Duration::hours(6)).to_rfc3339(),
        },
        GrowthLeadRecord {
            id: "lead_mir_03".into(),
            business_name: "Panadería Artesanal El Molino".into(),
            owner_name: "Andrea Campos".into(),
            phone: "991334455".into(),
            district: "Miraflores".into(),
            category: "Alimentos y Café".into(),
            weekly_volume_cents: 980_000,
            stage: "ACTIVE".into(),
            assigned_to: "Rolando Quiroz".into(),
            notes: "Activa en Plan Pro con Rocki IA en WhatsApp y boletas automáticas.".into(),
            created_at: (now - Duration::days(2)).to_rfc3339(),
        },
    ];

    store.content_posts = vec![
        ContentPostRecord {
            id: "post_seed_01".into(),
            title: "2do Puesto Científica Founders 1G + S/ 3,000 capital semilla".into(),
            channel: "LINKEDIN".into(),
            status: "PUBLISHED".into(),
            hook: "Una MYPE en Gamarra pierde hasta 3.45% + IGV en cada cobro tradicional.".into(),
            body: "Kuota convierte tus ventas por Yape y Plin en historial verificable, cobra con KuotaPay al 1% + IGV y conecta tu catálogo a agentes de IA.".into(),
            cta: "Prueba Kuota gratis en kuota.pro".into(),
            hashtags: vec!["#Kuota".into(), "#FintechPeru".into(), "#Gamarra".into(), "#AgenticCommerce".into()],
            author: "José Gonzales".into(),
            scheduled_for: None,
            updated_at: (now - Duration::hours(12)).to_rfc3339(),
        },
        ContentPostRecord {
            id: "post_seed_02".into(),
            title: "Demo en vivo: Validador Yape antifraude + voz en mostrador".into(),
            channel: "TIKTOK".into(),
            status: "SCHEDULED".into(),
            hook: "¿Te mostraron una captura falsa de Yape en tu tienda?".into(),
            body: "Con el motor nativo en Rust de Kuota Android, validas el pago real en milisegundos, anuncias el monto por voz y bloqueas envíos salientes o promos.".into(),
            cta: "Descarga Kuota en Play Store".into(),
            hashtags: vec!["#Yape".into(), "#Plin".into(), "#EmprendedoresPeru".into()],
            author: "Josué Lovatón".into(),
            scheduled_for: Some((now + Duration::hours(20)).to_rfc3339()),
            updated_at: now_iso.clone(),
        },
    ];

    store.cx_calls = vec![
        CxCallRecord {
            id: "call_seed_01".into(),
            caller_phone: "+51999111222".into(),
            caller_name: "Moda Gamarra Studio".into(),
            merchant_id: Some(m1_id.clone()),
            queue: "SOPORTE".into(),
            channel: "LIVEKIT_WEBRTC".into(),
            status: "ACTIVE_AI".into(),
            handled_by: "Rocki Voice AI".into(),
            wait_seconds: 3,
            duration_seconds: 64,
            room_name: "kuota-cx-gamarra-01".into(),
            transcript: vec![
                "Cliente: Hola, quiero activar boleta automática con Nubefact.".into(),
                "Rocki Voice AI: Hola, soy Rocki, asistente virtual de IA de Kuota CX. Ya verifiqué tu RUC 20131312955; solo pega tu token OSE en la pestaña SUNAT y lo ciframos con AES-256-GCM.".into(),
            ],
            created_at: (now - Duration::minutes(4)).to_rfc3339(),
        },
        CxCallRecord {
            id: "call_seed_02".into(),
            caller_phone: "+51987554433".into(),
            caller_name: "Distribuidora Norte".into(),
            merchant_id: None,
            queue: "VENTAS".into(),
            channel: "SIP_ASTERISK".into(),
            status: "QUEUED".into(),
            handled_by: "Cola Prioritaria Lima".into(),
            wait_seconds: 12,
            duration_seconds: 0,
            room_name: "kuota-cx-ventas-02".into(),
            transcript: vec![
                "IVR: Llamada entrante derivada desde Asterisk SIP Trunk a cola VENTAS.".into(),
            ],
            created_at: (now - Duration::minutes(1)).to_rfc3339(),
        },
    ];

    store.archify_audits = vec![ArchifyAuditReport {
        id: "aud_kuota_rs_01".into(),
        target: "kuota-rs (Monorepo Full-Stack Rust v5.23.0)".into(),
        overall_score: 97,
        security_score: 98,
        architecture_score: 97,
        performance_score: 99,
        compliance_score: 94,
        rust_unsafe_free: true,
        findings: vec![
            ArchifyFinding {
                id: "ARC-01".into(),
                severity: "INFO".into(),
                category: "Memoria & Seguridad".into(),
                title: "#![forbid(unsafe_code)] activo en kuota-core, kuota-crypto, kuota-server y kuota-web".into(),
                recommendation: "Mantener el límite FFI exclusivamente dentro de kuota-android-jni.".into(),
                passed: true,
            },
            ArchifyFinding {
                id: "ARC-02".into(),
                severity: "INFO".into(),
                category: "Criptografía".into(),
                title: "Paridad byte a byte Node↔Rust en AES-256-GCM v1 y scrypt(N=16384,r=8,p=1)".into(),
                recommendation: "Rotar KUOTA_SESSION_SECRET y KUOTA_PIN_PEPPER en producción vía Railway Secrets.".into(),
                passed: true,
            },
            ArchifyFinding {
                id: "ARC-03".into(),
                severity: "INFO".into(),
                category: "Concurrencia 10K+".into(),
                title: "SSE con tokio::sync::broadcast (0 threads por conexión) + ETag/304".into(),
                recommendation: "Activar múltiples réplicas en Railway cuando se superen 10,000 conexiones SSE simultáneas.".into(),
                passed: true,
            },
            ArchifyFinding {
                id: "ARC-04".into(),
                severity: "LOW".into(),
                category: "Cumplimiento Ley 29733".into(),
                title: "Divulgación IA Rocki, Libro de Reclamaciones Virtual y minimización KYC Didit activos".into(),
                recommendation: "Completar inscripción del banco de datos en el RNPDP del MINJUSDH.".into(),
                passed: true,
            },
        ],
        created_at: now_iso.clone(),
    }];

    store.audit_chain.append(
        &cfg.audit_secret,
        "SYSTEM",
        "kuota-rust",
        "SERVER_BOOT_SEED",
        "kuota-rs",
        now_iso,
    );
}
