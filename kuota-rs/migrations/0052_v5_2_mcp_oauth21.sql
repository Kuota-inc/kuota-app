-- Kuota v5.2 · Autenticación estándar OAuth 2.1 + PKCE + Dynamic Client Registration (RFC 9728 / 8414 / 7591)
-- para que Claude.ai, ChatGPT y clientes MCP remotos abran el login oficial de Kuota (Celular + PIN)
-- y permitan al comercio agregar/editar ítems y gestionar su Tienda Agéntica directamente desde su IA.

CREATE TABLE IF NOT EXISTS public.mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.mcp_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES public.mcp_oauth_clients(client_id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  resource TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_exp ON public.mcp_oauth_codes (expires_at);

CREATE TABLE IF NOT EXISTS public.mcp_oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES public.mcp_oauth_clients(client_id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  connector_id TEXT REFERENCES public.merchant_mcp_connectors(id),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_refresh_merchant ON public.mcp_oauth_refresh_tokens (merchant_id, revoked_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mcp_oauth_clients TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mcp_oauth_codes TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mcp_oauth_refresh_tokens TO kuota_core_rw;
