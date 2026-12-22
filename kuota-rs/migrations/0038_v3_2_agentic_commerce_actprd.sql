-- Migración 0038 · Kuota Agentic Commerce (ACTPRD Fase 3a + 3b · Nov 30, 2026):
--   8 entidades oficiales del PRD + compatibilidad total con v3.0/v3.1:
--   1) stores (extensión de merchant_stores: logo, status DRAFT/LIVE/PAUSED, agents_mode, límites, políticas)
--   2) store_products (foto, descripción, variantes, categoría, stock con reserva/liberación, visible, agent_excluded)
--   3) delivery_methods (PICKUP, LOCAL por zonas, PROVINCE con tarifa y ETA)
--   4) orders (extensión de store_orders: 7 estados exactos, canal WEB/WHATSAPP/KUOTA_AGENT/EXTERNAL_AGENT, agent_id, delivery_code, valoración)
--   5) order_payments (cupón 360 Pay: payment_code, qr_payload, expires_at, tarifa S/ 3.82, conciliación y liquidación)
--   6) order_refunds (devoluciones/disputas: motivo, foto, constancia Yape/transferencia y nota de crédito)
--   7) buyer_budgets + buyer_agent_messages + buyer_agent_proposals (presupuesto autorizado sin custodia de dinero + aprendizaje borrable)
--   8) external_agents + agent_quotes (identificación UCP/MCP, rate limit, suspensión por abuso y cotizaciones con vencimiento)

-- ── 1) Extensión de merchant_profiles (alta como negocio en 360 Pay Partner API) ──
ALTER TABLE public.merchant_profiles
  ADD COLUMN IF NOT EXISTS pay360_business_id TEXT;

-- ── 2) Extensión de merchant_stores (entidad stores del ACTPRD) ──────────────
ALTER TABLE public.merchant_stores
  ADD COLUMN IF NOT EXISTS logo_url TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'DRAFT',
  ADD COLUMN IF NOT EXISTS agents_mode TEXT NOT NULL DEFAULT 'ALL',
  ADD COLUMN IF NOT EXISTS agent_max_order_cents INTEGER NOT NULL DEFAULT 200000,
  ADD COLUMN IF NOT EXISTS schedule_text TEXT NOT NULL DEFAULT 'Lunes a sábado 9:00 a.m. – 8:00 p.m.',
  ADD COLUMN IF NOT EXISTS return_policy_text TEXT NOT NULL DEFAULT 'Cambios y devoluciones dentro de los 7 días calendario presentando tu boleta y el producto en buen estado.',
  ADD COLUMN IF NOT EXISTS return_window_days INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN IF NOT EXISTS published_at TEXT;

UPDATE public.merchant_stores
SET status = CASE WHEN active = TRUE THEN 'LIVE' ELSE 'DRAFT' END,
    agents_mode = CASE WHEN accept_ai_agents = TRUE THEN 'ALL' ELSE 'NONE' END,
    published_at = COALESCE(published_at, CASE WHEN active = TRUE THEN updated_at ELSE NULL END)
WHERE status = 'DRAFT' AND (active = TRUE OR accept_ai_agents = FALSE);

ALTER TABLE public.merchant_stores DROP CONSTRAINT IF EXISTS merchant_stores_status_check;
ALTER TABLE public.merchant_stores
  ADD CONSTRAINT merchant_stores_status_check CHECK (status IN ('DRAFT', 'LIVE', 'PAUSED'));

ALTER TABLE public.merchant_stores DROP CONSTRAINT IF EXISTS merchant_stores_agents_mode_check;
ALTER TABLE public.merchant_stores
  ADD CONSTRAINT merchant_stores_agents_mode_check CHECK (agents_mode IN ('ALL', 'KUOTA_ONLY', 'NONE'));

