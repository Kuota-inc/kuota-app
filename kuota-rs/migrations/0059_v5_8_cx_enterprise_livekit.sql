-- Kuota v5.4 · Kuota CX Enterprise: Webhooks LiveKit SIP, Inbound, QA IA con objeciones, AMD Perú y Roles/PIN por Agente.

ALTER TABLE public.cx_agents ADD COLUMN IF NOT EXISTS pin_hash TEXT;
ALTER TABLE public.cx_agents ADD COLUMN IF NOT EXISTS can_export INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.cx_calls ADD COLUMN IF NOT EXISTS ai_objections_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE public.cx_calls ADD COLUMN IF NOT EXISTS ai_next_action TEXT;
ALTER TABLE public.cx_calls ADD COLUMN IF NOT EXISTS amd_reason TEXT;

-- Los supervisores y administradores heredan permiso de exportación por defecto
UPDATE public.cx_agents SET can_export = 1 WHERE role IN ('SUPERVISOR', 'ADMIN') AND can_export = 0;

CREATE INDEX IF NOT EXISTS idx_cx_calls_room ON public.cx_calls (sip_room_name);
CREATE INDEX IF NOT EXISTS idx_cx_calls_inbound_ringing ON public.cx_calls (direction, status, created_at DESC);
