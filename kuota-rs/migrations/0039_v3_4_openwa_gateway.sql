-- Migración 0039 · Kuota App v3.4:
--   Integración nativa con OpenWA (Open Source WhatsApp API Gateway · rmyndharis/OpenWA):
--   sesiones multi-comercio con QR real de WhatsApp o código de vinculación de 8 caracteres
--   (sin Meta for Developers), webhooks firmados (X-OpenWA-Signature) y menú interactivo numerado.

ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS wa_provider TEXT NOT NULL DEFAULT 'OPENWA';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_base_url TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_api_key_enc TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_session_id TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_session_name TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_status TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_phone TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_push_name TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_webhook_id TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS openwa_connected_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_configs_openwa_session_id
  ON public.agent_configs(openwa_session_id) WHERE openwa_session_id IS NOT NULL;

ALTER TABLE public.agent_conversations ADD COLUMN IF NOT EXISTS last_options_json TEXT;
