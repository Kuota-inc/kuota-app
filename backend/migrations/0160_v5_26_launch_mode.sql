-- 0160 · Kuota Modo Lanzamiento (12 comercios reales):
--   1. Frente 2: otp_send_log (topes 60 s / 5 h / 10 d / global diario + presupuesto SMS diario).
--   2. Frente 3: identity_level (0, 1, 2) en merchant_profiles y provider_profiles con backfill desde kyc_status.
--   3. Frente 4: usage_counters (WHATSAPP, GEMINI, DIDIT, SMS) por comercio y día + alerta al 80 %.
--   4. Frente 5: marca explícita is_internal en electronic_receipts para comprobantes sin Nubefact/OSE.

-- 1. Bitácora de envíos OTP (Frente 2)
CREATE TABLE IF NOT EXISTS public.otp_send_log (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  ip TEXT,
  purpose TEXT NOT NULL DEFAULT 'GENERAL',
  provider TEXT NOT NULL,
  delivered BOOLEAN NOT NULL DEFAULT FALSE,
  simulated BOOLEAN NOT NULL DEFAULT FALSE,
  error_code TEXT,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);

CREATE INDEX IF NOT EXISTS idx_otp_send_log_phone_created
  ON public.otp_send_log (phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_send_log_created
  ON public.otp_send_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_otp_send_log_provider_created
  ON public.otp_send_log (provider, created_at DESC);

-- 2. Identidad en dos niveles (Frente 3: 0 = sin verificar, 1 = DNI+RENIEC+OCR+selfie+consent, 2 = Didit+RUC+abono)
ALTER TABLE public.merchant_profiles
  ADD COLUMN IF NOT EXISTS identity_level SMALLINT NOT NULL DEFAULT 0;

ALTER TABLE public.provider_profiles
  ADD COLUMN IF NOT EXISTS identity_level SMALLINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_merchant_identity_level') THEN
    ALTER TABLE public.merchant_profiles
      ADD CONSTRAINT chk_merchant_identity_level CHECK (identity_level IN (0, 1, 2));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_provider_identity_level') THEN
    ALTER TABLE public.provider_profiles
      ADD CONSTRAINT chk_provider_identity_level CHECK (identity_level IN (0, 1, 2));
  END IF;
END $$;

-- Backfill conservador: APPROVED -> 2, IN_PROGRESS/IN_REVIEW -> 1, resto -> 0.
UPDATE public.merchant_profiles
SET identity_level = CASE
  WHEN upper(coalesce(kyc_status, '')) IN ('APPROVED', 'VERIFIED') THEN 2
  WHEN upper(coalesce(kyc_status, '')) IN ('IN_PROGRESS', 'IN_REVIEW') THEN 1
  ELSE 0
END
WHERE identity_level = 0;

UPDATE public.provider_profiles
SET identity_level = CASE
  WHEN upper(coalesce(kyc_status, '')) IN ('APPROVED', 'VERIFIED') THEN 2
  WHEN upper(coalesce(kyc_status, '')) IN ('IN_PROGRESS', 'IN_REVIEW') THEN 1
  ELSE 0
END
WHERE identity_level = 0;

-- 3. Contadores diarios de gasto por servicio (Frente 4)
CREATE TABLE IF NOT EXISTS public.usage_counters (
  merchant_id TEXT NOT NULL,
  service TEXT NOT NULL CHECK (service IN ('WHATSAPP', 'GEMINI', 'DIDIT', 'SMS')),
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  alert_80_sent BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TEXT NOT NULL DEFAULT utc_now_text(),
  PRIMARY KEY (merchant_id, service, day)
);

CREATE INDEX IF NOT EXISTS idx_usage_counters_day_service
  ON public.usage_counters (day, service);

-- 4. Comprobantes internos cuando Nubefact/OSE no está configurado (Frente 5)
ALTER TABLE public.electronic_receipts
  ADD COLUMN IF NOT EXISTS is_internal BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE public.electronic_receipts
SET is_internal = TRUE
WHERE sunat_accepted = FALSE
  AND coalesce(ose_provider, '') IN ('', 'SANDBOX', 'COMPROBANTE_INTERNO');

CREATE OR REPLACE FUNCTION public.mark_internal_electronic_receipt()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.is_internal = FALSE
     AND NEW.sunat_accepted = FALSE
     AND (
       coalesce(NEW.ose_provider, '') IN ('', 'SANDBOX', 'COMPROBANTE_INTERNO')
       OR coalesce(NEW.provider_status, '') IN ('COMPROBANTE_INTERNO', 'SIMULADA_SANDBOX')
     ) THEN
    NEW.is_internal := TRUE;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_electronic_receipts_internal ON public.electronic_receipts;
CREATE TRIGGER trg_electronic_receipts_internal
BEFORE INSERT OR UPDATE ON public.electronic_receipts
FOR EACH ROW
EXECUTE FUNCTION public.mark_internal_electronic_receipt();

-- 5. Privilegios mínimos para roles de aislamiento (kuota_core_rw / kuota_payments_rw)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON public.otp_send_log TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE ON public.usage_counters TO kuota_core_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON public.usage_counters TO kuota_payments_rw;
    GRANT SELECT ON public.otp_send_log TO kuota_payments_rw;
  END IF;
END $$;
