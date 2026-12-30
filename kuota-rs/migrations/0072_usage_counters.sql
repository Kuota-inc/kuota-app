-- 0072 · Frente 4: Contadores diarios de consumo y gasto por servicio externo (WHATSAPP, GEMINI, DIDIT, SMS).
CREATE TABLE IF NOT EXISTS public.usage_counters (
  merchant_id     TEXT NOT NULL,
  service         TEXT NOT NULL CHECK (service IN ('WHATSAPP', 'GEMINI', 'DIDIT', 'SMS')),
  day             TEXT NOT NULL,
  count           INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros BIGINT NOT NULL DEFAULT 0,
  alerted_80      BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (merchant_id, service, day)
);

CREATE INDEX IF NOT EXISTS idx_usage_counters_day_service
  ON public.usage_counters (day, service);

CREATE INDEX IF NOT EXISTS idx_usage_counters_merchant_day
  ON public.usage_counters (merchant_id, day DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.usage_counters TO kuota_core_rw;
  END IF;
END $$;
