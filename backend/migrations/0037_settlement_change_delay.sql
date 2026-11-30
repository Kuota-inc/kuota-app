-- Cambio de cuenta de abono con espera: la cuenta nueva queda pendiente y recién se activa al vencer
-- la espera; mientras tanto sigue vigente la anterior (protege el dinero ante una sesión robada).
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS settlement_pending_bank TEXT;
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS settlement_pending_cci TEXT;
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS settlement_pending_at TEXT;
