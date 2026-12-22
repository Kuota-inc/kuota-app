-- Migración 0036 · Kuota App v3 (Fases 3 y 4):
--   Fase 3: Tienda Agentic Commerce (merchant_stores, store_orders) +
--           Comprador activo (buyer_wallets, buyer_wallet_txns, buyer_agent_settings, buyer_agent_orders)
--   Fase 4: Cashback 2.5% (merchant_cashback_wallets, cashback_ledger) +
--           Red de proveedores unificada (network_suppliers) +
--           BNPL diario 0% con escala de días de gracia (bnpl_orders)

-- ── FASE 3 · Tienda Agentic Commerce ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.merchant_stores (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  tagline TEXT,
  whatsapp_phone TEXT,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  accept_ai_agents BOOLEAN NOT NULL DEFAULT TRUE,
  theme_color TEXT NOT NULL DEFAULT '#1a3bb0',
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_merchant_stores_active ON public.merchant_stores(active, accept_ai_agents);

CREATE TABLE IF NOT EXISTS public.store_orders (
  id TEXT PRIMARY KEY,
  store_slug TEXT NOT NULL,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  buyer_id TEXT REFERENCES public.buyer_profiles(id) ON DELETE SET NULL,
  buyer_name TEXT,
  buyer_phone TEXT,
  channel TEXT NOT NULL DEFAULT 'WEB_STORE' CHECK (channel IN ('WEB_STORE', 'BUYER_AGENT', 'WHATSAPP_CATALOG')),
  items_json TEXT NOT NULL,
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('KUOTA_BALANCE', 'KUOTA_PAYMENTS', 'YAPE_PLIN')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FULFILLED', 'CANCELLED')),
  sale_id TEXT,
  boleta_number TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_store_orders_merchant ON public.store_orders(merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_orders_buyer ON public.store_orders(buyer_id, created_at DESC);

-- ── FASE 3 · Comprador: Saldo Prepagado (circuito cerrado, sin retiro) + Agente de Compras ──
CREATE TABLE IF NOT EXISTS public.buyer_wallets (
  buyer_id TEXT PRIMARY KEY REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  total_recharged_cents INTEGER NOT NULL DEFAULT 0,
  total_spent_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

CREATE TABLE IF NOT EXISTS public.buyer_wallet_txns (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('TOPUP', 'PURCHASE', 'REFUND')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  reference_id TEXT,
  description TEXT,
  mode TEXT NOT NULL DEFAULT 'SIMULATED_SANDBOX',
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_buyer_wallet_txns_buyer ON public.buyer_wallet_txns(buyer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.buyer_agent_settings (
  buyer_id TEXT PRIMARY KEY REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  max_per_order_cents INTEGER NOT NULL DEFAULT 20000 CHECK (max_per_order_cents >= 1000),
  require_confirmation_over_cents INTEGER NOT NULL DEFAULT 5000 CHECK (require_confirmation_over_cents >= 0),
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

CREATE TABLE IF NOT EXISTS public.buyer_agent_orders (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  matched_merchant_id TEXT REFERENCES public.merchant_profiles(id) ON DELETE SET NULL,
  matched_merchant_name TEXT,
  matched_store_slug TEXT,
  matched_product_id TEXT,
  matched_product_name TEXT,
  matched_price_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'AWAITING_CONFIRMATION' CHECK (status IN ('QUOTED', 'AWAITING_CONFIRMATION', 'PAID', 'CANCELLED')),
  store_order_id TEXT,
  agent_reasoning TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_buyer_agent_orders_buyer ON public.buyer_agent_orders(buyer_id, created_at DESC);

-- ── FASE 4 · Cashback 2.5% (diferencia 3.5% mercado vs 1% Kuota Payments) ────
CREATE TABLE IF NOT EXISTS public.merchant_cashback_wallets (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  total_earned_cents INTEGER NOT NULL DEFAULT 0,
  total_spent_network_cents INTEGER NOT NULL DEFAULT 0,
  total_withdrawn_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

CREATE TABLE IF NOT EXISTS public.cashback_ledger (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('EARNED', 'SPENT_NETWORK', 'WITHDRAWN')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  discount_bonus_cents INTEGER NOT NULL DEFAULT 0,
  ref_id TEXT,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_cashback_ledger_merchant ON public.cashback_ledger(merchant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cashback_earned_ref ON public.cashback_ledger(merchant_id, ref_id) WHERE kind = 'EARNED' AND ref_id IS NOT NULL;

-- ── FASE 4 · Red de Proveedores Unificada (cualquier comercio puede ser proveedor) ──
CREATE TABLE IF NOT EXISTS public.network_suppliers (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  wholesale_category TEXT NOT NULL DEFAULT 'GENERAL',
  min_order_cents INTEGER NOT NULL DEFAULT 10000 CHECK (min_order_cents >= 1000),
  network_discount_pct INTEGER NOT NULL DEFAULT 5 CHECK (network_discount_pct >= 0 AND network_discount_pct <= 30),
  accepts_bnpl BOOLEAN NOT NULL DEFAULT TRUE,
  accepts_cashback BOOLEAN NOT NULL DEFAULT TRUE,
  accepts_credit BOOLEAN NOT NULL DEFAULT TRUE,
  delivery_zones TEXT,
  whatsapp_orders TEXT,
  total_network_sales_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

-- ── FASE 4 · BNPL Diario 0% con escala de días de gracia (1 -> 2 -> 3 -> 7 días) ──
CREATE TABLE IF NOT EXISTS public.bnpl_orders (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL,
  supplier_name TEXT NOT NULL,
  description TEXT NOT NULL,
  principal_cents INTEGER NOT NULL CHECK (principal_cents > 0),
  cashback_applied_cents INTEGER NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  financed_cents INTEGER NOT NULL CHECK (financed_cents >= 0),
  grace_days INTEGER NOT NULL DEFAULT 1,
  interest_rate_bps INTEGER NOT NULL DEFAULT 0,
  interest_cents INTEGER NOT NULL DEFAULT 0,
  total_due_cents INTEGER NOT NULL CHECK (total_due_cents >= 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE_GRACE' CHECK (status IN ('ACTIVE_GRACE', 'CONVERTED_CREDIT', 'PAID', 'CANCELLED')),
  due_grace_at TEXT NOT NULL,
  due_credit_at TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_bnpl_orders_merchant ON public.bnpl_orders(merchant_id, created_at DESC);

-- ── Permisos de roles Postgres (respetando aislamiento core vs payments) ─────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.merchant_stores,
      public.store_orders,
      public.buyer_wallets,
      public.buyer_wallet_txns,
      public.buyer_agent_settings,
      public.buyer_agent_orders,
      public.merchant_cashback_wallets,
      public.cashback_ledger,
      public.network_suppliers,
      public.bnpl_orders
    TO kuota_core_rw;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON
      public.merchant_cashback_wallets,
      public.cashback_ledger,
      public.store_orders
    TO kuota_payments_rw;
  END IF;
END $$;
