-- Kuota v5.18 · Cumplimiento Ley N.° 29733, D.S. N.° 016-2024-JUS y Registro Nacional de Protección de Datos Personales (RNPDP):
-- Bitácora auditable de consentimientos expresos, libres, previos, informados e inequívocos
-- (Política de Privacidad, Términos y Condiciones, Flujo Transfronterizo de Datos y opt-in comercial separado).

CREATE TABLE IF NOT EXISTS public.legal_consents (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('MERCHANT', 'BUYER', 'VISITOR')),
  actor_id TEXT,
  phone TEXT,
  privacy_version TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  cross_border_accepted BOOLEAN NOT NULL DEFAULT TRUE,
  marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL DEFAULT 'APP',
  ip_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_legal_consents_phone
  ON public.legal_consents (phone, created_at DESC)
  WHERE phone IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_legal_consents_actor
  ON public.legal_consents (actor_type, actor_id, created_at DESC)
  WHERE actor_id IS NOT NULL;
