-- Migración 0033 · Kuota App v2.1: POS K6 (recordatorios, reembolsos, disputas),
-- Plan Pro multiusuario (5 usuarios), telemetría del Validador, dispositivos de Comprador
-- e integridad de dispositivo (Play Integrity).

-- 1. APK-018 / K6 · Recordatorios de cobro por WhatsApp (1h antes, al vencer o manual)
CREATE TABLE IF NOT EXISTS public.payment_reminders (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  link_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'WHATSAPP',
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('1H_BEFORE', 'ON_EXPIRY', 'MANUAL')),
  scheduled_at TEXT NOT NULL,
  sent_at TEXT,
  status TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'SENT', 'CANCELLED')),
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_payment_reminders_link ON public.payment_reminders(link_id, scheduled_at);

-- 2. APK-020 · Reembolsos totales y parciales de cobros Kuota Payments
CREATE TABLE IF NOT EXISTS public.payment_refunds (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  link_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  kind TEXT NOT NULL CHECK (kind IN ('FULL', 'PARTIAL')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('REQUESTED', 'COMPLETED', 'REJECTED')),
  mode TEXT NOT NULL DEFAULT 'SIMULATED_SANDBOX',
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_payment_refunds_link ON public.payment_refunds(link_id, created_at DESC);

-- 3. APK-021 · Disputas y contracargos
CREATE TABLE IF NOT EXISTS public.payment_disputes (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  link_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_note TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'EVIDENCE_SUBMITTED', 'RESOLVED_MERCHANT', 'RESOLVED_BUYER')),
  created_at TEXT NOT NULL DEFAULT utc_now_text(),
  updated_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_payment_disputes_link ON public.payment_disputes(link_id, created_at DESC);

-- 4. APK-025 · Multiusuario Plan Pro (hasta 5 usuarios con roles)
CREATE TABLE IF NOT EXISTS public.merchant_team_members (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'CASHIER', 'VIEWER')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('INVITED', 'ACTIVE', 'REVOKED')),
  created_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_team_merchant ON public.merchant_team_members(merchant_id, status);

-- 5. APK-006 · Telemetría de tasa de parseo del Validador Yape/Plin
CREATE TABLE IF NOT EXISTS public.listener_telemetry (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  device_id TEXT,
  received_count INTEGER NOT NULL DEFAULT 0,
  parsed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  app_packages_json TEXT NOT NULL DEFAULT '{}',
  reported_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_listener_telemetry_merchant ON public.listener_telemetry(merchant_id, reported_at DESC);

-- 6. U8 · Dispositivos vinculados del comprador
CREATE TABLE IF NOT EXISTS public.buyer_devices (
  id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL REFERENCES public.buyer_profiles(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_label TEXT NOT NULL DEFAULT 'Dispositivo móvil',
  last_ip TEXT,
  last_seen_at TEXT NOT NULL DEFAULT utc_now_text(),
  revoked_at TEXT,
  UNIQUE (buyer_id, device_id)
);

-- 7. APK-067 · Verificaciones Play Integrity / riesgo de dispositivo
CREATE TABLE IF NOT EXISTS public.device_integrity_checks (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'WARN', 'BLOCK')),
  rooted BOOLEAN NOT NULL DEFAULT FALSE,
  emulator BOOLEAN NOT NULL DEFAULT FALSE,
  token_hash TEXT,
  checked_at TEXT NOT NULL DEFAULT utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_integrity_merchant_device ON public.device_integrity_checks(merchant_id, device_id, checked_at DESC);

-- Permisos de roles Postgres respetando el aislamiento core vs payments
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.payment_reminders,
      public.payment_refunds,
      public.payment_disputes,
      public.merchant_team_members,
      public.listener_telemetry,
      public.buyer_devices,
      public.device_integrity_checks
    TO kuota_core_rw;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    GRANT SELECT, INSERT, UPDATE ON
      public.payment_reminders,
      public.payment_refunds,
      public.payment_disputes,
      public.device_integrity_checks
    TO kuota_payments_rw;
  END IF;
END $$;