-- ── 3) store_products (extensión de Mi catálogo V5 para tienda y agentes) ────
CREATE TABLE IF NOT EXISTS public.store_products (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  product_id TEXT UNIQUE NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  photos_json TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL DEFAULT 'General',
  variants_json TEXT NOT NULL DEFAULT '[]',
  stock INTEGER,
  reserved_stock INTEGER NOT NULL DEFAULT 0 CHECK (reserved_stock >= 0),
  visible BOOLEAN NOT NULL DEFAULT TRUE,
  agent_excluded BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_store_products_merchant ON public.store_products(merchant_id, visible);

-- ── 4) delivery_methods (T3: recojo, delivery propio por zonas, provincia) ───
CREATE TABLE IF NOT EXISTS public.delivery_methods (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('PICKUP', 'LOCAL', 'PROVINCE')),
  label TEXT NOT NULL,
  zones_json TEXT NOT NULL DEFAULT '[]',
  fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  eta_text TEXT NOT NULL DEFAULT 'Mismo día (2 a 4 h)',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_delivery_methods_merchant ON public.delivery_methods(merchant_id, active);

-- ── 5) Extensión de store_orders (7 estados exactos + delivery_code + canal) ─
ALTER TABLE public.store_orders DROP CONSTRAINT IF EXISTS store_orders_channel_check;
ALTER TABLE public.store_orders
  ADD CONSTRAINT store_orders_channel_check
  CHECK (channel IN ('WEB_STORE', 'BUYER_AGENT', 'WHATSAPP_CATALOG', 'WEB', 'WHATSAPP', 'KUOTA_AGENT', 'EXTERNAL_AGENT'));

