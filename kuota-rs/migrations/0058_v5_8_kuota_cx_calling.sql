-- Kuota v5.3 · Kuota CX: Sistema de Calling & Contact Center Open-Source (estilo Genesys Cloud CX).
-- Soporta bases de datos refrescables (Excel .xlsx / CSV / sincronización viva desde Kuota DB),
-- marcador Preview/Progresivo/Power/Predictivo, colas ACD, cumplimiento DNC/horarios Perú (America/Lima),
-- telefonía híbrida (Asterisk ARI/PJSIP + LiveKit SIP + Simulador), transcripción Faster-Whisper y omnicanalidad WhatsApp/360pay.

CREATE TABLE IF NOT EXISTS public.cx_contact_lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  source_type TEXT NOT NULL DEFAULT 'EXCEL_CSV'
    CHECK (source_type IN (
      'EXCEL_CSV',
      'KUOTA_KYC_PENDING',
      'KUOTA_MERCHANTS',
      'KUOTA_PROVIDERS',
      'KUOTA_AGENTIC_LEADS',
      'KUOTA_SUNAT_RUC',
      'KUOTA_COLLECTIONS',
      'API_SYNC'
    )),
  refresh_strategy TEXT NOT NULL DEFAULT 'UPSERT_PHONE'
    CHECK (refresh_strategy IN ('UPSERT_PHONE', 'UPSERT_DOC', 'APPEND', 'REPLACE_PENDING')),
  total_contacts INTEGER NOT NULL DEFAULT 0,
  valid_contacts INTEGER NOT NULL DEFAULT 0,
  last_refreshed_at TEXT,
  created_by TEXT NOT NULL DEFAULT 'ops',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.cx_list_imports (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES public.cx_contact_lists(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'CSV',
  strategy TEXT NOT NULL DEFAULT 'UPSERT_PHONE',
  rows_total INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  rows_updated INTEGER NOT NULL DEFAULT 0,
  rows_skipped_dnc INTEGER NOT NULL DEFAULT 0,
  rows_invalid INTEGER NOT NULL DEFAULT 0,
  column_mapping_json TEXT NOT NULL DEFAULT '{}',
  errors_sample_json TEXT NOT NULL DEFAULT '[]',
  imported_by TEXT NOT NULL DEFAULT 'ops',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cx_list_imports_list ON public.cx_list_imports (list_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.cx_contacts (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES public.cx_contact_lists(id) ON DELETE CASCADE,
  external_key TEXT,
  kuota_merchant_id TEXT,
  kuota_provider_id TEXT,
  kuota_lead_id TEXT,
  full_name TEXT NOT NULL,
  business_name TEXT,
  ruc TEXT,
  dni TEXT,
  phone_raw TEXT NOT NULL,
  phone_e164 TEXT NOT NULL,
  alt_phone_e164 TEXT,
  email TEXT,
  city TEXT DEFAULT 'Lima',
  district TEXT,
  segment TEXT DEFAULT 'GENERAL',
  kyc_status TEXT,
  debt_cents INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 50 CHECK (priority BETWEEN 1 AND 100),
  custom_fields_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'NEW'
    CHECK (status IN ('NEW', 'QUEUED', 'DIALING', 'CALLBACK', 'CONTACTED', 'CONVERTED', 'DNC', 'EXHAUSTED', 'INVALID')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_attempt_at TEXT,
  next_attempt_at TEXT,
  last_disposition TEXT,
  assigned_agent_id TEXT,
  source_batch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cx_contacts_list_phone ON public.cx_contacts (list_id, phone_e164);
CREATE INDEX IF NOT EXISTS idx_cx_contacts_dial_queue ON public.cx_contacts (list_id, status, priority DESC, next_attempt_at ASC);
CREATE INDEX IF NOT EXISTS idx_cx_contacts_phone ON public.cx_contacts (phone_e164);
CREATE INDEX IF NOT EXISTS idx_cx_contacts_ruc ON public.cx_contacts (ruc);

CREATE TABLE IF NOT EXISTS public.cx_dnc_numbers (
  phone_e164 TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT 'Solicitud del cliente (Indecopi)',
  source TEXT NOT NULL DEFAULT 'AGENT_OPTOUT',
  added_by TEXT NOT NULL DEFAULT 'ops',
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.cx_scripts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'SALES',
  greeting TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  objections_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  whatsapp_template TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.cx_queues (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  skill_tag TEXT NOT NULL DEFAULT 'VENTAS_KUOTA',
  sla_target_sec INTEGER NOT NULL DEFAULT 20,
  timezone TEXT NOT NULL DEFAULT 'America/Lima',
  allowed_days_json TEXT NOT NULL DEFAULT '[1,2,3,4,5,6]',
  window_start TEXT NOT NULL DEFAULT '08:00',
  window_end TEXT NOT NULL DEFAULT '20:00',
  wrap_up_sec INTEGER NOT NULL DEFAULT 30,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.cx_agents (
  id TEXT PRIMARY KEY,
  agent_code TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'AGENT' CHECK (role IN ('AGENT', 'SUPERVISOR', 'ADMIN')),
  sip_extension TEXT UNIQUE NOT NULL,
  sip_secret_enc TEXT,
  skills_json TEXT NOT NULL DEFAULT '["VENTAS_KUOTA","KYC"]',
  queue_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'OFFLINE'
    CHECK (status IN ('OFFLINE', 'AVAILABLE', 'ON_CALL', 'WRAP_UP', 'BREAK', 'AWAY')),
  current_call_id TEXT,
  last_state_change_at TEXT NOT NULL,
  last_heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.cx_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  use_case TEXT NOT NULL DEFAULT 'SALES_ACQUISITION'
    CHECK (use_case IN ('SALES_ACQUISITION', 'KYC_ACTIVATION', 'PROVIDER_OUTREACH', 'COLLECTIONS', 'RETENTION')),
  dialing_mode TEXT NOT NULL DEFAULT 'PREDICTIVE'
    CHECK (dialing_mode IN ('PREVIEW', 'PROGRESSIVE', 'POWER', 'PREDICTIVE')),
  status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'ARCHIVED')),
  list_id TEXT NOT NULL REFERENCES public.cx_contact_lists(id),
  queue_id TEXT NOT NULL REFERENCES public.cx_queues(id),
  script_id TEXT REFERENCES public.cx_scripts(id),
  caller_id TEXT NOT NULL DEFAULT '+5117000000',
  trunk_name TEXT NOT NULL DEFAULT 'peru-sip-trunk',
  max_attempts INTEGER NOT NULL DEFAULT 5,
  retry_delay_min INTEGER NOT NULL DEFAULT 60,
  pacing_ratio DOUBLE PRECISION NOT NULL DEFAULT 1.5,
  target_abandon_pct DOUBLE PRECISION NOT NULL DEFAULT 3.0,
  amd_enabled INTEGER NOT NULL DEFAULT 1,
  recording_enabled INTEGER NOT NULL DEFAULT 1,
  respect_calling_hours INTEGER NOT NULL DEFAULT 1,
  auto_whatsapp_on_no_answer INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  paused_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cx_campaigns_status ON public.cx_campaigns (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.cx_calls (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES public.cx_campaigns(id) ON DELETE SET NULL,
  contact_id TEXT REFERENCES public.cx_contacts(id) ON DELETE SET NULL,
  queue_id TEXT REFERENCES public.cx_queues(id) ON DELETE SET NULL,
  agent_id TEXT REFERENCES public.cx_agents(id) ON DELETE SET NULL,
  direction TEXT NOT NULL DEFAULT 'OUTBOUND' CHECK (direction IN ('OUTBOUND', 'INBOUND', 'CALLBACK')),
  dialing_mode TEXT NOT NULL DEFAULT 'PREVIEW',
  telephony_provider TEXT NOT NULL DEFAULT 'SIMULATOR'
    CHECK (telephony_provider IN ('SIMULATOR', 'ASTERISK_ARI', 'LIVEKIT_SIP')),
  external_call_id TEXT,
  sip_room_name TEXT,
  from_number TEXT NOT NULL,
  to_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN (
      'QUEUED', 'DIALING', 'RINGING', 'AMD_CHECK', 'ANSWERED', 'IN_PROGRESS',
      'ON_HOLD', 'WRAP_UP', 'COMPLETED', 'NO_ANSWER', 'BUSY', 'VOICEMAIL',
      'FAILED', 'ABANDONED', 'BLOCKED_DNC', 'BLOCKED_HOURS'
    )),
  amd_result TEXT CHECK (amd_result IS NULL OR amd_result IN ('HUMAN', 'MACHINE', 'FAX', 'UNKNOWN')),
  disposition_code TEXT,
  disposition_notes TEXT,
  callback_at TEXT,
  queued_at TEXT NOT NULL,
  dialed_at TEXT,
  answered_at TEXT,
  ended_at TEXT,
  ring_sec INTEGER NOT NULL DEFAULT 0,
  talk_sec INTEGER NOT NULL DEFAULT 0,
  wrap_up_sec INTEGER NOT NULL DEFAULT 0,
  hold_sec INTEGER NOT NULL DEFAULT 0,
  recording_url TEXT,
  recording_key TEXT,
  transcript_text TEXT,
  transcript_segments_json TEXT NOT NULL DEFAULT '[]',
  ai_summary TEXT,
  sentiment TEXT CHECK (sentiment IS NULL OR sentiment IN ('POSITIVE', 'NEUTRAL', 'NEGATIVE')),
  qa_score INTEGER CHECK (qa_score IS NULL OR qa_score BETWEEN 0 AND 100),
  whatsapp_sent_count INTEGER NOT NULL DEFAULT 0,
  payment_link_id TEXT,
  payment_link_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cx_calls_created ON public.cx_calls (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_calls_campaign_status ON public.cx_calls (campaign_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_calls_agent_status ON public.cx_calls (agent_id, status);
CREATE INDEX IF NOT EXISTS idx_cx_calls_contact ON public.cx_calls (contact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.cx_call_events (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES public.cx_calls(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cx_call_events_call ON public.cx_call_events (call_id, created_at ASC);

CREATE TABLE IF NOT EXISTS public.cx_callbacks (
  id TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES public.cx_contacts(id) ON DELETE CASCADE,
  campaign_id TEXT REFERENCES public.cx_campaigns(id) ON DELETE SET NULL,
  agent_id TEXT REFERENCES public.cx_agents(id) ON DELETE SET NULL,
  scheduled_at TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'CANCELLED')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cx_callbacks_due ON public.cx_callbacks (status, scheduled_at ASC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_contact_lists TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_list_imports TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_contacts TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_dnc_numbers TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_scripts TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_queues TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_agents TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_campaigns TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_calls TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_call_events TO kuota_core_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cx_callbacks TO kuota_core_rw;
  END IF;
END $$;
