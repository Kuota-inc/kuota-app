// Kuota v5.4 · Motor de Conciliación Bancaria Automática en Tiempo Real
// Cruza vouchers recibidos por WhatsApp / OCR / Studio contra:
//   1. Abonos reales capturados por notificaciones Android (Yape / Plin / Bancos vía sales/ingest).
//   2. Estados de cuenta bancarios importados en CSV/JSON (BCP, BBVA, Interbank, Scotiabank, Yape, Plin).
// Incluye detección anti-fraude de vouchers duplicados/reutilizados, scoring multicriterio (0..100),
// protección ante colisiones de monto y liquidación automática de pedidos PENDING_PAYMENT + emisión de boleta SUNAT.
import { db } from '../db/database.js';
import { audit } from '../security/audit.js';
import { randomId, sha256Hex } from '../security/crypto.js';
import { formatSoles, nowIso } from '../security/time.js';
import { emitElectronicBoleta } from '../integrations/sunatBilling.js';
import { emitMerchantSync } from './paymentEventsBus.js';
import { normalizeSpanishText } from './semanticSearch.service.js';

export type PaymentChannel = 'YAPE' | 'PLIN' | 'BANK';

export interface ParsedWhatsAppVoucher {
  isVoucher: boolean;
  channel: PaymentChannel;
  bankName: string;
  amountCents: number | null;
  operationRef: string | null;
  securityCode: string | null;
  payerName: string | null;
  orderIdHint: string | null;
  fingerprint: string;
}

const VOUCHER_SIGNAL_RE = /\b(voucher|boucher|comprobante|constancia|yapee|yapeo|plinee|plineo|transferi|transferencia|ya\s+pague|pagado|abono|deposito|nro\s*op|numero\s+de\s+operacion|cod\s*(?:de\s*)?seguridad|codigo\s*(?:de\s*)?seguridad|operacion)\b/i;

function normalizeOpRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  return cleaned.length >= 3 ? cleaned.slice(0, 40) : null;
}

function normalizeSecCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/(\d{3})/);
  return m ? m[1] : null;
}

function detectChannelAndBank(text: string, fallbackChannel?: string, fallbackBank?: string): { channel: PaymentChannel; bankName: string } {
  const s = normalizeSpanishText(`${text} ${fallbackBank || ''} ${fallbackChannel || ''}`);
  if (/\byape(e|o|ar|aste)?\b/.test(s)) return { channel: 'YAPE', bankName: 'YAPE' };
  if (/\bplin(ee|eo|ear|easte)?\b/.test(s)) return { channel: 'PLIN', bankName: 'PLIN' };
  if (/\bbbva\b/.test(s)) return { channel: 'BANK', bankName: 'BBVA' };
  if (/\binterbank\b|\bibk\b/.test(s)) return { channel: 'BANK', bankName: 'INTERBANK' };
  if (/\bscotiabank\b|\bscotia\b/.test(s)) return { channel: 'BANK', bankName: 'SCOTIABANK' };
  if (/\bbcp\b/.test(s)) return { channel: 'BANK', bankName: 'BCP' };
  if (fallbackChannel === 'PLIN') return { channel: 'PLIN', bankName: fallbackBank || 'PLIN' };
  if (fallbackChannel === 'BANK') return { channel: 'BANK', bankName: fallbackBank || 'BANCO' };
  return { channel: 'YAPE', bankName: fallbackBank || 'YAPE' };
}

