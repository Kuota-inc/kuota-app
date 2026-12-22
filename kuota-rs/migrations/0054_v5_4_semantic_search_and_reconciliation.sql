-- Kuota v5.4 · Búsqueda Semántica Vectorial Híbrida en PostgreSQL + Motor de Conciliación Bancaria en Tiempo Real
-- 1. store_product_embeddings + función SQL kuota_cosine_sim + índice GIN tsvector español (compatible 100% con PG 16/18 y pgvector opcional).
-- 2. bank_statement_entries + payment_vouchers para cruzar vouchers de WhatsApp/OCR contra abonos Yape/Plin y estados de cuenta bancarios.

DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS pg_trgm; EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS vector; EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.kuota_cosine_sim(a DOUBLE PRECISION[], b DOUBLE PRECISION[])
RETURNS DOUBLE PRECISION
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
  SELECT COALESCE(SUM(x * y), 0.0)
  FROM unnest(a, b) AS t(x, y);
$$;

CREATE TABLE IF NOT EXISTS public.store_product_embeddings (
  product_id TEXT PRIMARY KEY REFERENCES public.products(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  model TEXT NOT NULL DEFAULT 'kuota-es-pe-hybrid-128',
  dimensions INTEGER NOT NULL DEFAULT 128,
  embedding DOUBLE PRECISION[] NOT NULL,
  search_text TEXT NOT NULL,
  search_tsv TSVECTOR,
  concepts_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_store_prod_emb_merchant ON public.store_product_embeddings (merchant_id);
CREATE INDEX IF NOT EXISTS idx_store_prod_emb_tsv ON public.store_product_embeddings USING GIN (search_tsv);

CREATE TABLE IF NOT EXISTS public.bank_statement_entries (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  source TEXT NOT NULL DEFAULT 'CSV_IMPORT',
  bank_name TEXT NOT NULL DEFAULT 'YAPE',
  channel TEXT NOT NULL DEFAULT 'YAPE',
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'PEN',
  operation_ref TEXT,
  security_code TEXT,
  payer_name TEXT,
  description TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  dedupe_hash TEXT NOT NULL,
  sale_id TEXT,
  status TEXT NOT NULL DEFAULT 'UNMATCHED',
  matched_voucher_id TEXT,
  matched_order_id TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_entries_merchant_dedupe ON public.bank_statement_entries (merchant_id, dedupe_hash);
CREATE INDEX IF NOT EXISTS idx_bank_entries_merchant_status ON public.bank_statement_entries (merchant_id, status, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_bank_entries_merchant_amount ON public.bank_statement_entries (merchant_id, amount_cents, status);

CREATE TABLE IF NOT EXISTS public.payment_vouchers (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES public.merchant_profiles(id),
  source TEXT NOT NULL DEFAULT 'WHATSAPP',
  channel TEXT NOT NULL DEFAULT 'YAPE',
  amount_cents INTEGER NOT NULL,
  operation_ref TEXT,
  security_code TEXT,
  payer_name TEXT,
  customer_phone TEXT,
  order_id TEXT,
  conversation_id TEXT,
  raw_text TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  voucher_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'UNMATCHED',
  confidence_score INTEGER NOT NULL DEFAULT 0,
  match_reason TEXT,
  matched_entry_id TEXT REFERENCES public.bank_statement_entries(id),
  matched_sale_id TEXT,
  reconciled_at TEXT,
  rejected_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_vouchers_merchant_status ON public.payment_vouchers (merchant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_merchant_fp ON public.payment_vouchers (merchant_id, voucher_fingerprint);
CREATE INDEX IF NOT EXISTS idx_payment_vouchers_merchant_opref ON public.payment_vouchers (merchant_id, operation_ref);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.store_product_embeddings TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bank_statement_entries TO kuota_core_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payment_vouchers TO kuota_core_rw;
GRANT EXECUTE ON FUNCTION public.kuota_cosine_sim(DOUBLE PRECISION[], DOUBLE PRECISION[]) TO kuota_core_rw;
