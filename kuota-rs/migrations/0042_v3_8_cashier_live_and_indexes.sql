-- Migración 0042 · Kuota App v3.8:
--   1. Limpieza de índice duplicado detectado en auditoría de Postgres (buyer_avatars).
--   2. Tokens revocables de "Caja en Vivo" multi-celular (/caja/:token) para cajeros sin acceso a saldos ni ajustes.

DROP INDEX IF EXISTS public.idx_buyer_avatars_token;

CREATE TABLE IF NOT EXISTS public.cashier_access_tokens (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Caja principal',
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cashier_access_tokens_merchant ON public.cashier_access_tokens(merchant_id, active);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.cashier_access_tokens TO kuota_core_rw;
  END IF;
END $$;
