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

#[derive(Debug, Clone)]
pub struct MerchantEntity {
    pub summary: MerchantSummary,
    pub pin_hash: String,
    pub ose_provider: Option<String>,
    pub ose_api_url: Option<String>,
    pub ose_api_token_enc: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BuyerEntity {
    pub profile: BuyerProfile,
    pub pin_hash: String,
}

#[derive(Debug, Clone)]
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
    // Fase 2: KYC Didit/RENIEC + WhatsApp Cloud API + Kuota Lens GTIN + Conciliación Bancaria
    pub kyc_by_merchant: HashMap<String, KycStatusRecord>,
    pub kyc_webhook_events: HashSet<String>,
    pub reniec_cache: HashMap<String, DniLookupResult>,
    pub agent_configs: HashMap<String, AgentConfigRecord>,
    pub agent_meta_tokens_enc: HashMap<String, String>,
    pub agent_conversations: Vec<AgentConversationMessage>,
    pub whatsapp_seen_wamids: HashSet<String>,
    pub gtin_graph: HashMap<String, GtinKnowledgeRecord>,
    pub vouchers: Vec<VoucherRecord>,
    pub bank_entries: Vec<BankEntryRecord>,
    pub bank_dedupe_hashes: HashSet<String>,
}

pub struct AppState {
    pub config: AppConfig,
    pub pg_pool: Option<PgPool>,
    pub migrations_applied: usize,
    pub storage_mode: String,
    pub http: reqwest::Client,
    pub store: RwLock<MemoryStore>,
    pub sync_tx: broadcast::Sender<SyncEvent>,
    pub sync_version: AtomicU64,
    pub active_sse: AtomicUsize,
    pub rate_limits: RwLock<HashMap<String, (u32, Instant)>>,
    pub started_at: Instant,
}

impl AppState {
    pub async fn initialize(config: AppConfig) -> Self {
        let mut pg_pool = None;
        let mut migrations_applied = 0usize;
        let mut storage_mode = "IN_MEMORY_SANDBOX".to_string();

        if let Some(ref url) = config.database_url {
            match PgPoolOptions::new().max_connections(20).connect(url).await {
                Ok(pool) => {
                    tracing::info!("Conectado a PostgreSQL (pool 20 conexiones)");
                    match db::apply_migrations(&pool, &config.migrations_dir).await {
                        Ok(count) => migrations_applied = count,
                        Err(err) => tracing::warn!(error = %err, "Error aplicando migraciones SQLx"),
                    }
                    pg_pool = Some(pool);
                    storage_mode = "POSTGRESQL_POOL".to_string();
                }
                Err(err) => {
                    tracing::warn!(error = %err, "No se pudo conectar a DATABASE_URL; continuando en modo memoria local");
                }
            }
        }

        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .user_agent("KuotaRustServer/5.23.0")
            .build()
            .expect("reqwest client rustls");

        let (sync_tx, _) = broadcast::channel(4096);
        let mut store = MemoryStore::default();
        seed_demo_data(&mut store, &config);

        Self {
            config,
            pg_pool,
            migrations_applied,
            storage_mode,
            http,
            store: RwLock::new(store),
            sync_tx,
            sync_version: AtomicU64::new(1),
            active_sse: AtomicUsize::new(0),
            rate_limits: RwLock::new(HashMap::new()),
            started_at: Instant::now(),
        }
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
            status: "NOT_STARTED".into(),
            provider: if cfg.didit_live() { "DIDIT" } else { "SANDBOX" }.into(),
            session_id: None,
            verification_url: None,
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

    store.audit_chain.append(
        &cfg.audit_secret,
        "SYSTEM",
        "kuota-rust",
        "SERVER_BOOT_SEED",
        "kuota-rs",
        now_iso,
    );
}
