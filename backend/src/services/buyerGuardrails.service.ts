// Kuota v5.9 · Guardrails de Gasto del Comprador e Idempotencia Anti-Loop IA (Fase 1 · 360 Pay Only).
// Garantiza que:
//   1) Ningún comprador (ni su agente IA / MCP kbm_...) pueda emitir órdenes sin haber configurado límites de gasto.
//   2) Ninguna orden supere per_order_max_cents, monthly_cents (contando órdenes PENDING_PAYMENT abiertas) ni daily_cents.
//   3) Nunca se acumulen más de MAX_PENDING_ORDERS_PER_BUYER (3) órdenes 360 Pay impagas simultáneas.
//   4) Reintentos / loops de una IA con la misma intención en <5 min devuelvan la misma orden 360 Pay (idempotencia automática).
import crypto from 'node:crypto';
import { db } from '../db/database.js';
import { formatSoles, limaDayStart, nowIso } from '../security/time.js';
import { buildPay360Instructions, formatOrderRow } from './agenticCommerce.service.js';

export const MAX_PENDING_ORDERS_PER_BUYER = 3;
export const DEFAULT_DEDUP_WINDOW_MINUTES = 5;

export interface LearnedPrefItem {
  id: string;
  kind: 'FAVORITE_STORE' | 'VETOED_STORE' | 'PREFERENCE';
  label: string;
  merchant_id?: string | null;
  rating?: number | null;
  created_at: string;
}

export interface BuyerSpendState {
  monthly_cents: number;
  per_order_max_cents: number;
  daily_cents: number | null;
  limits_configured: boolean;
  limits_configured_at: string | null;
  spent_this_month_cents: number;
  pending_orders_cents: number;
  pending_orders_count: number;
  max_pending_orders: number;
  spent_today_cents: number;
  remaining_month_cents: number;
  remaining_today_cents: number | null;
  effective_max_next_order_cents: number;
  category_caps: Record<string, number>;
  auto_approve: boolean;
  payment_mode: 'MODE_A_APPROVE_IN_BANK';
  payment_rail: 'PAY360_COUPON';
  custody: false;
  mode_b_available: false;
  learned_preferences: LearnedPrefItem[];
  monthly_orders: Array<{
    id: string;
    store_slug: string;
    store_name: string;
    total_cents: number;
    status: string;
    created_at: string;
  }>;
}

