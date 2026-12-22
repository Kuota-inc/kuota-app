-- Kuota v5.19 · Grafo Anonimizado de Conocimiento Retail GS1 GTIN (Estándar Global GS1 + OpenRetail)
-- Almacena metadatos comerciales canónicos verificados por dígito Mod-10 (cero PII de comercios):
-- permite resolución sub-5ms de productos peruanos (prefijo 775) e internacionales con precio mediano real en Soles (PEN).

CREATE TABLE IF NOT EXISTS public.global_product_gtins (
  gtin TEXT PRIMARY KEY,
  gtin14 TEXT NOT NULL,
  gs1_origin TEXT NOT NULL DEFAULT 'GS1 Internacional',
  canonical_name TEXT NOT NULL,
  brand TEXT,
  presentation TEXT,
  category TEXT NOT NULL DEFAULT 'General',
  unit TEXT NOT NULL DEFAULT 'unidad',
  description TEXT,
  median_price_cents INTEGER NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'OPEN_REGISTRY',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_global_product_gtins_gtin14
  ON public.global_product_gtins (gtin14);

CREATE INDEX IF NOT EXISTS idx_global_product_gtins_brand
  ON public.global_product_gtins (LOWER(COALESCE(brand, '')));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.global_product_gtins TO kuota_app';
  END IF;
END $$;
