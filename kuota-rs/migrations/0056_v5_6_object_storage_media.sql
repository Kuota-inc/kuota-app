-- Kuota v5.6 · Soporte de Object Storage (S3 / Railway Bucket / Cloudflare R2) para fotos de productos y tienda
-- Permite almacenar binarios fuera de PostgreSQL manteniendo metadatos y tokens públicos inmutables en store_product_media.

ALTER TABLE public.store_product_media
  ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'POSTGRES';

ALTER TABLE public.store_product_media
  ADD COLUMN IF NOT EXISTS storage_key TEXT;

ALTER TABLE public.store_product_media
  ALTER COLUMN image_b64 SET DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_store_product_media_storage_key
  ON public.store_product_media (storage_key)
  WHERE storage_key IS NOT NULL;
