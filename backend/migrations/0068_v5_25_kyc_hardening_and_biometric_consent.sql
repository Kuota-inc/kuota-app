-- 0066 · Endurecimiento KYC Didit v3, consentimiento biométrico diferenciado (Ley N.° 29733 art. 13.6)
-- y persistencia directa en PostgreSQL desde `kuota-server` (Opción C · cero imágenes ni plantillas biométricas).

ALTER TABLE public.legal_consents
  ADD COLUMN IF NOT EXISTS biometric_kyc_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS biometric_notice_version TEXT;

ALTER TABLE public.kyc_requests
  ADD COLUMN IF NOT EXISTS merchant_id TEXT;

CREATE INDEX IF NOT EXISTS idx_kyc_requests_merchant_id
  ON public.kyc_requests (merchant_id, updated_at DESC)
  WHERE merchant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kyc_requests_session_id
  ON public.kyc_requests (session_id)
  WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.didit_session_log (
  id           TEXT PRIMARY KEY,
  merchant_key TEXT NOT NULL,
  type         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (public.utc_now_text())
);

CREATE INDEX IF NOT EXISTS idx_public_didit_session_log_merchant
  ON public.didit_session_log (merchant_key, created_at);

CREATE INDEX IF NOT EXISTS idx_public_didit_session_log_global
  ON public.didit_session_log (created_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON public.kyc_requests TO kuota_core_rw;
    GRANT SELECT, INSERT ON public.kyc_webhook_events TO kuota_core_rw;
    GRANT SELECT, INSERT ON public.legal_consents TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE ON public.account_deletion_requests TO kuota_core_rw;
    GRANT SELECT, INSERT ON public.didit_session_log TO kuota_core_rw;
  END IF;
END $$;
