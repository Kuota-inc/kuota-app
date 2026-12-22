-- Kuota v5.0 · Infraestructura Agentic Commerce completa:
--   1) Grafo con estado multi-comercio (agent_checkout_sessions)
--   2) Conectores personales BYO-Agent MCP para compradores (buyer_mcp_connectors)
--   3) Mandatos delegados de pago firmados criptográficamente tipo AP2 (buyer_payment_mandates)
--   4) Aprobación de pedidos por WhatsApp ("Naked Commerce") y leads de /agentic (agentic_merchant_leads)

ALTER TABLE public.merchant_stores ADD COLUMN IF NOT EXISTS merchant_wa_approval_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.store_orders ADD COLUMN IF NOT EXISTS wa_approval_notified_at TEXT;

CREATE TABLE IF NOT EXISTS public.agent_checkout_sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  buyer_id TEXT,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  store_slug TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'MCP',
  status TEXT NOT NULL DEFAULT 'OPEN',
  items_json TEXT NOT NULL DEFAULT '[]',
  delivery_type TEXT NOT NULL DEFAULT 'LOCAL',
  delivery_district TEXT,
  delivery_address TEXT,
  buyer_name TEXT,
  buyer_phone TEXT,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  quote_id TEXT,
  order_id TEXT,
  mandate_id TEXT,
  payment_proof_ref TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_checkout_agent ON public.agent_checkout_sessions (agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_checkout_buyer ON public.agent_checkout_sessions (buyer_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_checkout_merchant ON public.agent_checkout_sessions (merchant_id, status);

CREATE TABLE IF NOT EXISTS public.buyer_mcp_connectors (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id),
  client_name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  token_prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["discover","quote","checkout","mandate_pay"]',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_buyer_mcp_buyer ON public.buyer_mcp_connectors (buyer_id, status);

CREATE TABLE IF NOT EXISTS public.buyer_payment_mandates (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id),
  connector_id TEXT REFERENCES public.buyer_mcp_connectors(id),
  label TEXT NOT NULL,
  max_per_order_cents INTEGER NOT NULL,
  monthly_limit_cents INTEGER NOT NULL,
  spent_this_month_cents INTEGER NOT NULL DEFAULT 0,
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',
  allowed_merchants_json TEXT NOT NULL DEFAULT '[]',
  payment_rail TEXT NOT NULL DEFAULT 'KUOTA_BALANCE',
  payload_canonical TEXT NOT NULL,
  signature_hmac TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_buyer_mandates_buyer ON public.buyer_payment_mandates (buyer_id, status);

CREATE TABLE IF NOT EXISTS public.agentic_merchant_leads (
  id TEXT PRIMARY KEY,
  business_name TEXT NOT NULL,
  vertical TEXT NOT NULL,
  whatsapp_phone TEXT NOT NULL,
  city TEXT,
  catalog_channel TEXT NOT NULL DEFAULT 'WHATSAPP',
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'NEW',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agentic_leads_created ON public.agentic_merchant_leads (created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_checkout_sessions TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.buyer_mcp_connectors TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.buyer_payment_mandates TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agentic_merchant_leads TO kuota_core_rw;
