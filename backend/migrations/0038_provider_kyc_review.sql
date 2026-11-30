-- Revisión manual de la verificación del proveedor: motivo del rechazo y fecha de la decisión.
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS kyc_reject_reason TEXT;
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS kyc_reviewed_at TEXT;