/** Extrae estructuradamente un voucher o confirmación de pago desde un mensaje de WhatsApp u OCR. */
export function parseWhatsAppVoucherText(rawText: string): ParsedWhatsAppVoucher {
  const text = String(rawText || '').trim();
  const hasSignal = VOUCHER_SIGNAL_RE.test(normalizeSpanishText(text));

  // Monto en soles: S/ 120.50, S/. 45, 89.90 soles
  const amountMatch =
    text.match(/(?:s\/\.?|pen)\s*([0-9]{1,6}(?:,[0-9]{3})*(?:[.,][0-9]{1,2})?)/i) ||
    text.match(/\b([0-9]{1,5}(?:[.,][0-9]{2}))\s*(?:soles|pen)\b/i);
  let amountCents: number | null = null;
  if (amountMatch) {
    const rawNum = amountMatch[1];
    // Si tiene coma de miles y punto decimal ("1,250.50"), quitar comas; si solo coma decimal ("45,50"), volverla punto
    const normalizedNum =
      rawNum.includes(',') && rawNum.includes('.')
        ? rawNum.replace(/,/g, '')
        : /,\d{1,2}$/.test(rawNum)
          ? rawNum.replace(',', '.')
          : rawNum.replace(/,/g, '');
    const val = Number(normalizedNum);
    if (Number.isFinite(val) && val >= 1 && val <= 500_000) {
      amountCents = Math.round(val * 100);
    }
  }

  // Código de seguridad Yape (3 dígitos)
  const secMatch =
    text.match(/(?:c[oó]d(?:igo)?\.?\s*(?:de\s*)?seguridad|seguridad|seg)\s*[:#-]?\s*(\d{3})\b/i);
  const securityCode = secMatch ? secMatch[1] : null;

  // Número de operación / referencia (4..20 caracteres alfanuméricos)
  const opMatch =
    text.match(/(?:nro\.?\s*op(?:eraci[oó]n)?|n[uú]mero\s*(?:de\s*)?operaci[oó]n|operaci[oó]n|op\.?|ref(?:erencia)?)\s*[:#-]?\s*([A-Z0-9-]{4,24})\b/i);
  const operationRef = opMatch
    ? normalizeOpRef(opMatch[1])
    : securityCode
      ? `SEG-${securityCode}`
      : null;

  // Pedido referenciado (ord_...)
  const ordMatch = text.match(/\b(ord_[a-z0-9_-]{6,32})\b/i);
  const orderIdHint = ordMatch ? ordMatch[1] : null;

  // Nombre del pagador ("de Juan Carlos Pérez", "titular: María López")
  const payerMatch = text.match(/(?:\b(?:de|titular|pagador|nombre)\s*[:.]?\s*)([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+){1,3})/);
  const payerName = payerMatch ? payerMatch[1].trim().slice(0, 80) : null;

  const { channel, bankName } = detectChannelAndBank(text);
  const isVoucher = Boolean(hasSignal && (amountCents !== null || operationRef !== null || securityCode !== null));

  const fpBasis = operationRef
    ? `${channel}|${amountCents ?? 0}|OP:${operationRef}`
    : securityCode
      ? `${channel}|${amountCents ?? 0}|SEG:${securityCode}`
      : `${channel}|${amountCents ?? 0}|TXT:${normalizeSpanishText(text).slice(0, 80)}`;

  return {
    isVoucher,
    channel,
    bankName,
    amountCents,
    operationRef,
    securityCode,
    payerName,
    orderIdHint,
    fingerprint: sha256Hex(fpBasis)
  };
}

export interface ParsedStatementRow {
  bank_name: string;
  channel: PaymentChannel;
  amount_cents: number;
  operation_ref: string | null;
  security_code: string | null;
  payer_name: string | null;
  description: string;
  occurred_at: string;
}

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === sep && !inQ) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parsePeruvianDateToIso(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return nowIso();
  const isoTry = new Date(s);
  if (/^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(isoTry.getTime())) return isoTry.toISOString();
  // DD/MM/YYYY [HH:MM[:SS]]
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]) - 1;
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    const hr = m[4] ? Number(m[4]) : 12;
    const min = m[5] ? Number(m[5]) : 0;
    const sec = m[6] ? Number(m[6]) : 0;
    const d = new Date(Date.UTC(year, month, day, hr + 5, min, sec)); // Lima UTC-5
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return nowIso();
}

function parseAmountSolesToCents(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? Math.round(raw * 100) : null;
  }
  const s = String(raw || '').trim();
  if (!s) return null;
  const cleaned = s.replace(/s\/\.?|pen|\s+/gi, '');
  if (cleaned.startsWith('-') || cleaned.startsWith('(')) return null; // Ignorar cargos/egresos
  const normalized =
    cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.replace(/,/g, '')
      : /,\d{1,2}$/.test(cleaned)
        ? cleaned.replace(',', '.')
        : cleaned.replace(/,/g, '');
  const val = Number(normalized);
  if (!Number.isFinite(val) || val < 0.5 || val > 500_000) return null;
  return Math.round(val * 100);
}

