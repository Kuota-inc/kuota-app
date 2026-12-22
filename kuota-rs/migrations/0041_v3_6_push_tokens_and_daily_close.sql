-- Migración 0041 · Kuota App v3.6:
--   1. Registro de tokens push por dispositivo (FCM HTTP v1 / Web Push) para alertas con app cerrada.
--   2. Configuración y trazabilidad de Cierre de Caja Diario automático (hora Lima + WhatsApp).

CREATE TABLE IF NOT EXISTS public.device_push_tokens (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'android',
  token TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (merchant_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_device_push_tokens_merchant ON public.device_push_tokens(merchant_id, active);

CREATE TABLE IF NOT EXISTS public.daily_close_settings (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  close_hour INTEGER NOT NULL DEFAULT 21,
  send_whatsapp BOOLEAN NOT NULL DEFAULT TRUE,
  last_sent_date TEXT,
  updated_at TEXT NOT NULL
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.device_push_tokens TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.daily_close_settings TO kuota_core_rw;
  END IF;
END $$;
