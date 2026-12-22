-- 0046 · Cierre de brecha de privilegio mínimo para kuota_payments_rw.
--   - webhook.routes.ts registra idempotencia de Openpay vía paymentsDb en openpay_webhook_events;
--     sin GRANT explícito fallaría al activar PAYMENTS_DATABASE_URL con kuota_payments_rw.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    IF to_regclass('payments.openpay_webhook_events') IS NOT NULL THEN
      GRANT SELECT, INSERT ON payments.openpay_webhook_events TO kuota_payments_rw;
    ELSIF to_regclass('public.openpay_webhook_events') IS NOT NULL THEN
      GRANT SELECT, INSERT ON public.openpay_webhook_events TO kuota_payments_rw;
    END IF;
  END IF;
END $$;
