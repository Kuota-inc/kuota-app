-- Kuota v5.3 · Alojamiento propio de fotos de producto (store_product_media) y bitácora de actividad MCP por comercio (merchant_mcp_activity)
-- Permite subir fotos directamente desde cualquier LLM (Claude, ChatGPT, Cursor) o Kuota Studio sin depender de URLs externas,
-- y auditar/revocar en tiempo real cada sesión OAuth 2.1 o token manual desde la app móvil y Studio.

CREATE TABLE IF NOT EXISTS public.store_product_media (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  token TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  image_b64 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_store_product_media_merchant ON public.store_product_media (merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.merchant_mcp_activity (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  connector_id TEXT REFERENCES public.merchant_mcp_connectors(id),
  client_name TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  summary TEXT NOT NULL,
  status_code INTEGER NOT NULL DEFAULT 200,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_merchant_mcp_activity_merchant ON public.merchant_mcp_activity (merchant_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.store_product_media TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.merchant_mcp_activity TO kuota_core_rw;