/** Parsea extractos bancarios CSV de BCP, BBVA, Interbank, Scotiabank, Yape o Plin (solo abonos entrantes). */
export function parseBankStatementCsv(csvText: string, defaultBank = 'BCP'): { entries: ParsedStatementRow[]; skipped: number } {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return { entries: [], skipped: 0 };

  const headerLine = lines[0];
  const sep = (headerLine.match(/;/g)?.length || 0) > (headerLine.match(/,/g)?.length || 0) ? ';' : ',';
  const headers = splitCsvLine(headerLine, sep).map((h) => normalizeSpanishText(h));

  const idxOf = (patterns: RegExp[]) => headers.findIndex((h) => patterns.some((re) => re.test(h)));
  const dateIdx = idxOf([/fecha/, /date/, /hora/]);
  const descIdx = idxOf([/descrip/, /concepto/, /detalle/, /glosa/, /movimiento/]);
  const amountIdx = idxOf([/abono/, /ingreso/, /monto/, /importe/, /credito/, /amount/]);
  const opIdx = idxOf([/operacion/, /nro op/, /referencia/, /ref/, /codigo/]);
  const payerIdx = idxOf([/pagador/, /origen/, /remitente/, /cliente/, /nombre/]);
  const bankIdx = idxOf([/banco/, /canal/, /entidad/, /medio/]);

  const entries: ParsedStatementRow[] = [];
  let skipped = 0;

  for (let i = 1; i < lines.length && entries.length < 500; i++) {
    const cols = splitCsvLine(lines[i], sep);
    const amountRaw = amountIdx >= 0 ? cols[amountIdx] : cols[2] ?? '';
    const amountCents = parseAmountSolesToCents(amountRaw);
    if (!amountCents) {
      skipped++;
      continue;
    }
    const description = (descIdx >= 0 ? cols[descIdx] : cols[1] ?? '').slice(0, 200);
    const bankCol = bankIdx >= 0 ? cols[bankIdx] : '';
    const { channel, bankName } = detectChannelAndBank(`${bankCol} ${description}`, undefined, bankCol || defaultBank);
    const rawOp = opIdx >= 0 ? cols[opIdx] : '';
    const opFromDesc = description.match(/(?:op\.?|ref\.?|seg)\s*[:#-]?\s*([A-Z0-9-]{3,24})/i)?.[1] || '';
    const operationRef = normalizeOpRef(rawOp || opFromDesc);
    const secFromDesc = description.match(/(?:seg|seguridad)\s*[:#-]?\s*(\d{3})\b/i)?.[1] || (operationRef?.startsWith('SEG-') ? operationRef.slice(4) : null);
    const payerName = (payerIdx >= 0 ? cols[payerIdx] : '').trim().slice(0, 80) || null;
    const occurredAt = parsePeruvianDateToIso(dateIdx >= 0 ? cols[dateIdx] : cols[0] ?? '');

    entries.push({
      bank_name: bankName,
      channel,
      amount_cents: amountCents,
      operation_ref: operationRef,
      security_code: normalizeSecCode(secFromDesc),
      payer_name: payerName,
      description,
      occurred_at: occurredAt
    });
  }

  return { entries, skipped };
}

function makeEntryDedupeHash(merchantId: string, entry: { channel: string; amount_cents: number; operation_ref: string | null; payer_name: string | null; occurred_at: string; description: string }): string {
  const dayKey = String(entry.occurred_at || '').slice(0, 10);
  const key = entry.operation_ref
    ? `${merchantId}|${entry.channel}|${entry.amount_cents}|OP:${entry.operation_ref}`
    : `${merchantId}|${entry.channel}|${entry.amount_cents}|${dayKey}|${normalizeSpanishText(entry.payer_name || entry.description).slice(0, 40)}`;
  return sha256Hex(key);
}

/** Importa movimientos bancarios (desde CSV, JSON o MCP) deduplicando y disparando conciliación automática en tiempo real. */
export async function importBankStatementEntries(params: {
  merchantId: string;
  source: 'CSV_IMPORT' | 'JSON_IMPORT' | 'MCP_IMPORT' | 'ANDROID_NOTIFICATION';
  entries: ParsedStatementRow[];
  saleId?: string | null;
  autoReconcile?: boolean;
}): Promise<{
  imported: number;
  duplicates: number;
  entry_ids: string[];
  reconciliation: Awaited<ReturnType<typeof reconcileMerchantPayments>> | null;
}> {
  let imported = 0;
  let duplicates = 0;
  const entryIds: string[] = [];
  const ts = nowIso();

  for (const e of params.entries.slice(0, 500)) {
    if (!Number.isFinite(e.amount_cents) || e.amount_cents < 50) continue;
    const dedupeHash = makeEntryDedupeHash(params.merchantId, e);
    const id = randomId('bke', 8);
    const res = await db
      .prepare(
        `INSERT INTO bank_statement_entries
           (id, merchant_id, source, bank_name, channel, amount_cents, currency, operation_ref, security_code, payer_name, description, occurred_at, dedupe_hash, sale_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PEN', ?, ?, ?, ?, ?, ?, ?, 'UNMATCHED', ?)
         ON CONFLICT (merchant_id, dedupe_hash) DO NOTHING`
      )
      .run(
        id,
        params.merchantId,
        params.source,
        String(e.bank_name || e.channel || 'YAPE').toUpperCase().slice(0, 24),
        e.channel,
        Math.round(e.amount_cents),
        e.operation_ref,
        e.security_code,
        e.payer_name,
        String(e.description || '').slice(0, 200),
        e.occurred_at || ts,
        dedupeHash,
        params.saleId ?? null,
        ts
      );
    if (res.changes > 0) {
      imported++;
      entryIds.push(id);
    } else {
      duplicates++;
    }
  }

  let reconciliation: Awaited<ReturnType<typeof reconcileMerchantPayments>> | null = null;
  if (params.autoReconcile !== false && imported > 0) {
    reconciliation = await reconcileMerchantPayments(params.merchantId);
  }
  if (imported > 0) {
    emitMerchantSync(params.merchantId, 'sales', 'reconciliation.statement_imported', `${imported}`, 'agent');
  }
  return { imported, duplicates, entry_ids: entryIds, reconciliation };
}

/** Refleja automáticamente una notificación Android validada (Yape/Plin/Banco) en el libro bancario y cruza vouchers en vivo. */
export async function recordBankNotificationEntry(params: {
  merchantId: string;
  saleId: string;
  channel: PaymentChannel;
  amountCents: number;
  operationRef: string | null;
  securityCode?: string | null;
  payerName: string | null;
  description: string;
  occurredAt: string;
}): Promise<void> {
  const secCode =
    normalizeSecCode(params.securityCode) ||
    (params.operationRef?.startsWith('SEG-') ? normalizeSecCode(params.operationRef.slice(4)) : null);
  await importBankStatementEntries({
    merchantId: params.merchantId,
    source: 'ANDROID_NOTIFICATION',
    saleId: params.saleId,
    autoReconcile: true,
    entries: [
      {
        bank_name: params.channel,
        channel: params.channel,
        amount_cents: params.amountCents,
        operation_ref: normalizeOpRef(params.operationRef),
        security_code: secCode,
        payer_name: params.payerName,
        description: params.description,
        occurred_at: params.occurredAt
      }
    ]
  }).catch(() => {});
}

function nameTokenOverlap(a: string | null | undefined, b: string | null | undefined): number {
  const ta = normalizeSpanishText(a || '').split(' ').filter((w) => w.length >= 2);
  const tb = normalizeSpanishText(b || '').split(' ').filter((w) => w.length >= 2);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setB = new Set(tb);
  const hits = ta.filter((w) => setB.has(w)).length;
  return hits / Math.max(ta.length, tb.length);
}

function scoreVoucherVsEntry(v: Record<string, any>, e: Record<string, any>): { score: number; reasons: string[]; exactRef: boolean } {
  let score = 0;
  const reasons: string[] = [];
  let exactRef = false;

  if (Number(v.amount_cents) !== Number(e.amount_cents)) {
    return { score: 0, reasons: [], exactRef: false };
  }
  score += 45;
  reasons.push('monto exacto');

  const vOp = normalizeOpRef(v.operation_ref);
  const eOp = normalizeOpRef(e.operation_ref);
  const vSec = normalizeSecCode(v.security_code) || (vOp?.startsWith('SEG-') ? vOp.slice(4) : null);
  const eSec = normalizeSecCode(e.security_code) || (eOp?.startsWith('SEG-') ? eOp.slice(4) : null);

  if (vOp && eOp && vOp === eOp) {
    score += 35;
    exactRef = true;
    reasons.push(`nro operación ${vOp}`);
  } else if (vSec && eSec && vSec === eSec) {
    score += 35;
    exactRef = true;
    reasons.push(`cód. seguridad ${vSec}`);
  }

  if (String(v.channel || '').toUpperCase() === String(e.channel || '').toUpperCase()) {
    score += 10;
    reasons.push(`canal ${e.channel}`);
  }

  const vTime = new Date(String(v.created_at || nowIso())).getTime();
  const eTime = new Date(String(e.occurred_at || nowIso())).getTime();
  const diffMin = Math.abs(vTime - eTime) / 60_000;
  if (diffMin <= 15) {
    score += 10;
    reasons.push('misma ventana (<15 min)');
  } else if (diffMin <= 120) {
    score += 5;
    reasons.push('misma ventana (<2 h)');
  } else if (diffMin <= 1440) {
    score += 2;
  }

  const overlap = nameTokenOverlap(v.payer_name, e.payer_name);
  if (overlap >= 0.5) {
    score += 10;
    reasons.push('nombre pagador');
  } else if (overlap > 0) {
    score += 5;
  }

  return { score: Math.min(100, score), reasons, exactRef };
}

/** Liquida un pedido PENDING_PAYMENT vinculado al voucher conciliado y emite boleta SUNAT si el comercio es formal. */
async function settleOrderFromReconciledVoucher(merchantId: string, voucher: Record<string, any>, entry: Record<string, any> | null): Promise<string | null> {
  // SEC-01: exigir coincidencia exacta del monto conciliado antes de liquidar cualquier pedido.
  const reconciledAmountCents = Number(entry?.amount_cents ?? voucher.amount_cents ?? 0);
  if (!Number.isFinite(reconciledAmountCents) || reconciledAmountCents <= 0) return null;

  let order: Record<string, any> | undefined;
  if (voucher.order_id) {
    order = (await db
      .prepare("SELECT * FROM store_orders WHERE id = ? AND merchant_id = ? AND status = 'PENDING_PAYMENT' AND total_cents = ? LIMIT 1")
      .get(voucher.order_id, merchantId, reconciledAmountCents)) as Record<string, any> | undefined;
    // Para vouchers enviados por WhatsApp, verificar también que el celular coincida cuando el pedido tiene buyer_phone.
    if (order && voucher.source === 'WHATSAPP' && order.buyer_phone && voucher.customer_phone) {
      const ordPhone9 = String(order.buyer_phone).replace(/\D/g, '').slice(-9);
      const vPhone9 = String(voucher.customer_phone).replace(/\D/g, '').slice(-9);
      if (ordPhone9.length === 9 && vPhone9.length === 9 && ordPhone9 !== vPhone9) {
        order = undefined;
      }
    }
  }
  if (!order && voucher.customer_phone) {
    const phone9 = String(voucher.customer_phone).replace(/\D/g, '').slice(-9);
    if (phone9.length === 9) {
      const candidates = (await db
        .prepare(
          `SELECT * FROM store_orders
           WHERE merchant_id = ? AND status = 'PENDING_PAYMENT' AND total_cents = ?
             AND right(regexp_replace(coalesce(buyer_phone, ''), '[^0-9]', '', 'g'), 9) = ?
           ORDER BY created_at DESC LIMIT 2`
        )
        .all(merchantId, reconciledAmountCents, phone9)) as Array<Record<string, any>>;
      if (candidates.length === 1) order = candidates[0];
    }
  }
  if (!order) return null;

  const ts = nowIso();
  // SEC-01 / CORE-17: reclamar atómicamente el pedido a PAID ANTES de emitir boleta SUNAT o descontar stock.
  const upd = await db
    .prepare(
      `UPDATE store_orders
       SET status = 'PAID', sale_id = COALESCE(?, sale_id), paid_at = COALESCE(paid_at, ?)
       WHERE id = ? AND merchant_id = ? AND status = 'PENDING_PAYMENT' AND total_cents = ?`
    )
    .run(entry?.sale_id ?? null, ts, order.id, merchantId, reconciledAmountCents);

  if (upd.changes !== 1) return null;

  const items: Array<{ product_id?: string; qty?: number }> = (() => {
    try { return JSON.parse(String(order.items_json || '[]')); } catch { return []; }
  })();
  for (const it of items) {
    if (!it.product_id || !it.qty) continue;
    await db
      .prepare(
        `UPDATE store_products
         SET reserved_stock = GREATEST(0, COALESCE(reserved_stock, 0) - ?),
             stock = CASE WHEN stock IS NULL THEN NULL ELSE GREATEST(0, stock - ?) END,
             updated_at = ?
         WHERE product_id = ? AND merchant_id = ?`
      )
      .run(it.qty, it.qty, ts, it.product_id, merchantId);
  }

  const merchantRow = (await db
    .prepare('SELECT id, ruc, ruc_verified, business_name, address, billing_series, billing_enabled, ose_api_url, ose_api_token_enc FROM merchant_profiles WHERE id = ?')
    .get(merchantId)) as Record<string, any> | undefined;

  let boletaNumber: string | null = order.boleta_number ?? null;
  if (!boletaNumber && merchantRow?.ruc_verified === true && merchantRow.ruc && merchantRow.billing_enabled !== false) {
    const series = String(merchantRow.billing_series || 'B001').toUpperCase().slice(0, 4);
    const correlative = await db.tx(async () => {
      await db.lock(`boleta:${merchantId}:${series}`);
      const seqRow = (await db
        .prepare('SELECT coalesce(max(correlative), 0) + 1 AS next_num FROM electronic_receipts WHERE merchant_id = ? AND series = ?')
        .get(merchantId, series)) as { next_num: number } | undefined;
      return Number(seqRow?.next_num || 1);
    });
    boletaNumber = `${series}-${String(correlative).padStart(6, '0')}`;
    const igvCents = Math.round(Number(order.total_cents) - Number(order.total_cents) / 1.18);
    const emission = await emitElectronicBoleta({
      merchantRuc: String(merchantRow.ruc),
      merchantName: String(merchantRow.business_name || 'Comercio Kuota'),
      merchantAddress: merchantRow.address ?? null,
      series,
      correlative,
      customerName: String(order.buyer_name || voucher.payer_name || 'Cliente Kuota'),
      concept: `Pedido ${order.id} conciliado automáticamente`,
      amountCents: Number(order.total_cents),
      issuedAtIso: ts,
      merchantOse: { apiUrl: merchantRow.ose_api_url, apiTokenEnc: merchantRow.ose_api_token_enc }
    });
    await db
      .prepare(
        `INSERT INTO electronic_receipts
           (id, merchant_id, payment_link_id, sale_id, receipt_type, series, correlative, number, customer_name, customer_phone, concept, amount_cents, igv_cents, currency, issuer_ruc, issuer_name, provider_status, sunat_hash, pdf_url, xml_url, ose_provider, sunat_accepted, sent_via_whatsapp, issued_at)
         VALUES (?, ?, NULL, ?, 'BOLETA', ?, ?, ?, ?, ?, ?, ?, ?, 'PEN', ?, ?, ?, ?, ?, ?, ?, ?, FALSE, ?)`
      )
      .run(
        randomId('bol', 8),
        merchantId,
        entry?.sale_id ?? null,
        series,
        correlative,
        boletaNumber,
        String(order.buyer_name || voucher.payer_name || 'Cliente Kuota'),
        order.buyer_phone ?? voucher.customer_phone ?? null,
        `Pedido ${order.id} conciliado`,
        Number(order.total_cents),
        igvCents,
        String(merchantRow.ruc),
        String(merchantRow.business_name || 'Comercio Kuota'),
        emission.status,
        emission.sunat_hash,
        emission.pdf_url,
        emission.xml_url,
        emission.provider,
        emission.sunat_accepted,
        ts
      );
    await db
      .prepare('UPDATE store_orders SET boleta_number = COALESCE(?, boleta_number) WHERE id = ? AND merchant_id = ?')
      .run(boletaNumber, order.id, merchantId);
  }

  emitMerchantSync(merchantId, 'orders', 'order.paid_reconciled', String(order.id), 'agent');
  return String(order.id);
}

/** Ejecuta el motor de conciliación multicriterio para todos los vouchers abiertos del comercio. */
export async function reconcileMerchantPayments(merchantId: string): Promise<{
  auto_matched: number;
  needs_review: number;
  unmatched: number;
  settled_orders: string[];
}> {
  const vouchers = (await db
    .prepare(
      `SELECT * FROM payment_vouchers
       WHERE merchant_id = ? AND status IN ('UNMATCHED', 'NEEDS_REVIEW')
       ORDER BY created_at ASC LIMIT 100`
    )
    .all(merchantId)) as Array<Record<string, any>>;

  const entries = (await db
    .prepare(
      `SELECT * FROM bank_statement_entries
       WHERE merchant_id = ? AND status = 'UNMATCHED'
       ORDER BY occurred_at DESC LIMIT 200`
    )
    .all(merchantId)) as Array<Record<string, any>>;

  const usedEntryIds = new Set<string>();
  let autoMatched = 0;
  let needsReview = 0;
  let unmatched = 0;
  const settledOrders: string[] = [];
  const ts = nowIso();

  for (const v of vouchers) {
    const scored = entries
      .filter((e) => !usedEntryIds.has(e.id))
      .map((e) => ({ entry: e, ...scoreVoucherVsEntry(v, e) }))
      .filter((x) => x.score >= 45)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      unmatched++;
      continue;
    }

    const best = scored[0];
    const second = scored[1];
    const ambiguousTie = Boolean(second && second.score === best.score && !best.exactRef);

    if (best.score >= 80 && !ambiguousTie) {
      usedEntryIds.add(best.entry.id);
      // SEC-01: reclamar atómicamente el movimiento y el voucher con guardas de estado para impedir doble cruce concurrente.
      const claimedMatch = await db.tx(async () => {
        await db.lock(`recon:${merchantId}`);
        const eUpd = await db
          .prepare(
            `UPDATE bank_statement_entries
             SET status = 'MATCHED', matched_voucher_id = ?, matched_order_id = COALESCE(?, matched_order_id)
             WHERE id = ? AND merchant_id = ? AND status = 'UNMATCHED'`
          )
          .run(v.id, v.order_id ?? null, best.entry.id, merchantId);
        if (eUpd.changes !== 1) return false;
        const vUpd = await db
          .prepare(
            `UPDATE payment_vouchers
             SET status = 'AUTO_MATCHED', confidence_score = ?, match_reason = ?, matched_entry_id = ?, matched_sale_id = ?, reconciled_at = ?
             WHERE id = ? AND merchant_id = ? AND status IN ('UNMATCHED', 'NEEDS_REVIEW')`
          )
          .run(best.score, best.reasons.join(' + '), best.entry.id, best.entry.sale_id ?? null, ts, v.id, merchantId);
        if (vUpd.changes !== 1) {
          throw new Error('VOUCHER_ALREADY_CLAIMED');
        }
        return true;
      }).catch(() => false);
      if (!claimedMatch) continue;

      const settledOrderId = await settleOrderFromReconciledVoucher(merchantId, v, best.entry);
      if (settledOrderId) {
        settledOrders.push(settledOrderId);
        await db.prepare('UPDATE payment_vouchers SET order_id = COALESCE(order_id, ?) WHERE id = ? AND merchant_id = ?').run(settledOrderId, v.id, merchantId);
        await db.prepare('UPDATE bank_statement_entries SET matched_order_id = COALESCE(?, matched_order_id) WHERE id = ? AND merchant_id = ?').run(settledOrderId, best.entry.id, merchantId);
      }

      await db
        .prepare("INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'RECONCILIATION_MATCHED', ?, ?, ?, ?)")
        .run(
          randomId('ntf', 8),
          merchantId,
          `Voucher conciliado: ${formatSoles(Number(v.amount_cents))}`,
          `Cruce automático (${best.score}%) por ${best.reasons.join(', ')}.${settledOrderId ? ` Pedido ${settledOrderId} marcado como pagado.` : ''}`,
          v.id,
          ts
        )
        .catch(() => {});

      autoMatched++;
    } else if (best.score >= 50) {
      const reasonText = ambiguousTie
        ? `Posible empate entre ${scored.length} abonos de ${formatSoles(Number(v.amount_cents))}: requiere revisión`
        : `Coincidencia parcial (${best.score}%): ${best.reasons.join(' + ')}`;
      await db
        .prepare("UPDATE payment_vouchers SET status = 'NEEDS_REVIEW', confidence_score = ?, match_reason = ? WHERE id = ? AND merchant_id = ?")
        .run(best.score, reasonText, v.id, merchantId);
      needsReview++;
    } else {
      unmatched++;
    }
  }

  if (autoMatched > 0) {
    emitMerchantSync(merchantId, 'sales', 'reconciliation.auto_matched', `${autoMatched}`, 'agent');
  }

  return { auto_matched: autoMatched, needs_review: needsReview, unmatched, settled_orders: settledOrders };
}

/** Registra un voucher (de WhatsApp, OCR Visión o Studio), detecta fraude por voucher o screenshot duplicado y dispara cruce en vivo. */
export async function ingestPaymentVoucher(params: {
  merchantId: string;
  source: 'WHATSAPP' | 'STUDIO' | 'APP_OCR' | 'MCP';
  rawText?: string;
  channel?: PaymentChannel;
  amountCents?: number | null;
  operationRef?: string | null;
  securityCode?: string | null;
  payerName?: string | null;
  customerPhone?: string | null;
  orderId?: string | null;
  conversationId?: string | null;
  imageUrl?: string | null;
  imageSha256?: string | null;
  ocrProvider?: string | null;
  ocrRawJson?: Record<string, unknown> | null;
}): Promise<{
  voucher: Record<string, any>;
  duplicate_fraud_alert: boolean;
  reconciled_order_id: string | null;
}> {
  const parsed = params.rawText ? parseWhatsAppVoucherText(params.rawText) : null;
  const amountCents = params.amountCents && params.amountCents > 0 ? Math.round(params.amountCents) : parsed?.amountCents ?? 0;
  if (amountCents < 100) {
    throw Object.assign(new Error('No se pudo identificar un monto válido (>= S/ 1.00) en el voucher.'), { status: 422, code: 'VOUCHER_AMOUNT_REQUIRED' });
  }

  const channel: PaymentChannel = params.channel ?? parsed?.channel ?? 'YAPE';
  const securityCode = normalizeSecCode(params.securityCode) ?? parsed?.securityCode ?? null;
  const operationRef = normalizeOpRef(params.operationRef) ?? parsed?.operationRef ?? (securityCode ? `SEG-${securityCode}` : null);
  const payerName = (params.payerName?.trim() || parsed?.payerName || null)?.slice(0, 80) ?? null;
  const orderId = params.orderId?.trim() || parsed?.orderIdHint || null;
  const rawText = String(params.rawText || '').slice(0, 500);
  const imageSha256 = typeof params.imageSha256 === 'string' && params.imageSha256.trim().length >= 16 ? params.imageSha256.trim().slice(0, 128) : null;
  const ocrProvider = typeof params.ocrProvider === 'string' && params.ocrProvider.trim() ? params.ocrProvider.trim().slice(0, 32) : 'TEXT_PARSER';
  const ocrRawJsonStr = params.ocrRawJson ? JSON.stringify(params.ocrRawJson).slice(0, 2000) : null;

  const fpBasis = operationRef
    ? `${channel}|${amountCents}|OP:${operationRef}`
    : securityCode
      ? `${channel}|${amountCents}|SEG:${securityCode}`
      : imageSha256
        ? `${channel}|${amountCents}|IMG:${imageSha256}`
        : `${channel}|${amountCents}|TXT:${normalizeSpanishText(rawText || payerName || String(Date.now())).slice(0, 80)}`;
  const fingerprint = sha256Hex(fpBasis);
  const ts = nowIso();

  // Detección anti-fraude: ¿mismo nro de operación, mismo fingerprint o EXACTAMENTE la misma captura de pantalla (image_sha256)?
  const duplicateRow = (await db
    .prepare(
      `SELECT id, status, order_id, image_sha256, created_at FROM payment_vouchers
       WHERE merchant_id = ?
         AND status IN ('AUTO_MATCHED', 'MANUAL_MATCHED', 'NEEDS_REVIEW', 'UNMATCHED')
         AND (
           voucher_fingerprint = ?
           OR (operation_ref IS NOT NULL AND operation_ref = ?)
           OR (image_sha256 IS NOT NULL AND image_sha256 = ?)
         )
       LIMIT 1`
    )
    .get(params.merchantId, fingerprint, operationRef ?? '__NONE__', imageSha256 ?? '__NONE__')) as Record<string, any> | undefined;

  const voucherId = randomId('vch', 8);
  const initialStatus = duplicateRow ? 'DUPLICATE_SUSPECT' : 'UNMATCHED';
  const dupByImage = Boolean(duplicateRow && imageSha256 && duplicateRow.image_sha256 === imageSha256);
  const initialReason = duplicateRow
    ? dupByImage
      ? `Alerta anti-fraude: esta captura de pantalla exacta ya fue enviada en ${duplicateRow.id}`
      : `Alerta de voucher duplicado: coincide con ${duplicateRow.id} (${operationRef || 'misma huella'})`
    : null;

  await db
    .prepare(
      `INSERT INTO payment_vouchers
         (id, merchant_id, source, channel, amount_cents, operation_ref, security_code, payer_name, customer_phone, order_id, conversation_id, raw_text, image_url, image_sha256, ocr_provider, ocr_raw_json, voucher_fingerprint, status, confidence_score, match_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
    .run(
      voucherId,
      params.merchantId,
      params.source,
      channel,
      amountCents,
      operationRef,
      securityCode,
      payerName,
      params.customerPhone ?? null,
      orderId,
      params.conversationId ?? null,
      rawText,
      params.imageUrl ?? null,
      imageSha256,
      ocrProvider,
      ocrRawJsonStr,
      fingerprint,
      initialStatus,
      initialReason,
      ts
    );

  if (duplicateRow) {
    await db
      .prepare("INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'VOUCHER_DUPLICATE_ALERT', ?, ?, ?, ?)")
      .run(
        randomId('ntf', 8),
        params.merchantId,
        `Alerta: posible voucher duplicado (${formatSoles(amountCents)})`,
        `El comprobante ${operationRef || voucherId} ya había sido registrado en ${duplicateRow.id}. No entregues mercadería sin verificar tu app bancaria.`,
        voucherId,
        ts
      )
      .catch(() => {});
    await audit({
      actorType: 'SYSTEM',
      actorId: params.merchantId,
      action: 'VOUCHER_DUPLICATE_DETECTED',
      target: voucherId,
      result: 'DENIED',
      details: { existing_voucher_id: duplicateRow.id, operation_ref: operationRef, amount_cents: amountCents }
    });
    const saved = (await db.prepare('SELECT * FROM payment_vouchers WHERE id = ?').get(voucherId)) as Record<string, any>;
    return { voucher: saved, duplicate_fraud_alert: true, reconciled_order_id: null };
  }

  const run = await reconcileMerchantPayments(params.merchantId);
  const updated = (await db.prepare('SELECT * FROM payment_vouchers WHERE id = ?').get(voucherId)) as Record<string, any>;
  return {
    voucher: updated,
    duplicate_fraud_alert: false,
    reconciled_order_id: run.settled_orders[0] ?? (updated.status === 'AUTO_MATCHED' ? updated.order_id ?? null : null)
  };
}

/** Aprueba manualmente un voucher (enlazando un abono bancario opcional) y liquida su pedido si está pendiente. */
export async function approveVoucherManually(merchantId: string, voucherId: string, entryId?: string | null): Promise<{ ok: true; voucher: Record<string, any>; settled_order_id: string | null } | { ok: false; status: number; code: string; message: string }> {
  const v = (await db.prepare('SELECT * FROM payment_vouchers WHERE id = ? AND merchant_id = ?').get(voucherId, merchantId)) as Record<string, any> | undefined;
  if (!v) return { ok: false, status: 404, code: 'VOUCHER_NOT_FOUND', message: 'Voucher no encontrado.' };
  if (v.status === 'AUTO_MATCHED' || v.status === 'MANUAL_MATCHED') {
    return { ok: true, voucher: v, settled_order_id: v.order_id ?? null };
  }
  let entry: Record<string, any> | null = null;
  if (entryId) {
    entry = ((await db.prepare('SELECT * FROM bank_statement_entries WHERE id = ? AND merchant_id = ?').get(entryId, merchantId)) as Record<string, any> | undefined) ?? null;
  }
  const ts = nowIso();
  const settledOrderId = await settleOrderFromReconciledVoucher(merchantId, v, entry);
  await db.tx(async () => {
    await db
      .prepare(
        `UPDATE payment_vouchers
         SET status = 'MANUAL_MATCHED', confidence_score = 100, match_reason = 'Aprobado manualmente por el comercio',
             matched_entry_id = COALESCE(?, matched_entry_id), order_id = COALESCE(order_id, ?), reconciled_at = ?
         WHERE id = ? AND merchant_id = ?`
      )
      .run(entry?.id ?? null, settledOrderId, ts, voucherId, merchantId);
    if (entry?.id) {
      await db
        .prepare("UPDATE bank_statement_entries SET status = 'MATCHED', matched_voucher_id = ?, matched_order_id = COALESCE(?, matched_order_id) WHERE id = ? AND merchant_id = ?")
        .run(voucherId, settledOrderId ?? v.order_id ?? null, entry.id, merchantId);
    }
  });
  const updated = (await db.prepare('SELECT * FROM payment_vouchers WHERE id = ?').get(voucherId)) as Record<string, any>;
  emitMerchantSync(merchantId, 'sales', 'reconciliation.manual_approved', voucherId, 'studio');
  return { ok: true, voucher: updated, settled_order_id: settledOrderId };
}

/** Rechaza un voucher sospechoso o inválido. */
export async function rejectVoucherManually(merchantId: string, voucherId: string, reason = 'No figura abono en cuenta bancaria'): Promise<{ ok: true; voucher: Record<string, any> } | { ok: false; status: number; code: string; message: string }> {
  const upd = await db
    .prepare("UPDATE payment_vouchers SET status = 'REJECTED', rejected_reason = ? WHERE id = ? AND merchant_id = ? RETURNING *")
    .get(reason.slice(0, 180), voucherId, merchantId) as Record<string, any> | undefined;
  if (!upd) return { ok: false, status: 404, code: 'VOUCHER_NOT_FOUND', message: 'Voucher no encontrado.' };
  emitMerchantSync(merchantId, 'sales', 'reconciliation.rejected', voucherId, 'studio');
  return { ok: true, voucher: upd };
}

/** Devuelve el tablero completo de conciliación bancaria en tiempo real para el comercio (App, Studio y MCP). */
export async function getMerchantReconciliationOverview(merchantId: string) {
  const stats = (await db
    .prepare(
      `SELECT
         count(*) FILTER (WHERE status IN ('AUTO_MATCHED', 'MANUAL_MATCHED'))::int AS matched_count,
         count(*) FILTER (WHERE status = 'AUTO_MATCHED')::int AS auto_matched_count,
         count(*) FILTER (WHERE status = 'NEEDS_REVIEW')::int AS needs_review_count,
         count(*) FILTER (WHERE status = 'UNMATCHED')::int AS unmatched_count,
         count(*) FILTER (WHERE status = 'DUPLICATE_SUSPECT')::int AS duplicate_alerts_count,
         count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_count,
         coalesce(sum(amount_cents) FILTER (WHERE status IN ('AUTO_MATCHED', 'MANUAL_MATCHED')), 0)::bigint AS reconciled_cents,
         coalesce(sum(amount_cents) FILTER (WHERE status IN ('UNMATCHED', 'NEEDS_REVIEW')), 0)::bigint AS pending_cents
       FROM payment_vouchers
       WHERE merchant_id = ?`
    )
    .get(merchantId)) as Record<string, any>;

  const bankStats = (await db
    .prepare(
      `SELECT
         count(*)::int AS total_entries,
         count(*) FILTER (WHERE status = 'MATCHED')::int AS matched_entries,
         count(*) FILTER (WHERE status = 'UNMATCHED')::int AS unmatched_entries,
         coalesce(sum(amount_cents), 0)::bigint AS total_bank_cents
       FROM bank_statement_entries
       WHERE merchant_id = ?`
    )
    .get(merchantId)) as Record<string, any>;

  const vouchers = (await db
    .prepare('SELECT * FROM payment_vouchers WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 40')
    .all(merchantId)) as Array<Record<string, any>>;

  const bankEntries = (await db
    .prepare('SELECT * FROM bank_statement_entries WHERE merchant_id = ? ORDER BY occurred_at DESC LIMIT 40')
    .all(merchantId)) as Array<Record<string, any>>;

  return {
    summary: {
      matched_count: Number(stats?.matched_count || 0),
      auto_matched_count: Number(stats?.auto_matched_count || 0),
      needs_review_count: Number(stats?.needs_review_count || 0),
      unmatched_count: Number(stats?.unmatched_count || 0),
      duplicate_alerts_count: Number(stats?.duplicate_alerts_count || 0),
      rejected_count: Number(stats?.rejected_count || 0),
      reconciled_cents: Number(stats?.reconciled_cents || 0),
      pending_cents: Number(stats?.pending_cents || 0),
      bank_total_entries: Number(bankStats?.total_entries || 0),
      bank_matched_entries: Number(bankStats?.matched_entries || 0),
      bank_unmatched_entries: Number(bankStats?.unmatched_entries || 0),
      bank_total_cents: Number(bankStats?.total_bank_cents || 0)
    },
    vouchers,
    bank_entries: bankEntries
  };
}
