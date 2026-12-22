-- 0047 · Cierre total del aislamiento bidireccional (kuota_core_rw vs kuota_payments_rw).
--   - didit_session_log fue creada en el esquema payments (search_path=payments,public);
--     diditGuard.ts pasa a usar paymentsDb y kuota_payments_rw recibe SELECT/INSERT explícitos.
--   - Así coreDb (kuota_core_rw) queda 100 % libre de accesos al esquema payments.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_payments_rw') THEN
    IF to_regclass('payments.didit_session_log') IS NOT NULL THEN
      GRANT SELECT, INSERT ON payments.didit_session_log TO kuota_payments_rw;
    ELSIF to_regclass('public.didit_session_log') IS NOT NULL THEN
      GRANT SELECT, INSERT ON public.didit_session_log TO kuota_payments_rw;
    END IF;
  END IF;
END $$;
