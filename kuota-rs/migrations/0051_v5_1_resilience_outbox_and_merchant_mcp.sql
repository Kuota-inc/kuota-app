-- Kuota v5.1 · Escalabilidad horizontal, automatización resiliente y MCP de administración de comercios:
--   1) Cola transaccional durable (async_outbox_jobs) con reintentos exponenciales y DLQ
--   2) Idempotencia persistente de mutaciones MCP (mcp_tool_idempotency)
--   3) Conectores personales MCP de comercio (merchant_mcp_connectors, prefijo kmc_) para gestionar tienda y productos desde Claude/ChatGPT

CREATE TABLE IF NOT EXISTS public.async_outbox_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  merchant_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_run_at TEXT NOT NULL,
  locked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_due ON public.async_outbox_jobs (status, next_run_at ASC);
CREATE INDEX IF NOT EXISTS idx_outbox_merchant ON public.async_outbox_jobs (merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.mcp_tool_idempotency (
  agent_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, tool_name, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_mcp_idem_expires ON public.mcp_tool_idempotency (expires_at);

CREATE TABLE IF NOT EXISTS public.merchant_mcp_connectors (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  client_name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  token_prefix TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["store_read","store_write","catalog_write","orders_manage"]',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_merchant_mcp_merchant ON public.merchant_mcp_connectors (merchant_id, status);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.async_outbox_jobs TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mcp_tool_idempotency TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.merchant_mcp_connectors TO kuota_core_rw;
