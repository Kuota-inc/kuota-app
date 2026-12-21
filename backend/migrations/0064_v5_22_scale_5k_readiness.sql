-- 0064 · Preparación de escala 5,000+ comercios (v5.22):
--   1) Caché persistente RENIEC (public.reniec_identity_cache) para ahorrar 50-80 % de consultas pagadas Decolecta en serverless.
--   2) Credenciales OSE/SUNAT multi-comercio (cifradas con AES-256-GCM) en public.merchant_profiles.
--   3) Índices compuestos críticos para cierre diario 9 PM, cola outbox, suscripciones y consultas de ventas.
--   4) Configuración segura de search_path por rol para compatibilidad total con PgBouncer Transaction Pooler (puerto 6543).

CREATE TABLE IF NOT EXISTS public.reniec_identity_cache (
  dni TEXT PRIMARY KEY,
  nombres TEXT NOT NULL,
  apellido_paterno TEXT NOT NULL DEFAULT '',
  apellido_materno TEXT NOT NULL DEFAULT '',
  full_name TEXT NOT NULL,
  verification_digit TEXT,
  source TEXT NOT NULL DEFAULT 'DECOLECTA',
  cached_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reniec_cache_expires
  ON public.reniec_identity_cache (expires_at);

ALTER TABLE public.merchant_profiles
  ADD COLUMN IF NOT EXISTS ose_provider TEXT,
  ADD COLUMN IF NOT EXISTS ose_api_url TEXT,
  ADD COLUMN IF NOT EXISTS ose_api_token_enc TEXT;

-- Índices compuestos para 5,000+ comercios sin full table scans en hora punta
CREATE INDEX IF NOT EXISTS idx_sales_merchant_status_occurred
  ON public.sales (merchant_id, status, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_outbox_status_next_run
  ON public.async_outbox_jobs (status, next_run_at);

CREATE INDEX IF NOT EXISTS idx_daily_close_due
  ON public.daily_close_settings (enabled, close_hour, last_sent_date);

CREATE INDEX IF NOT EXISTS idx_merchant_subs_merchant_status
  ON public.merchant_subscriptions (merchant_id, status);

-- Privilegio mínimo + search_path persistente a nivel de rol (requerido por PgBouncer transaction pooler)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.reniec_identity_cache TO kuota_core_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    BEGIN
      ALTER ROLE kuota_payments_rw SET search_path = payments, public;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END IF;
END $$;
