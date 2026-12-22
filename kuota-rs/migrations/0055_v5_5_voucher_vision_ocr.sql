-- Kuota v5.5 · OCR Multimodal (Visión IA) para capturas de vouchers Yape/Plin/Bancos por WhatsApp
-- Agrega huella binaria SHA-256 de imagen (anti-fraude de screenshot reutilizado) y trazabilidad del proveedor OCR.

ALTER TABLE public.payment_vouchers ADD COLUMN IF NOT EXISTS image_sha256 TEXT;
ALTER TABLE public.payment_vouchers ADD COLUMN IF NOT EXISTS ocr_provider TEXT NOT NULL DEFAULT 'TEXT_PARSER';
ALTER TABLE public.payment_vouchers ADD COLUMN IF NOT EXISTS ocr_raw_json TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_vouchers_merchant_imgsha
  ON public.payment_vouchers (merchant_id, image_sha256)
  WHERE image_sha256 IS NOT NULL;
