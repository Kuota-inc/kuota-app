// Kuota v5.0 · Mandatos Delegados AP2 (Agent Payments Protocol) firmados con HMAC-SHA256.
// Permite a compradores Kuota autorizar pagos delegados con tope por pedido, tope mensual,
// categorías/comercios permitidos y revocación inmediata en 1 toque.
import crypto from 'node:crypto';
import { db } from '../db/database.js';
import { secrets } from '../security/config.js';
import { randomId } from '../security/crypto.js';
import { nowIso } from '../security/time.js';

export interface Ap2MandatePayload {
  protocol: 'ap2/2026-01';
  mandate_id: string;
  buyer_id: string;
  connector_id: string | null;
  max_per_order_cents: number;
  monthly_limit_cents: number;
  allowed_categories: string[];
  allowed_merchants: string[];
  payment_rail: 'KUOTA_BALANCE' | 'PAY360_COUPON';
  issued_at: string;
  expires_at: string;
}

function ap2SigningKey(): string {
  // Deriva clave dedicada para mandatos AP2 desde el secreto de firma/sesión del servidor
  const base = process.env.KUOTA_AP2_SECRET || secrets.linkSigningKey || secrets.sessionSecret;
  return crypto.createHmac('sha256', base).update('kuota:ap2:mandate:v1').digest('hex');
}

export function canonicalizeAp2Mandate(payload: Ap2MandatePayload): string {
  return JSON.stringify({
    protocol: payload.protocol,
    mandate_id: payload.mandate_id,
    buyer_id: payload.buyer_id,
    connector_id: payload.connector_id,
    max_per_order_cents: payload.max_per_order_cents,
    monthly_limit_cents: payload.monthly_limit_cents,
    allowed_categories: [...payload.allowed_categories].sort(),
    allowed_merchants: [...payload.allowed_merchants].sort(),
    payment_rail: payload.payment_rail,
    issued_at: payload.issued_at,
    expires_at: payload.expires_at
  });
}

export function signAp2Canonical(canonical: string): string {
  return crypto.createHmac('sha256', ap2SigningKey()).update(canonical).digest('hex');
}

export function verifyAp2Signature(canonical: string, signatureHex: string): boolean {
  if (!canonical || !signatureHex) return false;
  const expected = signAp2Canonical(canonical);
  if (expected.length !== signatureHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHex));
}

