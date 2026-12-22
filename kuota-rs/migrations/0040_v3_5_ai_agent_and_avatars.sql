-- Migración 0040 · Kuota App v3.5:
--   1. Cerebro IA generativa del Agente WhatsApp + horarios (America/Lima) + escudo personales vs clientes
--      + pausa automática al responder el dueño desde su celular.
--   2. Fotos de perfil para Compradores (buyer_avatars) + soporte MIME (JPEG/PNG/WebP) para avatares.

-- 1. Configuración avanzada del Agente IA en WhatsApp
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS ai_provider TEXT NOT NULL DEFAULT 'AUTO';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS ai_model TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS ai_api_key_enc TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS business_instructions TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS auto_send_photos BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS business_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS business_hours_json TEXT;
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS after_hours_mode TEXT NOT NULL DEFAULT 'AWAY_MESSAGE';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS after_hours_message TEXT;

ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS contact_filter_mode TEXT NOT NULL DEFAULT 'COMMERCIAL_ONLY';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS excluded_phones_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS allowed_phones_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS commercial_keywords_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.agent_configs ADD COLUMN IF NOT EXISTS human_takeover_cooldown_min INTEGER NOT NULL DEFAULT 30;

-- Metadatos de conversación para pausa temporal del dueño, mensajes de ausencia y clasificación de contacto
ALTER TABLE public.agent_conversations ADD COLUMN IF NOT EXISTS owner_takeover_until TEXT;
ALTER TABLE public.agent_conversations ADD COLUMN IF NOT EXISTS last_owner_reply_at TEXT;
ALTER TABLE public.agent_conversations ADD COLUMN IF NOT EXISTS last_away_sent_at TEXT;
ALTER TABLE public.agent_conversations ADD COLUMN IF NOT EXISTS contact_type TEXT NOT NULL DEFAULT 'CUSTOMER';

-- 2. Soporte de MIME en avatares existentes + tabla de avatares para Compradores
ALTER TABLE public.merchant_avatars ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE public.provider_avatars ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';

CREATE TABLE IF NOT EXISTS public.buyer_avatars (
  buyer_id TEXT PRIMARY KEY REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  image_b64 TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_buyer_avatars_token ON public.buyer_avatars(token);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.buyer_avatars TO kuota_core_rw;
  END IF;
END $$;
