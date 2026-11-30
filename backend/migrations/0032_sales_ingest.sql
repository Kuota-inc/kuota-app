-- Ingesta de avisos de Yape/Plin: cada aviso del teléfono lleva un client_id estable para no duplicar ventas
-- cuando la app reintenta o Android repite la notificación.
ALTER TABLE sales ADD COLUMN IF NOT EXISTS payer_name TEXT;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS device_ts TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_merchant_client ON sales(merchant_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_merchant_opref ON sales(merchant_id, source, operation_ref) WHERE operation_ref IS NOT NULL;
