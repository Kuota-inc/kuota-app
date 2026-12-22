-- Migración 0043 · Kuota App v3.9:
--   1. Cuaderno de Fiado / Cuentas por Cobrar (merchant_receivables + merchant_receivable_payments).
--   2. Registro de Gastos diarios del comercio (merchant_expenses) integrado con Cierre de Caja / Utilidad Neta.

CREATE TABLE IF NOT EXISTS public.merchant_receivables (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  concept TEXT NOT NULL DEFAULT 'Fiado en tienda',
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  status TEXT NOT NULL DEFAULT 'OPEN',
  due_date TEXT,
  last_reminded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_merchant_receivables_merchant ON public.merchant_receivables(merchant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.merchant_receivable_payments (
  id TEXT PRIMARY KEY,
  receivable_id TEXT NOT NULL REFERENCES public.merchant_receivables(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  channel TEXT NOT NULL DEFAULT 'YAPE',
  note TEXT,
  sale_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_merchant_receivable_payments_rec ON public.merchant_receivable_payments(receivable_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.merchant_expenses (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'MERCADERIA',
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  channel TEXT NOT NULL DEFAULT 'CASH',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_merchant_expenses_merchant_occ ON public.merchant_expenses(merchant_id, occurred_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_receivables TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_receivable_payments TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.merchant_expenses TO kuota_core_rw;
  END IF;
END $$;