ALTER TABLE public.store_orders DROP CONSTRAINT IF EXISTS store_orders_status_check;
ALTER TABLE public.store_orders
  ADD CONSTRAINT store_orders_status_check
  CHECK (status IN ('PENDING', 'PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'REJECTED', 'SHIPPED', 'DELIVERED', 'FULFILLED', 'CANCELLED', 'REFUNDED'));

ALTER TABLE public.store_orders DROP CONSTRAINT IF EXISTS store_orders_payment_method_check;
ALTER TABLE public.store_orders
  ADD CONSTRAINT store_orders_payment_method_check
  CHECK (payment_method IN ('KUOTA_BALANCE', 'KUOTA_PAYMENTS', 'YAPE_PLIN', 'PAY360_COUPON'));

ALTER TABLE public.store_orders
  ADD COLUMN IF NOT EXISTS agent_id TEXT,
  ADD COLUMN IF NOT EXISTS agent_name TEXT,
  ADD COLUMN IF NOT EXISTS subtotal_cents INTEGER,
  ADD COLUMN IF NOT EXISTS shipping_cents INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_type TEXT NOT NULL DEFAULT 'PICKUP',
  ADD COLUMN IF NOT EXISTS delivery_address TEXT,
  ADD COLUMN IF NOT EXISTS delivery_district TEXT,
  ADD COLUMN IF NOT EXISTS delivery_eta TEXT,
  ADD COLUMN IF NOT EXISTS delivery_code TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS accepted_at TEXT,
  ADD COLUMN IF NOT EXISTS shipped_at TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TEXT,
  ADD COLUMN IF NOT EXISTS expires_at TEXT,
  ADD COLUMN IF NOT EXISTS rating INTEGER,
  ADD COLUMN IF NOT EXISTS rating_comment TEXT,
  ADD COLUMN IF NOT EXISTS rated_at TEXT;

CREATE INDEX IF NOT EXISTS idx_store_orders_status ON public.store_orders(merchant_id, status, created_at DESC);

-- ── 6) order_payments (cupón 360 Pay por pedido · tarifa fija S/ 3.82) ───────
CREATE TABLE IF NOT EXISTS public.order_payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES public.store_orders(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT '360PAY',
  provider_ref TEXT,
  payment_code TEXT NOT NULL,
  qr_payload TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  pay360_fee_cents INTEGER NOT NULL DEFAULT 382,
  kuota_fee_cents INTEGER NOT NULL DEFAULT 500,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'AWAITING_PAYMENT'
    CHECK (status IN ('AWAITING_PAYMENT', 'PAID', 'EXPIRED', 'CANCELLED', 'SETTLED', 'REFUNDED')),
  paid_at TEXT,
  settlement_expected_at TEXT,
  settled_at TEXT,
  idempotency_key TEXT UNIQUE,
  mode TEXT NOT NULL DEFAULT 'SANDBOX',
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_payments_order ON public.order_payments(order_id);
CREATE INDEX IF NOT EXISTS idx_order_payments_code ON public.order_payments(payment_code);
CREATE INDEX IF NOT EXISTS idx_order_payments_provider_ref ON public.order_payments(provider_ref) WHERE provider_ref IS NOT NULL;

-- ── 7) order_refunds (O3 / B6: devoluciones, constancia Yape y nota de crédito) ──
CREATE TABLE IF NOT EXISTS public.order_refunds (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES public.store_orders(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  buyer_id TEXT REFERENCES public.buyer_profiles(id) ON DELETE SET NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT NOT NULL,
  evidence_photo_url TEXT,
  proof_ref TEXT,
  proof_channel TEXT,
  status TEXT NOT NULL DEFAULT 'REQUESTED'
    CHECK (status IN ('REQUESTED', 'APPROVED_AWAITING_PROOF', 'COMPLETED', 'REJECTED', 'DISPUTED')),
  merchant_response TEXT,
  credit_note_number TEXT,
  external_case_id TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_refunds_merchant ON public.order_refunds(merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_refunds_order ON public.order_refunds(order_id);

-- ── 8) buyer_budgets + chat + propuestas (B1–B9 · Cero custodia de dinero) ───
CREATE TABLE IF NOT EXISTS public.buyer_budgets (
  buyer_id TEXT PRIMARY KEY REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  monthly_cents INTEGER NOT NULL DEFAULT 60000 CHECK (monthly_cents >= 1000),
  per_order_max_cents INTEGER NOT NULL DEFAULT 20000 CHECK (per_order_max_cents >= 1000),
  category_caps_json TEXT NOT NULL DEFAULT '{}',
  auto_approve BOOLEAN NOT NULL DEFAULT FALSE,
  mandate_ref TEXT,
  learned_preferences_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

CREATE TABLE IF NOT EXISTS public.buyer_agent_messages (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('BUYER', 'AGENT', 'SYSTEM')),
  channel TEXT NOT NULL DEFAULT 'APP' CHECK (channel IN ('APP', 'VOICE', 'WHATSAPP')),
  body TEXT NOT NULL,
  proposal_group_id TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_buyer_agent_msgs_buyer ON public.buyer_agent_messages(buyer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.buyer_agent_proposals (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  store_slug TEXT NOT NULL,
  store_name TEXT NOT NULL,
  items_json TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  delivery_type TEXT NOT NULL DEFAULT 'LOCAL',
  eta_text TEXT NOT NULL DEFAULT 'Hoy (2-4 h)',
  reasoning TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED', 'CHOSEN', 'EXPIRED', 'DISMISSED')),
  order_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_buyer_proposals_buyer ON public.buyer_agent_proposals(buyer_id, created_at DESC);

-- ── 9) external_agents + agent_quotes (UCP y MCP · Capa 2) ──────────────────
CREATE TABLE IF NOT EXISTS public.external_agents (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'EXTERNAL' CHECK (type IN ('KUOTA', 'EXTERNAL')),
  name TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT 'external',
  protocol TEXT NOT NULL DEFAULT 'UCP' CHECK (protocol IN ('UCP', 'MCP', 'ACP')),
  credential_hash TEXT UNIQUE NOT NULL,
  rate_limit INTEGER NOT NULL DEFAULT 60,
  unpaid_strikes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS public.agent_quotes (
  id TEXT PRIMARY KEY,
  store_slug TEXT NOT NULL,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  agent_id TEXT,
  items_json TEXT NOT NULL,
  delivery_type TEXT NOT NULL DEFAULT 'PICKUP',
  district TEXT,
  subtotal_cents INTEGER NOT NULL,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  eta_text TEXT NOT NULL DEFAULT 'Mismo día',
  expires_at TEXT NOT NULL,
  used_order_id TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_agent_quotes_slug ON public.agent_quotes(store_slug, created_at DESC);

-- ── Permisos de roles Postgres (respetando aislamiento core vs payments) ─────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.store_products,
      public.delivery_methods,
      public.order_payments,
      public.order_refunds,
      public.buyer_budgets,
      public.buyer_agent_messages,
      public.buyer_agent_proposals,
      public.external_agents,
      public.agent_quotes
    TO kuota_core_rw;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON
      public.store_products,
      public.order_payments,
      public.order_refunds,
      public.store_orders
    TO kuota_payments_rw;
  END IF;
END $$;
