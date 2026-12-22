-- 0049 · Kuota Desktop Store Studio (inspirado en Uvodo):
--   1. Variables avanzadas de personalización de la tienda web (/t/:slug) en public.merchant_stores.
--   2. Variables avanzadas de producto (estado, oculto con enlace directo, precio oferta, descripción rica,
--      colecciones, tags, peso/unidad, SKU, inventario) en public.store_products.
--   3. Tabla public.store_collections para organizar colecciones desde PC.

ALTER TABLE public.merchant_stores
  ADD COLUMN IF NOT EXISTS hero_title TEXT,
  ADD COLUMN IF NOT EXISTS hero_subtitle TEXT,
  ADD COLUMN IF NOT EXISTS banner_url TEXT,
  ADD COLUMN IF NOT EXISTS announcement_bar TEXT,
  ADD COLUMN IF NOT EXISTS announcement_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS font_family TEXT NOT NULL DEFAULT 'PLUS_JAKARTA',
  ADD COLUMN IF NOT EXISTS layout_style TEXT NOT NULL DEFAULT 'GRID',
  ADD COLUMN IF NOT EXISTS button_radius TEXT NOT NULL DEFAULT 'MD',
  ADD COLUMN IF NOT EXISTS accent_color TEXT NOT NULL DEFAULT '#10b981',
  ADD COLUMN IF NOT EXISTS bg_color TEXT NOT NULL DEFAULT '#f5f7ff',
  ADD COLUMN IF NOT EXISTS footer_text TEXT,
  ADD COLUMN IF NOT EXISTS instagram_url TEXT,
  ADD COLUMN IF NOT EXISTS tiktok_url TEXT,
  ADD COLUMN IF NOT EXISTS facebook_url TEXT,
  ADD COLUMN IF NOT EXISTS seo_title TEXT,
  ADD COLUMN IF NOT EXISTS seo_description TEXT,
  ADD COLUMN IF NOT EXISTS show_whatsapp_fab BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS show_agent_badge BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS custom_sections_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE public.store_products
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PUBLISHED',
  ADD COLUMN IF NOT EXISTS hidden_from_storefront BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS compare_at_price_cents INTEGER,
  ADD COLUMN IF NOT EXISTS rich_description_html TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS collections_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS weight_grams INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS weight_unit TEXT NOT NULL DEFAULT 'g',
  ADD COLUMN IF NOT EXISTS sku TEXT,
  ADD COLUMN IF NOT EXISTS track_inventory BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_status_check;
ALTER TABLE public.store_products
  ADD CONSTRAINT store_products_status_check CHECK (status IN ('PUBLISHED', 'DRAFT', 'ARCHIVED'));

CREATE TABLE IF NOT EXISTS public.store_collections (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  UNIQUE (merchant_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_store_collections_merchant ON public.store_collections (merchant_id, sort_order, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.store_collections TO kuota_core_rw;
  END IF;
END $$;
