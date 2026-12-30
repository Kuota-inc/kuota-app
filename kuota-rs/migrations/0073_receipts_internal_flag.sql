-- 0073 · Frente 5: Marcar comprobantes internos en electronic_receipts cuando NUBEFACT_API_URL está vacío.
-- No altera ni rompe la numeración correlativa de boletas.

ALTER TABLE public.electronic_receipts
  ADD COLUMN IF NOT EXISTS is_internal BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE public.electronic_receipts
SET is_internal = TRUE
WHERE sunat_accepted = FALSE
   OR UPPER(COALESCE(ose_provider, '')) IN ('INTERNAL', 'SANDBOX')
   OR UPPER(COALESCE(provider_status, '')) IN ('COMPROBANTE_INTERNO', 'SIMULADA_SANDBOX');

CREATE OR REPLACE FUNCTION public.sync_electronic_receipt_is_internal()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.sunat_accepted = FALSE
     OR UPPER(COALESCE(NEW.ose_provider, '')) IN ('INTERNAL', 'SANDBOX')
     OR UPPER(COALESCE(NEW.provider_status, '')) IN ('COMPROBANTE_INTERNO', 'SIMULADA_SANDBOX') THEN
    NEW.is_internal := TRUE;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_electronic_receipts_is_internal ON public.electronic_receipts;
CREATE TRIGGER trg_electronic_receipts_is_internal
  BEFORE INSERT OR UPDATE ON public.electronic_receipts
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_electronic_receipt_is_internal();
