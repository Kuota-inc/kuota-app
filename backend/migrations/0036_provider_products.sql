-- 0036: catálogo del Proveedor («Mis productos»): productos con precio en céntimos, pedido mínimo en unidades,
-- variantes (solo nombre) y estado activo/pausado. Se borran de forma lógica.
CREATE TABLE IF NOT EXISTS public.provider_products (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES public.provider_profiles(id),
  name TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  min_qty INTEGER NOT NULL DEFAULT 1 CHECK (min_qty >= 1),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED')),
  created_at TEXT NOT NULL DEFAULT utc_now_text(),
  updated_at TEXT NOT NULL DEFAULT utc_now_text(),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS provider_products_provider_idx ON public.provider_products (provider_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.provider_product_variants (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES public.provider_products(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS provider_product_variants_product_idx ON public.provider_product_variants (product_id);
