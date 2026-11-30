-- Baja de cuenta del Proveedor: fecha y motivo. Los datos personales se anonimizan; se conservan las compras y su ledger.
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS closed_at TEXT;
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS closure_reason TEXT;
