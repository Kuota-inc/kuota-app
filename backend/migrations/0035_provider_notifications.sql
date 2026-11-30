-- 0035: avisos del Proveedor. El consentimiento de notificaciones que elige al registrarse y la última vez
-- que abrió su bandeja (para saber qué avisos son nuevos).
ALTER TABLE public.provider_profiles ADD COLUMN IF NOT EXISTS notifications_consent TEXT;
ALTER TABLE public.provider_profiles ADD COLUMN IF NOT EXISTS notifications_seen_at TEXT;
