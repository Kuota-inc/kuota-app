-- Migración 0035 · Kuota App v2.3 (Endurecimiento de seguridad y multi-comercio):
--   - C3: Reemplaza UNIQUE global de electronic_receipts.number por unicidad por comercio (merchant_id, number) y (merchant_id, series, correlative)
--   - C5: Corrige permisos de roles Postgres (kuota_payments_rw SELECT en public.sales y public.merchant_avatars; kuota_core_rw en avatares; revoca buyer_profiles innecesario)
--   - H1: Idempotencia wamid para webhooks Meta WhatsApp Cloud API
--   - H3: Diferencia solicitudes ARCO in-app vs formulario web público (source)

ALTER TABLE public.electronic_receipts DROP CONSTRAINT IF EXISTS electronic_receipts_number_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_electronic_receipts_merchant_number ON public.electronic_receipts(merchant_id, number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_electronic_receipts_merchant_series_corr ON public.electronic_receipts(merchant_id, series, correlative);

ALTER TABLE public.account_deletion_requests ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'IN_APP';

CREATE TABLE IF NOT EXISTS public.whatsapp_webhook_events (
  wamid TEXT PRIMARY KEY,
  merchant_id TEXT,
  received_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_webhook_events TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_avatars TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.provider_avatars TO kuota_core_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, UPDATE ON public.sales TO kuota_payments_rw;
    GRANT SELECT ON public.merchant_avatars TO kuota_payments_rw;
    REVOKE SELECT ON public.buyer_profiles FROM kuota_payments_rw;
  END IF;
END $$;
