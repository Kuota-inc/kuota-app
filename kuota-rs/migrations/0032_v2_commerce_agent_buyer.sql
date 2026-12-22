-- 0032 · Kuota App v2: Comercio unificado, Validador Yape/Plin real, Boletas automáticas
-- en Kuota Payments, Agente de venta WhatsApp, Mis productos / suscripciones, Inbox de
-- notificaciones, Eliminación de cuenta (Ley 29733) y Comprador en lista de espera.

-- 1. Ampliar roles (agregar BUYER manteniendo MERCHANT y PROVIDER para compatibilidad).
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.users ADD CONSTRAINT users_role_v2_check CHECK (role IN ('MERCHANT', 'PROVIDER', 'BUYER'));

  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.onboarding_sessions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.onboarding_sessions DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.onboarding_sessions ADD CONSTRAINT onboarding_sessions_role_v2_check CHECK (role IN ('MERCHANT', 'PROVIDER', 'BUYER'));

  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.sales'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%source%'
  LOOP
    EXECUTE format('ALTER TABLE public.sales DROP CONSTRAINT %I', c);
  END LOOP;
  ALTER TABLE public.sales ADD CONSTRAINT sales_source_v2_check
    CHECK (source IN ('YAPE', 'PLIN', 'MANUAL', 'OCR', 'PAYMENT_LINK', 'AGENT_QR', 'AGENT_POS', 'BANK'));
END $$;

-- 2. Columnas v2 en merchant_profiles (ubicación, facturación P3, cuenta de abono F5/P6, validador).
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS zone TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS billing_series TEXT NOT NULL DEFAULT 'B001';
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS billing_email TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS billing_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS settlement_bank TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS settlement_account_type TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS settlement_cci TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS settlement_account_masked TEXT;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS validator_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.merchant_profiles ADD COLUMN IF NOT EXISTS legal_rep_dni TEXT;

-- 3. Columnas v2 en sales (pagador, canal físico/online, estado conciliado, dedupe, boleta).
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS payer_name TEXT;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS channel_type TEXT NOT NULL DEFAULT 'PHYSICAL';
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'VALIDATED';
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS client_hash TEXT;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS boleta_number TEXT;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS payment_link_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_merchant_client_id
  ON public.sales(merchant_id, client_id) WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_merchant_client_hash
  ON public.sales(merchant_id, client_hash) WHERE client_hash IS NOT NULL;

-- 4. Preferencias granulares de notificación (P10).
ALTER TABLE public.notification_preferences ADD COLUMN IF NOT EXISTS notify_validated_payments INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.notification_preferences ADD COLUMN IF NOT EXISTS notify_pos INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.notification_preferences ADD COLUMN IF NOT EXISTS notify_agent INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.notification_preferences ADD COLUMN IF NOT EXISTS notify_settlements INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.notification_preferences ADD COLUMN IF NOT EXISTS notify_product_news INTEGER NOT NULL DEFAULT 1;

