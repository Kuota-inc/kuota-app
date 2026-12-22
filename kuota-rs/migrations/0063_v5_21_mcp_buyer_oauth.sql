-- Kuota v5.21 · OAuth 2.1 Dual (Comprador kbm_ + Comercio kmc_) & Deduplicación Agéntica MCP
-- Permite que /mcp/buyer y /oauth/authorize autentiquen compradores (buyer_profiles) con PIN + límites de gasto
-- además de comercios (merchant_profiles), y soporta rotación/revocación de refresh_token para ambos perfiles.

ALTER TABLE public.mcp_oauth_codes
  ALTER COLUMN merchant_id DROP NOT NULL;

ALTER TABLE public.mcp_oauth_codes
  ADD COLUMN IF NOT EXISTS buyer_id TEXT REFERENCES public.buyer_profiles(id),
  ADD COLUMN IF NOT EXISTS actor_role TEXT NOT NULL DEFAULT 'MERCHANT';

ALTER TABLE public.mcp_oauth_refresh_tokens
  ALTER COLUMN merchant_id DROP NOT NULL;

ALTER TABLE public.mcp_oauth_refresh_tokens
  ADD COLUMN IF NOT EXISTS buyer_id TEXT REFERENCES public.buyer_profiles(id),
  ADD COLUMN IF NOT EXISTS buyer_connector_id TEXT REFERENCES public.buyer_mcp_connectors(id),
  ADD COLUMN IF NOT EXISTS actor_role TEXT NOT NULL DEFAULT 'MERCHANT';

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_refresh_buyer
  ON public.mcp_oauth_refresh_tokens (buyer_id, revoked_at)
  WHERE buyer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_orders_agent_intent_dedup
  ON public.store_orders (agent_id, order_intent_hash, created_at DESC)
  WHERE agent_id IS NOT NULL AND order_intent_hash IS NOT NULL;
