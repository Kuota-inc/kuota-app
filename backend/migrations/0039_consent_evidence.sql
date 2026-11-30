-- Evidencia de la aceptación de Términos y Privacidad (Ley 29733): además de la versión y la fecha que ya se guardaban,
-- el dispositivo y una huella de la IP (nunca la IP en claro) y el agente de la app.
ALTER TABLE onboarding_sessions ADD COLUMN IF NOT EXISTS accepted_ip_hash TEXT;
ALTER TABLE onboarding_sessions ADD COLUMN IF NOT EXISTS accepted_app_version TEXT;
