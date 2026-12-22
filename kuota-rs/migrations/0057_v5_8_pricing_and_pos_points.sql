-- Kuota v5.8.0 · Puntos de venta múltiples (QRs únicos por sede/caja) y soporte para plan Freemium (3 ventas/día).
ALTER TABLE payments.payment_links ADD COLUMN IF NOT EXISTS pos_label TEXT;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS pos_label TEXT;
CREATE INDEX IF NOT EXISTS idx_payment_links_merchant_pos ON payments.payment_links (merchant_id, pos_label) WHERE pos_label IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_merchant_pos ON public.sales (merchant_id, pos_label) WHERE pos_label IS NOT NULL;
