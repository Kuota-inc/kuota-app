-- 0034: cuaderno digital del Emprendedor (egresos). Son datos declarados por el comerciante:
-- sirven para su balance (ingresos − egresos) y NO entran al score.
CREATE TABLE IF NOT EXISTS public.expenses (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category TEXT NOT NULL,
  concept TEXT,
  occurred_at TEXT NOT NULL DEFAULT utc_now_text(),
  created_at TEXT NOT NULL DEFAULT utc_now_text(),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_expenses_merchant_occurred ON public.expenses(merchant_id, occurred_at);
