-- Migración 0067 · Kuota Rust v5.25.0 · Paridad con backend/migrations/0065_v5_25_expense_tags_note.sql:
--   Agrega soporte persistente de etiquetas (`tags_json`) y nota opcional (`note`)
--   en `public.merchant_expenses` de forma idempotente.

ALTER TABLE public.merchant_expenses
  ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS note TEXT;
