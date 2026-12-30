-- 0070 · Frente 2: Registro auditable de envíos OTP, topes por teléfono/globales y presupuesto diario SMS.
CREATE TABLE IF NOT EXISTS public.otp_send_log (
  id              TEXT PRIMARY KEY,
  phone           TEXT NOT NULL,
  ip              TEXT,
  purpose         TEXT NOT NULL,
  provider        TEXT NOT NULL,
  delivered       BOOLEAN NOT NULL DEFAULT FALSE,
  error_code      TEXT,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_send_log_phone_created
  ON public.otp_send_log (phone, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_otp_send_log_created
  ON public.otp_send_log (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_otp_send_log_provider_created
  ON public.otp_send_log (provider, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, DELETE ON public.otp_send_log TO kuota_core_rw;
  END IF;
END $$;