-- 5. Verificación OTP por celular (A4).
CREATE TABLE IF NOT EXISTS public.phone_otps (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'REGISTER',
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_phone_otps_phone ON public.phone_otps(phone, created_at);

-- 6. Boletas electrónicas emitidas automáticamente por Kuota Payments (V7 / V2 / K5).
CREATE TABLE IF NOT EXISTS public.electronic_receipts (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  payment_link_id TEXT,
  sale_id TEXT,
  receipt_type TEXT NOT NULL DEFAULT 'BOLETA' CHECK (receipt_type IN ('BOLETA', 'FACTURA')),
  series TEXT NOT NULL DEFAULT 'B001',
  correlative INTEGER NOT NULL,
  number TEXT UNIQUE NOT NULL,
  customer_name TEXT,
  customer_phone TEXT,
  customer_doc TEXT,
  concept TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  igv_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'PEN',
  issuer_ruc TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  provider_status TEXT NOT NULL DEFAULT 'EMITIDA_SANDBOX',
  sent_via_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,
  issued_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_receipts_merchant_issued ON public.electronic_receipts(merchant_id, issued_at);

-- 7. Intereses en productos "Próximamente" (M2 · Avísame cuando llegue).
CREATE TABLE IF NOT EXISTS public.product_interests (
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  product_code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  PRIMARY KEY (merchant_id, product_code)
);

-- 8. Suscripciones por producto (M3 / P4 · Kuota POS y Agente de venta).
CREATE TABLE IF NOT EXISTS public.merchant_subscriptions (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  product_code TEXT NOT NULL CHECK (product_code IN ('KUOTA_POS', 'SALES_AGENT')),
  plan_code TEXT NOT NULL,
  billing_cycle TEXT NOT NULL DEFAULT 'MONTHLY' CHECK (billing_cycle IN ('MONTHLY', 'ANNUAL')),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  includes_onsite_setup BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CANCELLED', 'PAST_DUE')),
  billing_mode TEXT NOT NULL DEFAULT 'SIMULATED_SANDBOX',
  started_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  next_billing_at TEXT NOT NULL,
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_subs_merchant_product ON public.merchant_subscriptions(merchant_id, product_code, status);

-- 9. Agente de venta por WhatsApp (G1–G6, G8–G9).
CREATE TABLE IF NOT EXISTS public.agent_configs (
  merchant_id TEXT PRIMARY KEY REFERENCES public.merchant_profiles(id),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_phone TEXT,
  whatsapp_connected BOOLEAN NOT NULL DEFAULT FALSE,
  pairing_code TEXT,
  agent_name TEXT NOT NULL DEFAULT 'Asistente Kuota',
  tone TEXT NOT NULL DEFAULT 'CERCANO',
  schedule_text TEXT NOT NULL DEFAULT 'Lun a Sáb · 8:00 a 20:00',
  accept_yape_plin BOOLEAN NOT NULL DEFAULT TRUE,
  accept_kuota_payments BOOLEAN NOT NULL DEFAULT FALSE,
  yape_qr_label TEXT,
  plan_code TEXT NOT NULL DEFAULT 'AGENT_QR',
  monthly_conversation_limit INTEGER NOT NULL DEFAULT 150,
  conversations_this_month INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

CREATE TABLE IF NOT EXISTS public.agent_conversations (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ORDERING' CHECK (status IN ('ORDERING', 'WAITING_PAYMENT', 'PAID', 'NEEDS_HELP')),
  taken_by_owner BOOLEAN NOT NULL DEFAULT FALSE,
  order_summary TEXT,
  order_amount_cents INTEGER,
  last_message TEXT,
  last_message_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_agent_conv_merchant ON public.agent_conversations(merchant_id, last_message_at);

CREATE TABLE IF NOT EXISTS public.agent_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES public.agent_conversations(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('CUSTOMER', 'AGENT', 'OWNER')),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_agent_msg_conv ON public.agent_messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS public.agent_payment_requests (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  conversation_id TEXT REFERENCES public.agent_conversations(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  concept TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('YAPE_PLIN_QR', 'KUOTA_PAYMENTS')),
  payment_link_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'VALIDATED', 'CANCELLED')),
  sale_id TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_pay_merchant ON public.agent_payment_requests(merchant_id, status, created_at);

-- 10. Comprador en lista de espera ("Quiero comprar" · U1–U8).
CREATE TABLE IF NOT EXISTS public.buyer_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES public.users(id),
  phone TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT,
  whatsapp_authorized BOOLEAN NOT NULL DEFAULT TRUE,
  preferences_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'WAITLIST' CHECK (status IN ('WAITLIST', 'ACTIVE', 'CLOSED')),
  pin_hash TEXT NOT NULL,
  pin_failed_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,
  access_token_hash TEXT,
  token_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text(),
  updated_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

-- 11. Centro de notificaciones (P11) y solicitudes de eliminación ARCO (Ley 29733 / APK-062).
CREATE TABLE IF NOT EXISTS public.merchant_notifications (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  kind TEXT NOT NULL DEFAULT 'PAYMENT_VALIDATED',
  title TEXT NOT NULL,
  body TEXT,
  ref_id TEXT,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT public.utc_now_text()
);
CREATE INDEX IF NOT EXISTS idx_mnotif_merchant ON public.merchant_notifications(merchant_id, created_at);

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('MERCHANT', 'BUYER')),
  actor_id TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  retention_note TEXT NOT NULL DEFAULT 'Datos financieros retenidos según normativa tributaria y SBS (hasta 5 años); acceso y datos personales bloqueados de inmediato.',
  requested_at TEXT NOT NULL DEFAULT public.utc_now_text()
);

-- 12. Privilegios de grupo (0003_roles.sql): mantener aislamiento estricto entre núcleo y pagos.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.phone_otps,
  public.electronic_receipts,
  public.product_interests,
  public.merchant_subscriptions,
  public.agent_configs,
  public.agent_conversations,
  public.agent_messages,
  public.agent_payment_requests,
  public.buyer_profiles,
  public.merchant_notifications,
  public.account_deletion_requests
TO kuota_core_rw;

GRANT SELECT, INSERT ON public.electronic_receipts, public.merchant_notifications TO kuota_payments_rw;
GRANT SELECT, UPDATE ON public.agent_payment_requests, public.agent_conversations TO kuota_payments_rw;
GRANT INSERT ON public.agent_messages TO kuota_payments_rw;
GRANT SELECT ON public.buyer_profiles TO kuota_payments_rw;
