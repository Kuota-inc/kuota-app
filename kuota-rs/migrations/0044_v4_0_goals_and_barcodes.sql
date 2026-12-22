-- Migración 0044 · Kuota App v4.0:
--   1. Metas de venta diaria/mensual del comercio (merchant_sales_goals).
--   2. Código de barras (EAN-13/UPC) y control rápido de stock directo en products.

CREATE TABLE IF NOT EXISTS public.merchant_sales_goals (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  daily_goal_cents INTEGER NOT NULL DEFAULT 0 CHECK (daily_goal_cents >= 0),
  monthly_goal_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_goal_cents >= 0),
  updated_at TEXT NOT NULL
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS barcode TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS stock INTEGER;

CREATE INDEX IF NOT EXISTS idx_products_merchant_barcode ON public.products(merchant_id, barcode);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_sales_goals TO kuota_core_rw;
  END IF;
END $$;
