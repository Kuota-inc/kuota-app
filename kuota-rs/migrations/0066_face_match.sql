-- 0066 · Verificación facial KYC como segunda opinión (DeepFace / ONNX Runtime en contenedor aparte).
-- Postura de minimización (Ley N.° 29733 y D.S. N.° 016-2024-JUS):
--   - NUNCA se guardan imágenes del DNI, selfies, recortes faciales ni embeddings en claro.
--   - Solo se guarda la evidencia técnica reproducible de la decisión (distancia, umbrales,
--     modelo, detector, versión del servicio, coordenadas faciales y hashes SHA-256 no reversibles
--     para deduplicación/idempotencia de solicitudes).
--   - Aislamiento estricto: vive en `public` con privilegio mínimo para `kuota_core_rw`,
--     sin ningún permiso desde el rol de dinero (`kuota_payments_rw`).
--   - Las plantillas 1:N (`face_templates`) NO se crean en esta fase; quedan diferidas hasta
--     el lanzamiento de crédito (`aKuotas!`) y aprobación legal expresa.

CREATE TABLE IF NOT EXISTS public.face_verifications (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  kyc_request_id TEXT,
  merchant_id TEXT,
  reference_type TEXT NOT NULL DEFAULT 'DNI_CARD',
  mode TEXT NOT NULL DEFAULT 'shadow',
  decision TEXT NOT NULL,
  distance DOUBLE PRECISION,
  threshold_auto DOUBLE PRECISION NOT NULL,
  threshold_reject DOUBLE PRECISION NOT NULL,
  model TEXT NOT NULL,
  detector TEXT NOT NULL,
  metric TEXT NOT NULL DEFAULT 'cosine',
  service_version TEXT NOT NULL,
  anti_spoof_json TEXT,
  faces_json TEXT,
  doc_image_sha256 TEXT,
  selfie_image_sha256 TEXT,
  elapsed_ms INTEGER,
  error_code TEXT,
  ops_label TEXT,
  ops_reviewed_by TEXT,
  ops_reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);

CREATE INDEX IF NOT EXISTS idx_face_verifications_kyc
  ON public.face_verifications (kyc_request_id, created_at DESC)
  WHERE kyc_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_face_verifications_session
  ON public.face_verifications (session_id, created_at DESC)
  WHERE session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_face_verifications_merchant
  ON public.face_verifications (merchant_id, created_at DESC)
  WHERE merchant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_face_verifications_decision
  ON public.face_verifications (decision, created_at DESC);

-- Topes de uso por comercio (24 h) y globales (día UTC), análogo a didit_session_log.
CREATE TABLE IF NOT EXISTS public.face_usage_log (
  id TEXT PRIMARY KEY,
  merchant_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);

CREATE INDEX IF NOT EXISTS idx_face_usage_log_merchant
  ON public.face_usage_log (merchant_key, created_at);

CREATE INDEX IF NOT EXISTS idx_face_usage_log_global
  ON public.face_usage_log (created_at);

-- Consentimiento biométrico facial separado del consentimiento general (Ley 29733 art. 13.5-6 / D.S. 016-2024-JUS art. 8-9).
ALTER TABLE public.legal_consents
  ADD COLUMN IF NOT EXISTS biometric_face_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS biometric_consent_version TEXT,
  ADD COLUMN IF NOT EXISTS biometric_text_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS biometric_revoked_at TEXT;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.face_verifications TO kuota_core_rw;
    GRANT SELECT, INSERT, DELETE ON TABLE public.face_usage_log TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.legal_consents TO kuota_core_rw;
  END IF;
END $$;
