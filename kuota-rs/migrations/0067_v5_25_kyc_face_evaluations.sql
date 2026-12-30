-- 0067 · Opción B (Feature Flag): Registro de evaluaciones faciales 1:1 sin almacenamiento biométrico.
-- Ley N.° 29733 (minimización): JAMÁS almacena imágenes crudas, recortes, landmarks ni vectores/embeddings faciales.
-- Conserva únicamente puntajes, bandas de decisión, métricas de calidad y huellas HMAC-SHA256 con retención de 180 días.

CREATE TABLE IF NOT EXISTS public.kyc_face_evaluations (
  id                    TEXT PRIMARY KEY,
  kyc_request_id        TEXT NOT NULL,
  merchant_id           TEXT NOT NULL,
  mode                  TEXT NOT NULL CHECK (mode IN ('SHADOW', 'PREFILTER')),
  model_id              TEXT NOT NULL,
  detector_id           TEXT NOT NULL,
  threshold_low         DOUBLE PRECISION NOT NULL,
  threshold_high        DOUBLE PRECISION NOT NULL,
  cosine_score          DOUBLE PRECISION,
  decision_band         TEXT NOT NULL CHECK (decision_band IN ('PASS_MATCH', 'GRAY_ZONE', 'FAIL_MISMATCH', 'RETRY_CAPTURE', 'WORKER_ERROR')),
  dni_det_score         DOUBLE PRECISION,
  selfie_det_score      DOUBLE PRECISION,
  quality_code          TEXT NOT NULL,
  quality_issues_json   TEXT NOT NULL DEFAULT '[]',
  dni_front_hmac_sha256 TEXT NOT NULL,
  selfie_hmac_sha256    TEXT NOT NULL,
  latency_ms            INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kyc_face_evals_merchant
  ON public.kyc_face_evaluations (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kyc_face_evals_request
  ON public.kyc_face_evaluations (kyc_request_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kyc_face_evals_created
  ON public.kyc_face_evaluations (created_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, DELETE ON public.kyc_face_evaluations TO kuota_core_rw;
  END IF;
END $$;
