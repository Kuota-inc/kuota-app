-- 0065 · Estado durable del ecosistema 100 % Rust (v5.24.0)
-- Almacena documentos JSONB versionados de todas las superficies de Kuota Rust
-- (Studio themes, Growth campañas/leads, Office reclamos/KYC, Contenido posts,
--  CX llamadas/turnos voz, Archify auditorías, productos, órdenes, links y ventas)
-- con privilegio mínimo GRANT para kuota_core_rw.

CREATE TABLE IF NOT EXISTS public.kuota_rust_documents (
  collection TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (collection, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_kuota_rust_docs_collection
  ON public.kuota_rust_documents (collection, updated_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuota_core_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.kuota_rust_documents TO kuota_core_rw;
  END IF;
END $$;
