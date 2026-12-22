-- Kuota v5.9 · Agentic Commerce Fase 1 (360 Pay Only · Cero Custodia):
--   1) Hard-gate obligatorio de límites de gasto en buyer_budgets (limits_configured_at + daily_cents opcional)
--   2) Deduplicación idempotente de órdenes 360 Pay emitidas por IA (order_intent_hash en store_orders)
--   3) Default de mandatos AP2 a PAY360_COUPON (órdenes de pago 360 Pay sin recarga de saldo en Fase 1)

ALTER TABLE public.buyer_budgets
  ADD COLUMN IF NOT EXISTS daily_cents INTEGER CHECK (daily_cents IS NULL OR daily_cents >= 1000),
  ADD COLUMN IF NOT EXISTS limits_configured_at TEXT;

ALTER TABLE public.store_orders
  ADD COLUMN IF NOT EXISTS order_intent_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_store_orders_buyer_pending
  ON public.store_orders (buyer_id, status, created_at DESC)
  WHERE buyer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_store_orders_intent_dedup
  ON public.store_orders (buyer_id, order_intent_hash, created_at DESC)
  WHERE buyer_id IS NOT NULL AND order_intent_hash IS NOT NULL;

ALTER TABLE public.buyer_payment_mandates
  ALTER COLUMN payment_rail SET DEFAULT 'PAY360_COUPON';