export async function createSignedAp2Mandate(params: {
  buyerId: string;
  connectorId?: string | null;
  label: string;
  maxPerOrderCents: number;
  monthlyLimitCents: number;
  allowedCategories?: string[];
  allowedMerchants?: string[];
  paymentRail?: 'KUOTA_BALANCE' | 'PAY360_COUPON';
  validDays?: number;
}) {
  const id = randomId('ap2', 10);
  const issuedAt = nowIso();
  const validDays = Math.max(1, Math.min(365, Math.floor(params.validDays || 90)));
  const expiresAt = new Date(Date.now() + validDays * 86_400_000).toISOString();
  const maxPerOrderCents = Math.max(500, Math.min(500_000, Math.round(params.maxPerOrderCents)));
  const monthlyLimitCents = Math.max(maxPerOrderCents, Math.min(2_000_000, Math.round(params.monthlyLimitCents)));
  const allowedCategories = (params.allowedCategories || []).map((c) => c.trim()).filter(Boolean).slice(0, 15);
  const allowedMerchants = (params.allowedMerchants || []).map((m) => m.trim().toLowerCase()).filter(Boolean).slice(0, 20);
  const paymentRail = params.paymentRail === 'KUOTA_BALANCE' ? 'KUOTA_BALANCE' : 'PAY360_COUPON';

  const payload: Ap2MandatePayload = {
    protocol: 'ap2/2026-01',
    mandate_id: id,
    buyer_id: params.buyerId,
    connector_id: params.connectorId ?? null,
    max_per_order_cents: maxPerOrderCents,
    monthly_limit_cents: monthlyLimitCents,
    allowed_categories: allowedCategories,
    allowed_merchants: allowedMerchants,
    payment_rail: paymentRail,
    issued_at: issuedAt,
    expires_at: expiresAt
  };
  const canonical = canonicalizeAp2Mandate(payload);
  const signature = signAp2Canonical(canonical);

  await db
    .prepare(
      `INSERT INTO buyer_payment_mandates (
         id, buyer_id, connector_id, label, max_per_order_cents, monthly_limit_cents,
         spent_this_month_cents, allowed_categories_json, allowed_merchants_json,
         payment_rail, payload_canonical, signature_hmac, status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
    )
    .run(
      id,
      params.buyerId,
      params.connectorId ?? null,
      params.label.trim().slice(0, 80) || 'Mandato Agente Kuota',
      maxPerOrderCents,
      monthlyLimitCents,
      JSON.stringify(allowedCategories),
      JSON.stringify(allowedMerchants),
      paymentRail,
      canonical,
      signature,
      expiresAt,
      issuedAt
    );

  return {
    id,
    protocol: 'ap2/2026-01',
    label: params.label.trim().slice(0, 80) || 'Mandato Agente Kuota',
    connector_id: params.connectorId ?? null,
    max_per_order_cents: maxPerOrderCents,
    monthly_limit_cents: monthlyLimitCents,
    spent_this_month_cents: 0,
    remaining_monthly_cents: monthlyLimitCents,
    allowed_categories: allowedCategories,
    allowed_merchants: allowedMerchants,
    payment_rail: paymentRail,
    signature_fingerprint: signature.slice(0, 16),
    status: 'ACTIVE',
    expires_at: expiresAt,
    created_at: issuedAt
  };
}

export async function validateAndDebitAp2Mandate(params: {
  mandateId: string;
  buyerId: string;
  connectorId?: string | null;
  storeSlug: string;
  merchantCategory?: string | null;
  amountCents: number;
}): Promise<
  | { ok: true; mandate: Record<string, any>; walletBalanceAfterCents: number | null }
  | { ok: false; status: number; code: string; message: string }
> {
  const row = (await db
    .prepare('SELECT * FROM buyer_payment_mandates WHERE id = ?')
    .get(params.mandateId)) as Record<string, any> | undefined;

  if (!row || String(row.buyer_id) !== params.buyerId) {
    return { ok: false, status: 404, code: 'MANDATE_NOT_FOUND', message: 'Mandato AP2 no encontrado para este comprador.' };
  }
  if (row.status !== 'ACTIVE') {
    return { ok: false, status: 403, code: 'MANDATE_REVOKED', message: 'Este mandato AP2 fue revocado o ya no está activo.' };
  }
  if (new Date(String(row.expires_at)) < new Date()) {
    await db.prepare("UPDATE buyer_payment_mandates SET status = 'EXPIRED' WHERE id = ?").run(row.id);
    return { ok: false, status: 403, code: 'MANDATE_EXPIRED', message: 'Este mandato AP2 venció. Firma uno nuevo desde tu app Kuota.' };
  }
  if (!verifyAp2Signature(String(row.payload_canonical || ''), String(row.signature_hmac || ''))) {
    return { ok: false, status: 403, code: 'MANDATE_SIGNATURE_INVALID', message: 'La firma criptográfica del mandato AP2 no es válida.' };
  }
  if (row.connector_id && params.connectorId && String(row.connector_id) !== params.connectorId) {
    return { ok: false, status: 403, code: 'MANDATE_CONNECTOR_MISMATCH', message: 'Este mandato AP2 está restringido a otro conector MCP.' };
  }
  if (params.amountCents > Number(row.max_per_order_cents || 0)) {
    return {
      ok: false,
      status: 403,
      code: 'MANDATE_PER_ORDER_LIMIT',
      message: `El pedido supera el tope por compra autorizado en tu mandato AP2 (S/ ${(Number(row.max_per_order_cents) / 100).toFixed(2)}).`
    };
  }
  const allowedMerchants: string[] = JSON.parse(String(row.allowed_merchants_json || '[]'));
  if (allowedMerchants.length > 0 && !allowedMerchants.includes(params.storeSlug.toLowerCase())) {
    return { ok: false, status: 403, code: 'MANDATE_MERCHANT_NOT_ALLOWED', message: 'Esta tienda no está autorizada en tu mandato AP2.' };
  }
  const allowedCategories: string[] = JSON.parse(String(row.allowed_categories_json || '[]'));
  if (allowedCategories.length > 0 && params.merchantCategory) {
    const catNorm = params.merchantCategory.toLowerCase();
    if (!allowedCategories.some((c) => catNorm.includes(c.toLowerCase()) || c.toLowerCase().includes(catNorm))) {
      return { ok: false, status: 403, code: 'MANDATE_CATEGORY_NOT_ALLOWED', message: 'La categoría de esta tienda no está autorizada en tu mandato AP2.' };
    }
  }

  const ts = nowIso();
  // Consumo atómico del cupo mensual + débito de billetera prepagada si payment_rail === KUOTA_BALANCE
  const txRes = await db.tx(async () => {
    const mUpd = await db
      .prepare(
        `UPDATE buyer_payment_mandates
         SET spent_this_month_cents = spent_this_month_cents + ?, last_used_at = ?
         WHERE id = ? AND status = 'ACTIVE' AND (spent_this_month_cents + ?) <= monthly_limit_cents`
      )
      .run(params.amountCents, ts, row.id, params.amountCents);
    if (mUpd.changes !== 1) {
      return { ok: false as const, status: 403, code: 'MANDATE_MONTHLY_LIMIT', message: 'Superaste el límite mensual autorizado en tu mandato AP2.' };
    }

    let balanceAfter: number | null = null;
    if (row.payment_rail === 'KUOTA_BALANCE') {
      const wUpd = await db
        .prepare(
          `UPDATE buyer_wallets
           SET balance_cents = balance_cents - ?, total_spent_cents = total_spent_cents + ?, updated_at = ?
           WHERE buyer_id = ? AND balance_cents >= ?`
        )
        .run(params.amountCents, params.amountCents, ts, params.buyerId, params.amountCents);
      if (wUpd.changes !== 1) {
        // Revertimos el consumo del mandato lanzando dentro de db.tx
        throw Object.assign(new Error('Saldo Kuota insuficiente para ejecutar el mandato AP2.'), {
          status: 402,
          code: 'INSUFFICIENT_BUYER_BALANCE'
        });
      }
      const w = (await db.prepare('SELECT balance_cents FROM buyer_wallets WHERE buyer_id = ?').get(params.buyerId)) as { balance_cents: number };
      balanceAfter = Number(w?.balance_cents || 0);
    }
    return { ok: true as const, balanceAfter };
  }).catch((e: any) => {
    if (e?.code === 'INSUFFICIENT_BUYER_BALANCE') {
      return { ok: false as const, status: 402, code: 'INSUFFICIENT_BUYER_BALANCE', message: e.message };
    }
    throw e;
  });

  if (!txRes.ok) return txRes;
  return { ok: true, mandate: row, walletBalanceAfterCents: txRes.balanceAfter };
}
