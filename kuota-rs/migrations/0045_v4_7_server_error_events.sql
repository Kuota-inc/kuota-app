-- Migración 0045 · Kuota App v4.7:
--   Historial persistente de errores 5xx del servidor (sin PII): sobrevive a reinicios y despliegues.
--   Solo método, ruta normalizada (ids -> :id), estado HTTP y X-Request-Id. Retención: 30 días.

CREATE TABLE IF NOT EXISTS public.server_error_events (
  id BIGSERIAL PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  status INTEGER NOT NULL CHECK (status >= 500 AND status <= 599),
  request_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_server_error_events_time ON public.server_error_events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_server_error_events_route ON public.server_error_events(route, occurred_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, DELETE ON public.server_error_events TO kuota_core_rw;
    GRANT USAGE, SELECT ON SEQUENCE public.server_error_events_id_seq TO kuota_core_rw;
  END IF;
END $$;
