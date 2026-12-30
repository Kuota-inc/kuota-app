-- 0071 · Frente 3: Identidad en dos niveles (0 = sin verificar, 1 = básico, 2 = ampliado/crédito).
-- Backfill determinístico: APPROVED -> 2, IN_PROGRESS -> 1, el resto -> 0.

ALTER TABLE public.merchant_profiles
  ADD COLUMN IF NOT EXISTS identity_level SMALLINT NOT NULL DEFAULT 0
  CHECK (identity_level IN (0, 1, 2));

ALTER TABLE public.provider_profiles
  ADD COLUMN IF NOT EXISTS identity_level SMALLINT NOT NULL DEFAULT 0
  CHECK (identity_level IN (0, 1, 2));

UPDATE public.merchant_profiles
SET identity_level = CASE
  WHEN UPPER(COALESCE(kyc_status, '')) = 'APPROVED' THEN 2
  WHEN UPPER(COALESCE(kyc_status, '')) = 'IN_PROGRESS' THEN 1
  ELSE 0
END
WHERE identity_level = 0;

UPDATE public.provider_profiles
SET identity_level = CASE
  WHEN UPPER(COALESCE(kyc_status, '')) = 'APPROVED' THEN 2
  WHEN UPPER(COALESCE(kyc_status, '')) = 'IN_PROGRESS' THEN 1
  ELSE 0
END
WHERE identity_level = 0;

CREATE INDEX IF NOT EXISTS idx_merchant_profiles_identity_level
  ON public.merchant_profiles (identity_level);

CREATE INDEX IF NOT EXISTS idx_provider_profiles_identity_level
  ON public.provider_profiles (identity_level);
