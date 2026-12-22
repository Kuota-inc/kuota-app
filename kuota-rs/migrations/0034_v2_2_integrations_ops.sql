-- Migración 0034 · Kuota App v2.2:
--   - Espera de seguridad 24h en cambio de cuenta de abono formal (APK-048)
--   - Metadatos OSE/PSE SUNAT en boletas electrónicas (APK-027 / V2-014)
--   - Plazo de respuesta en disputas (APK-021)
--   - Referencia de pasarela recurrente en suscripciones (V2-009 / APK-026)
--   - Estados de payout incluyendo REJECTED/RETURNED (APK-028)

ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS pending_settlement_json TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS pending_settlement_effective_at TEXT;

ALTER TABLE public.electronic_receipts ADD COLUMN IF NOT EXISTS sunat_hash TEXT;
ALTER TABLE public.electronic_receipts ADD COLUMN IF NOT EXISTS pdf_url TEXT;
ALTER TABLE public.electronic_receipts ADD COLUMN IF NOT EXISTS xml_url TEXT;
ALTER TABLE public.electronic_receipts ADD COLUMN IF NOT EXISTS ose_provider TEXT;
ALTER TABLE public.electronic_receipts ADD COLUMN IF NOT EXISTS sunat_accepted BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.payment_disputes ADD COLUMN IF NOT EXISTS response_due_at TEXT;

ALTER TABLE public.merchant_subscriptions ADD COLUMN IF NOT EXISTS billing_provider TEXT;
ALTER TABLE public.merchant_subscriptions ADD COLUMN IF NOT EXISTS external_subscription_id TEXT;

CREATE TABLE IF NOT EXISTS public.payout_events (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  link_id TEXT,
  sale_id TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status TEXT NOT NULL CHECK (status IN ('SCHEDULED', 'SETTLED', 'REJECTED', 'RETURNED')),
  reason TEXT,
  destination_masked TEXT,
  occurred_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_payout_events_merchant ON public.payout_events(merchant_id, occurred_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.payout_events TO kuota_core_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON public.payout_events TO kuota_payments_rw;
  END IF;
END $$;
