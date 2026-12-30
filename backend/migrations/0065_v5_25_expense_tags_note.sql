-- Migración 0065 · Kuota App v5.25 · Pantalla "Anotar gasto":
--   Añade soporte persistente de etiquetas (`tags_json`) y nota opcional (`note`)
--   en `public.merchant_expenses`, manteniendo compatibilidad total con v3.9 y PGlite/Postgres 16+.

ALTER TABLE public.merchant_expenses
  ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS note TEXT;
