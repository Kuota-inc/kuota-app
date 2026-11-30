-- 0033: baja de cuenta del Emprendedor (derecho de cancelación, Ley 29733).
-- Los datos personales se anonimizan; las ventas, créditos, cobros y la bitácora se conservan por obligación legal y contable.
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS closed_at TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS closure_reason TEXT;