export async function getBuyerSpendState(buyerId: string): Promise<BuyerSpendState> {
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO buyer_budgets (buyer_id, monthly_cents, per_order_max_cents, category_caps_json, auto_approve, learned_preferences_json, updated_at)
       VALUES (?, 60000, 20000, '{}', FALSE, '[]', ?) ON CONFLICT (buyer_id) DO NOTHING`
    )
    .run(buyerId, ts);

  const row = (await db.prepare('SELECT * FROM buyer_budgets WHERE buyer_id = ?').get(buyerId)) as Record<string, any>;

  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(5, 0, 0, 0); // 00:00 America/Lima del día 1 del mes
  const monthStartIso = monthStart.toISOString();
  const dayStartIso = limaDayStart().toISOString();

  const spentRows = (await db
    .prepare(
      `SELECT o.id, o.store_slug, ms.title AS store_name, o.total_cents, o.status, o.created_at
       FROM store_orders o
       LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
       WHERE o.buyer_id = ?
         AND o.created_at >= ?
         AND o.status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED')
       ORDER BY o.created_at DESC`
    )
    .all(buyerId, monthStartIso)) as Array<Record<string, any>>;

  const pendingRows = (await db
    .prepare(
      `SELECT o.id, o.total_cents, o.created_at
       FROM store_orders o
       WHERE o.buyer_id = ?
         AND o.status IN ('PENDING', 'PENDING_PAYMENT')
         AND (o.expires_at IS NULL OR o.expires_at > ?)`
    )
    .all(buyerId, ts)) as Array<Record<string, any>>;

  const spentThisMonthCents = spentRows.reduce((acc, r) => acc + Number(r.total_cents || 0), 0);
  const pendingOrdersCents = pendingRows.reduce((acc, r) => acc + Number(r.total_cents || 0), 0);
  const pendingOrdersCount = pendingRows.length;

  const spentTodayPaid = spentRows
    .filter((r) => String(r.created_at || '') >= dayStartIso)
    .reduce((acc, r) => acc + Number(r.total_cents || 0), 0);
  const spentTodayPending = pendingRows
    .filter((r) => String(r.created_at || '') >= dayStartIso)
    .reduce((acc, r) => acc + Number(r.total_cents || 0), 0);
  const spentTodayCents = spentTodayPaid + spentTodayPending;

  const monthlyCents = Number(row?.monthly_cents || 60000);
  const perOrderMaxCents = Number(row?.per_order_max_cents || 20000);
  const dailyCents = row?.daily_cents !== null && row?.daily_cents !== undefined ? Number(row.daily_cents) : null;
  const limitsConfiguredAt = typeof row?.limits_configured_at === 'string' && row.limits_configured_at.trim()
    ? row.limits_configured_at.trim()
    : null;
  const limitsConfigured = Boolean(limitsConfiguredAt);

  let categoryCaps: Record<string, number> = {};
  let learnedPreferences: LearnedPrefItem[] = [];
  try { categoryCaps = JSON.parse(row?.category_caps_json || '{}'); } catch { categoryCaps = {}; }
  try { learnedPreferences = JSON.parse(row?.learned_preferences_json || '[]'); } catch { learnedPreferences = []; }

  const remainingMonthCents = Math.max(0, monthlyCents - spentThisMonthCents - pendingOrdersCents);
  const remainingTodayCents = dailyCents !== null ? Math.max(0, dailyCents - spentTodayCents) : null;
  const effectiveMaxNextOrderCents = Math.min(
    perOrderMaxCents,
    remainingMonthCents,
    remainingTodayCents !== null ? remainingTodayCents : Number.MAX_SAFE_INTEGER
  );

  return {
    monthly_cents: monthlyCents,
    per_order_max_cents: perOrderMaxCents,
    daily_cents: dailyCents,
    limits_configured: limitsConfigured,
    limits_configured_at: limitsConfiguredAt,
    spent_this_month_cents: spentThisMonthCents,
    pending_orders_cents: pendingOrdersCents,
    pending_orders_count: pendingOrdersCount,
    max_pending_orders: MAX_PENDING_ORDERS_PER_BUYER,
    spent_today_cents: spentTodayCents,
    remaining_month_cents: remainingMonthCents,
    remaining_today_cents: remainingTodayCents,
    effective_max_next_order_cents: Math.max(0, effectiveMaxNextOrderCents),
    category_caps: categoryCaps,
    auto_approve: Boolean(row?.auto_approve),
    payment_mode: 'MODE_A_APPROVE_IN_BANK',
    payment_rail: 'PAY360_COUPON',
    custody: false,
    mode_b_available: false,
    learned_preferences: learnedPreferences,
    monthly_orders: spentRows.map((r) => ({
      id: String(r.id),
      store_slug: String(r.store_slug),
      store_name: String(r.store_name || r.store_slug),
      total_cents: Number(r.total_cents),
      status: String(r.status),
      created_at: String(r.created_at)
    }))
  };
}

export async function requireBuyerLimitsConfigured(
  buyerId: string
): Promise<{ ok: true; state: BuyerSpendState } | { ok: false; status: number; code: string; message: string }> {
  const state = await getBuyerSpendState(buyerId);
  if (!state.limits_configured) {
    return {
      ok: false,
      status: 412,
      code: 'BUYER_LIMITS_REQUIRED',
      message: 'Antes de comprar o conectar una IA, configura tus límites de gasto (máximo por compra y mensual) con tu PIN.'
    };
  }
  return { ok: true, state };
}

export async function enforceBuyerOrderGuardrails(params: {
  buyerId: string;
  merchantId?: string | null;
  amountCents: number;
  checkPendingCount?: boolean;
}): Promise<{ ok: true; state: BuyerSpendState } | { ok: false; status: number; code: string; message: string }> {
  const gate = await requireBuyerLimitsConfigured(params.buyerId);
  if (!gate.ok) return gate;
  const { state } = gate;

  if (params.merchantId) {
    const vetoed = state.learned_preferences.some(
      (lp) => lp.kind === 'VETOED_STORE' && lp.merchant_id && String(lp.merchant_id) === String(params.merchantId)
    );
    if (vetoed) {
      return {
        ok: false,
        status: 403,
        code: 'STORE_VETOED_BY_BUYER',
        message: 'Este comercio está en tu lista de comercios evitados. Quítalo en Preferencias si deseas comprar aquí.'
      };
    }
  }

  if (params.amountCents > state.per_order_max_cents) {
    return {
      ok: false,
      status: 403,
      code: 'BUYER_PER_ORDER_LIMIT_EXCEEDED',
      message: `El pedido (${formatSoles(params.amountCents)}) supera tu tope máximo por compra de ${formatSoles(state.per_order_max_cents)}. Ajusta tu límite con tu PIN si deseas autorizarlo.`
    };
  }

  if (params.amountCents > state.remaining_month_cents) {
    return {
      ok: false,
      status: 403,
      code: 'BUYER_MONTHLY_LIMIT_EXCEEDED',
      message: `El pedido (${formatSoles(params.amountCents)}) excede tu presupuesto mensual disponible (${formatSoles(state.remaining_month_cents)}, considerando compras pagadas y órdenes 360 Pay pendientes).`
    };
  }

  if (state.daily_cents !== null && state.remaining_today_cents !== null && params.amountCents > state.remaining_today_cents) {
    return {
      ok: false,
      status: 403,
      code: 'BUYER_DAILY_LIMIT_EXCEEDED',
      message: `El pedido (${formatSoles(params.amountCents)}) excede tu límite diario restante (${formatSoles(state.remaining_today_cents)} de ${formatSoles(state.daily_cents)}).`
    };
  }

  if (params.checkPendingCount !== false && state.pending_orders_count >= MAX_PENDING_ORDERS_PER_BUYER) {
    return {
      ok: false,
      status: 429,
      code: 'BUYER_TOO_MANY_PENDING_ORDERS',
      message: `Tienes ${state.pending_orders_count} órdenes de pago 360 Pay pendientes. Paga o cancela una antes de generar otra.`
    };
  }

  return { ok: true, state };
}

/** Genera huella canónica determinista de una intención de orden para deduplicación anti-loop IA. */
export function computeOrderIntentHash(params: {
  buyerId: string;
  storeSlug: string;
  items: Array<{ product_id: string; qty: number; variant?: string }>;
  deliveryType?: string | null;
  deliveryDistrict?: string | null;
}): string {
  const normalizedItems = [...params.items]
    .map((it) => ({
      p: String(it.product_id || '').trim(),
      q: Math.max(1, Math.round(Number(it.qty || 1))),
      v: it.variant ? String(it.variant).trim().toLowerCase() : ''
    }))
    .sort((a, b) => a.p.localeCompare(b.p) || a.v.localeCompare(b.v));

  const canonical = JSON.stringify({
    b: params.buyerId,
    s: String(params.storeSlug || '').trim().toLowerCase(),
    i: normalizedItems,
    d: String(params.deliveryType || 'LOCAL').toUpperCase(),
    z: String(params.deliveryDistrict || '').trim().toLowerCase()
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/** Busca si el comprador ya tiene una orden 360 Pay PENDING_PAYMENT idéntica emitida en los últimos N minutos. */
export async function findRecentDuplicatePendingOrder(
  buyerId: string,
  intentHash: string,
  windowMinutes = DEFAULT_DEDUP_WINDOW_MINUTES
): Promise<{ order: Record<string, any>; payment: Record<string, any> | null } | null> {
  const now = new Date();
  const sinceIso = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
  const nowStr = now.toISOString();

  const ord = (await db
    .prepare(
      `SELECT o.*, ms.title AS store_name
       FROM store_orders o
       LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
       WHERE o.buyer_id = ?
         AND o.order_intent_hash = ?
         AND o.status IN ('PENDING', 'PENDING_PAYMENT')
         AND o.created_at >= ?
         AND (o.expires_at IS NULL OR o.expires_at > ?)
       ORDER BY o.created_at DESC
       LIMIT 1`
    )
    .get(buyerId, intentHash, sinceIso, nowStr)) as Record<string, any> | undefined;

  if (!ord) return null;

  const pay = (await db
    .prepare('SELECT * FROM order_payments WHERE order_id = ? LIMIT 1')
    .get(ord.id)) as Record<string, any> | undefined;

  const formatted = {
    ...formatOrderRow(ord),
    store_name: ord.store_name || ord.store_slug
  };
  const paymentObj = pay
    ? {
        id: pay.id,
        provider: pay.provider,
        provider_ref: pay.provider_ref,
        payment_code: pay.payment_code,
        qr_payload: pay.qr_payload,
        status: pay.status,
        expires_at: pay.expires_at,
        mode: pay.mode,
        instructions: buildPay360Instructions(
          String(pay.payment_code),
          Number(pay.amount_cents),
          String(pay.expires_at),
          String(ord.store_name || ord.store_slug)
        )
      }
    : null;

  return { order: formatted, payment: paymentObj };
}
