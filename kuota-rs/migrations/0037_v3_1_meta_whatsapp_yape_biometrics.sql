-- Migración 0037 · Kuota App v3.1:
--   Meta WhatsApp Business Cloud API multi-comercio (credenciales cifradas por comercio,
--   enrutamiento por phone_number_id, tracking de wamid y estados sent/delivered/read).

ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS meta_phone_number_id TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS meta_waba_id TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS meta_access_token_enc TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS meta_display_phone TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS meta_connected_at TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_configs_meta_phone_id
  ON public.agent_configs(meta_phone_number_id) WHERE meta_phone_number_id IS NOT NULL;

ALTER TABLE public.agent_messages ADD COLUMN IF NOT EXISTS wamid TEXT;
ALTER TABLE public.agent_messages ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'SENT';
ALTER TABLE public.agent_messages ADD COLUMN IF NOT EXISTS delivery_provider TEXT NOT NULL DEFAULT 'SANDBOX';

CREATE INDEX IF NOT EXISTS idx_agent_messages_wamid
  ON public.agent_messages(wamid) WHERE wamid IS NOT NULL;
