-- 0048 · Endurecimiento P0 financiero (reversa de cashback) e índices críticos para escala.
--   1. Amplía CHECK de public.cashback_ledger.kind para permitir 'REVERSED' (clawback en reembolsos).
--   2. Agrega índices B-tree faltantes en rutas calientes (refresh_tokens, rate_limit_buckets,
--      idempotency_keys, payments, payment_links, webhook_events, credit_purchases, score_events,
--      merchant_profiles, kyc_requests, kyc_checks, provider_locations, settlement_accounts, onboarding_sessions).
--   3. Garantiza permisos de reversa de cashback para kuota_payments_rw.

DO $$
DECLARE
  c_name text;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'public.cashback_ledger'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.cashback_ledger DROP CONSTRAINT %I', c_name);
  END IF;
  ALTER TABLE public.cashback_ledger
    ADD CONSTRAINT cashback_ledger_kind_check
    CHECK (kind IN ('EARNED', 'SPENT_NETWORK', 'WITHDRAWN', 'REVERSED'));
END $$;

-- Índices críticos en esquema payments (evitan full-table scans en cada refresh, purga y conciliación)
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON payments.refresh_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset ON payments.rate_limit_buckets (reset_at);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created ON payments.idempotency_keys (created_at);
CREATE INDEX IF NOT EXISTS idx_payments_link_id ON payments.payments (payment_link_id);
CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments.payments (created_at);
CREATE INDEX IF NOT EXISTS idx_payment_links_merchant_status_exp ON payments.payment_links (merchant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_webhook_events_received_status ON payments.webhook_events (received_at, status);

-- Índices críticos en esquema public
CREATE INDEX IF NOT EXISTS idx_credit_purchases_merchant_status ON public.credit_purchases (merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_score_events_merchant_type ON public.score_events (merchant_id, type);
CREATE INDEX IF NOT EXISTS idx_merchant_profiles_phone ON public.merchant_profiles (phone);
CREATE INDEX IF NOT EXISTS idx_merchant_profiles_ruc ON public.merchant_profiles (ruc);
CREATE INDEX IF NOT EXISTS idx_merchant_profiles_ruc_review ON public.merchant_profiles (ruc_review_status);
CREATE INDEX IF NOT EXISTS idx_kyc_requests_status_created ON public.kyc_requests (status, created_at);
CREATE INDEX IF NOT EXISTS idx_kyc_checks_request_id ON public.kyc_checks (request_id);
CREATE INDEX IF NOT EXISTS idx_provider_locations_provider ON public.provider_locations (provider_id);
CREATE INDEX IF NOT EXISTS idx_settlement_accounts_provider ON public.settlement_accounts (provider_id);
CREATE INDEX IF NOT EXISTS idx_onboarding_sessions_user ON public.onboarding_sessions (user_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON public.cashback_ledger, public.merchant_cashback_wallets TO kuota_payments_rw;
  END IF;
END $$;
