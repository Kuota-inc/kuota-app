// Fase 4 · Cashback 2.5%, Red de Proveedores Unificada y BNPL Diario 0% (Documento de Producto Kuota pp. 5-6).
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { checkPin } from '../security/auth.js';
import { audit } from '../security/audit.js';
import { randomId } from '../security/crypto.js';
import { optionalIdempotent, rateLimit } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { addHours, formatSoles, nowIso } from '../security/time.js';
import { computeCashbackCents } from '../services/cashback.service.js';
import { computeScore } from '../services/scoring.service.js';

export const phase4Router = Router();

const phase4Limiter = rateLimit({ name: 'phase4-ops', windowMs: 60_000, max: 30 });

export const BASE_NETWORK_SUPPLIERS = [
  {
    id: 'prov_donlucho',
    name: 'Mayorista Don Lucho',
    kind: 'AFFILIATED' as const,
    category: 'Abarrotes y Bebidas',
    network_discount_pct: 5,
    min_order_cents: 10_000,
    accepts_bnpl: true,
    accepts_cashback: true,
    accepts_credit: true,
    delivery_zones: 'Lima Metropolitana y Callao',
    whatsapp_orders: '+51999111222',
    sample_products: [
      { name: 'Saco Arroz Extra 50 kg', price_cents: 18_500 },
      { name: 'Caja Aceite Vegetal x 12 L', price_cents: 11_400 },
      { name: 'Pack Bebidas Surtidas x 24', price_cents: 6_800 }
    ]
  },
  {
    id: 'prov_distlima',
    name: 'Distribuidora Lima Centro',
    kind: 'AFFILIATED' as const,
    category: 'Limpieza y Hogar',
    network_discount_pct: 6,
    min_order_cents: 10_000,
    accepts_bnpl: true,
    accepts_cashback: true,
    accepts_credit: true,
    delivery_zones: 'Lima Centro, Norte y Este',
    whatsapp_orders: '+51999222333',
    sample_products: [
      { name: 'Caja Detergente Industrial x 15 kg', price_cents: 12_000 },
      { name: 'Pack Papel Higiénico x 48', price_cents: 8_900 }
    ]
  },
  {
    id: 'prov_alicorp',
    name: 'Alicorp Aliado',
    kind: 'AFFILIATED' as const,
    category: 'Consumo Masivo',
    network_discount_pct: 5,
    min_order_cents: 15_000,
    accepts_bnpl: true,
    accepts_cashback: true,
    accepts_credit: true,
    delivery_zones: 'Nacional (Principales ciudades)',
    whatsapp_orders: '+51999333444',
    sample_products: [
      { name: 'Combo Bodega Fideos + Aceite + Harina', price_cents: 24_000 },
      { name: 'Caja Galletas Surtidas x 36', price_cents: 9_600 }
    ]
  },
  {
    id: 'prov_textilnorte',
    name: 'Textil Norte Mayorista',
    kind: 'AFFILIATED' as const,
    category: 'Textiles y Confección',
    network_discount_pct: 7,
    min_order_cents: 20_000,
    accepts_bnpl: true,
    accepts_cashback: true,
    accepts_credit: true,
    delivery_zones: 'Gamarra, Lima y envíos a provincia',
    whatsapp_orders: '+51999444555',
    sample_products: [
      { name: 'Docena Polos Algodón Pima', price_cents: 26_400 },
      { name: 'Rollo Tela Jersey 20/1 (15 kg)', price_cents: 42_000 }
    ]
  }
];

/** Escala de días de gracia a 0% según historial de pagos puntuales BNPL (Doc. Producto p. 6). */
export function graceDaysForOnTimeCount(onTimeCount: number): number {
  if (onTimeCount >= 10) return 7; // 1 semana a 0%
  if (onTimeCount >= 6) return 3;
  if (onTimeCount >= 3) return 2;
  return 1; // Arranca en 1 día a 0% (paga al día siguiente)
}

export function nextGraceTier(onTimeCount: number): { target_on_time: number; next_grace_days: number; remaining: number } | null {
  if (onTimeCount < 3) return { target_on_time: 3, next_grace_days: 2, remaining: 3 - onTimeCount };
  if (onTimeCount < 6) return { target_on_time: 6, next_grace_days: 3, remaining: 6 - onTimeCount };
  if (onTimeCount < 10) return { target_on_time: 10, next_grace_days: 7, remaining: 10 - onTimeCount };
  return null;
}

async function ensureCashbackWallet(merchantId: string) {
  await db
    .prepare(
      `INSERT INTO merchant_cashback_wallets (merchant_id, balance_cents, total_earned_cents, total_spent_network_cents, total_withdrawn_cents, updated_at)
       VALUES (?, 0, 0, 0, 0, ?) ON CONFLICT (merchant_id) DO NOTHING`
    )
    .run(merchantId, nowIso());
  const row = (await db.prepare('SELECT * FROM merchant_cashback_wallets WHERE merchant_id = ?').get(merchantId)) as Record<string, any>;
  return {
    balance_cents: Number(row?.balance_cents || 0),
    total_earned_cents: Number(row?.total_earned_cents || 0),
    total_spent_network_cents: Number(row?.total_spent_network_cents || 0),
    total_withdrawn_cents: Number(row?.total_withdrawn_cents || 0),
    updated_at: row?.updated_at ?? nowIso()
  };
}

async function computeBnplProfile(merchant: Record<string, any>) {
  const isFormal = merchant.ruc_verified === true;
  // P0-05: Solo ventas confirmadas por pasarela (no notificaciones Android auto-reportadas ni efectivo manual) inflan el límite BNPL.
  const salesAgg = (await db
    .prepare(
      `SELECT count(*) AS cnt, coalesce(sum(amount_cents), 0) AS vol
       FROM sales
       WHERE merchant_id = ? AND verified = 1
         AND (payment_link_id IS NOT NULL OR source IN ('PAYMENT_LINK', 'AGENT_POS', 'KUOTA_POS'))`
    )
    .get(merchant.id)) as { cnt: number; vol: number };

  // Auto-convertir órdenes BNPL vencidas en gracia al esquema de crédito 5% bimensual (60 días)
  const nowStr = nowIso();
  const expiredGrace = (await db
    .prepare("SELECT id, financed_cents FROM bnpl_orders WHERE merchant_id = ? AND status = 'ACTIVE_GRACE' AND due_grace_at < ?")
    .all(merchant.id, nowStr)) as Array<{ id: string; financed_cents: number }>;
  for (const exp of expiredGrace) {
    const fin = Number(exp.financed_cents || 0);
    const interest = Math.round(fin * 0.05);
    await db
      .prepare(
        `UPDATE bnpl_orders
         SET status = 'CONVERTED_CREDIT', interest_rate_bps = 500, interest_cents = ?, total_due_cents = ?, converted_at = ?
         WHERE id = ? AND status = 'ACTIVE_GRACE'`
      )
      .run(interest, fin + interest, nowStr, exp.id);
  }

  const bnplOrders = (await db
    .prepare('SELECT * FROM bnpl_orders WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 60')
    .all(merchant.id)) as Array<Record<string, any>>;

  // CORE-08: solo órdenes realmente financiadas (financed_cents > 0) y pagadas a tiempo elevan el límite/días de gracia.
  const onTimeCount = bnplOrders.filter(
    (o) => o.status === 'PAID' && Number(o.financed_cents || 0) > 0 && Number(o.interest_cents || 0) === 0
  ).length;
  const graceDays = graceDaysForOnTimeCount(onTimeCount);

  const salesBoost = Math.min(isFormal ? 350_000 : 100_000, Math.floor(Number(salesAgg?.vol || 0) * 0.25));
  const onTimeBoost = onTimeCount * (isFormal ? 25_000 : 10_000);
  const limitCents = Math.min(
    isFormal ? 500_000 : 150_000,
    (isFormal ? 150_000 : 50_000) + salesBoost + onTimeBoost
  );

  const activeOrders = bnplOrders.filter((o) => o.status === 'ACTIVE_GRACE' || o.status === 'CONVERTED_CREDIT');
  const usedCents = activeOrders.reduce((acc, o) => acc + Number(o.financed_cents || 0), 0);
  const availableCents = Math.max(0, limitCents - usedCents);

  return {
    is_formal: isFormal,
    limit_cents: limitCents,
    used_cents: usedCents,
    available_cents: availableCents,
    grace_days: graceDays,
    on_time_count: onTimeCount,
    next_grace_tier: nextGraceTier(onTimeCount),
    credit_conversion_rate_bps: 500, // 5% bimensual si pasa el periodo de gracia
    credit_conversion_term_days: 60,
    validated_sales_count: Number(salesAgg?.cnt || 0),
    active_orders: activeOrders,
    history_orders: bnplOrders.filter((o) => o.status === 'PAID' || o.status === 'CANCELLED').slice(0, 25)
  };
}

// ── 1. Cashback 2.5% ──────────────────────────────────────────────────────────

phase4Router.get('/cashback', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const wallet = await ensureCashbackWallet(merchant.id);
  const ledger = await db
    .prepare('SELECT * FROM cashback_ledger WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(merchant.id);

  res.json({
    wallet,
    rate_info: {
      market_pos_pct: 3.5,
      kuota_pos_pct: 1.0,
      cashback_pct: 2.5,
      network_bonus_default_pct: 5,
      examples: [
        { sale_cents: 50_000, cashback_cents: computeCashbackCents(50_000) },
        { sale_cents: 100_000, cashback_cents: computeCashbackCents(100_000) },
        { sale_cents: 500_000, cashback_cents: computeCashbackCents(500_000) }
      ]
    },
    settlement_account: merchant.settlement_account_masked
      ? `${merchant.settlement_bank || 'Banco'} · ${merchant.settlement_account_masked}`
      : null,
    ledger
  });
});

// CORE-06: autenticar comercio ANTES de idempotencia (no usar optionalIdempotent pre-auth con owner 'anon').
phase4Router.post('/cashback/withdraw', phase4Limiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const pinCheck = await checkPin(merchant.id, pin, {
    ip: clientIp(req),
    deviceId: headerString(req, 'x-device-id') || undefined,
    purpose: 'CASHBACK_WITHDRAW'
  });
  if (!pinCheck.ok) {
    return fail(res, pinCheck.status, pinCheck.code, pinCheck.message, pinCheck.extra);
  }

  if (!merchant.settlement_account_masked) {
    return fail(res, 422, 'SETTLEMENT_ACCOUNT_REQUIRED', 'Registra primero tu cuenta bancaria de abono en Mi cuenta (P6) para retirar tu cashback.');
  }

  const amountCents = Math.round(Number(req.body?.amount_cents));
  if (!Number.isFinite(amountCents) || amountCents < 1000) {
    return fail(res, 422, 'AMOUNT_INVALID', 'El retiro mínimo de cashback es S/ 10.00.');
  }

  const ts = nowIso();
  const ledgerId = randomId('cbk', 8);
  const payoutId = randomId('paye', 8);
  const dest = `${merchant.settlement_bank || 'Banco'} · ${merchant.settlement_account_masked}`;

  const updated = await db.tx(async () => {
    await ensureCashbackWallet(merchant.id);
    const deb = (await db
      .prepare(
        `UPDATE merchant_cashback_wallets
         SET balance_cents = balance_cents - ?, total_withdrawn_cents = total_withdrawn_cents + ?, updated_at = ?
         WHERE merchant_id = ? AND balance_cents >= ?
         RETURNING balance_cents, total_withdrawn_cents`
      )
      .get(amountCents, amountCents, ts, merchant.id, amountCents)) as { balance_cents: number; total_withdrawn_cents: number } | undefined;

    if (!deb) return null;

    await db
      .prepare(
        `INSERT INTO cashback_ledger (id, merchant_id, kind, amount_cents, discount_bonus_cents, ref_id, description, created_at)
         VALUES (?, ?, 'WITHDRAWN', ?, 0, ?, ?, ?)`
      )
      .run(ledgerId, merchant.id, amountCents, payoutId, `Retiro de cashback a ${dest}`, ts);

    await db
      .prepare(
        `INSERT INTO payout_events (id, merchant_id, link_id, sale_id, amount_cents, status, destination_masked, occurred_at)
         VALUES (?, ?, NULL, NULL, ?, 'SCHEDULED', ?, ?)`
      )
      .run(payoutId, merchant.id, amountCents, dest, ts);

    return deb;
  });

  if (!updated) {
    return fail(res, 409, 'INSUFFICIENT_CASHBACK', 'Tu saldo de cashback no alcanza para ese retiro.');
  }

  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: 'CASHBACK_WITHDRAWN',
    target: payoutId,
    result: 'OK',
    ip: clientIp(req),
    details: { amount_cents: amountCents, destination: dest }
  });

  res.status(201).json({
    payout_id: payoutId,
    amount_cents: amountCents,
    destination: dest,
    status: 'SCHEDULED',
    balance_after_cents: Number(updated.balance_cents),
    total_withdrawn_cents: Number(updated.total_withdrawn_cents)
  });
});

// ── 2. Red de Proveedores Unificada ───────────────────────────────────────────

phase4Router.get('/network/suppliers', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const merchantSuppliers = (await db
    .prepare(
      `SELECT ns.*, mp.business_name, mp.zone, mp.district, mp.ruc_verified
       FROM network_suppliers ns
       JOIN merchant_profiles mp ON mp.id = ns.merchant_id
       WHERE ns.active = TRUE
       ORDER BY ns.total_network_sales_cents DESC, ns.updated_at DESC LIMIT 40`
    )
    .all()) as Array<Record<string, any>>;

  const dynamicItems = [];
  for (const ms of merchantSuppliers) {
    const prods = (await db
      .prepare('SELECT name, price_cents FROM products WHERE merchant_id = ? AND deleted_at IS NULL ORDER BY is_frequent DESC LIMIT 4')
      .all(ms.merchant_id)) as Array<{ name: string; price_cents: number }>;
    dynamicItems.push({
      id: ms.merchant_id,
      name: ms.business_name || 'Proveedor Kuota',
      kind: 'MERCHANT_SUPPLIER' as const,
      category: ms.wholesale_category || 'Mayorista Kuota',
      network_discount_pct: Number(ms.network_discount_pct ?? 5),
      min_order_cents: Number(ms.min_order_cents ?? 10_000),
      accepts_bnpl: Boolean(ms.accepts_bnpl),
      accepts_cashback: Boolean(ms.accepts_cashback),
      accepts_credit: Boolean(ms.accepts_credit),
      delivery_zones: ms.delivery_zones || [ms.zone, ms.district].filter(Boolean).join(', ') || 'Lima',
      whatsapp_orders: ms.whatsapp_orders || null,
      ruc_verified: Boolean(ms.ruc_verified),
      is_self: ms.merchant_id === merchant.id,
      sample_products: prods.map((p) => ({ name: p.name, price_cents: Number(p.price_cents) }))
    });
  }

  res.json({
    suppliers: [
      ...dynamicItems,
      ...BASE_NETWORK_SUPPLIERS.map((s) => ({ ...s, ruc_verified: true, is_self: false }))
    ]
  });
});

phase4Router.get('/network/my-supplier', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const row = (await db
    .prepare('SELECT * FROM network_suppliers WHERE merchant_id = ?')
    .get(merchant.id)) as Record<string, any> | undefined;

  res.json({
    supplier: row
      ? {
          active: Boolean(row.active),
          wholesale_category: row.wholesale_category,
          min_order_cents: Number(row.min_order_cents),
          network_discount_pct: Number(row.network_discount_pct),
          accepts_bnpl: Boolean(row.accepts_bnpl),
          accepts_cashback: Boolean(row.accepts_cashback),
          accepts_credit: Boolean(row.accepts_credit),
          delivery_zones: row.delivery_zones,
          whatsapp_orders: row.whatsapp_orders,
          total_network_sales_cents: Number(row.total_network_sales_cents || 0)
        }
      : {
          active: false,
          wholesale_category: merchant.category || 'GENERAL',
          min_order_cents: 10_000,
          network_discount_pct: 5,
          accepts_bnpl: true,
          accepts_cashback: true,
          accepts_credit: true,
          delivery_zones: [merchant.zone, merchant.district].filter(Boolean).join(', ') || 'Lima Metropolitana',
          whatsapp_orders: null,
          total_network_sales_cents: 0
        }
  });
});

phase4Router.put('/network/my-supplier', phase4Limiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const active = b.active !== false;
  const wholesaleCategory = typeof b.wholesale_category === 'string' && b.wholesale_category.trim()
    ? b.wholesale_category.trim().slice(0, 60)
    : String(merchant.category || 'GENERAL');
  const minOrderCents = Number.isFinite(Number(b.min_order_cents))
    ? Math.max(1000, Math.min(5_000_000, Math.round(Number(b.min_order_cents))))
    : 10_000;
  const networkDiscountPct = Number.isFinite(Number(b.network_discount_pct))
    ? Math.max(0, Math.min(30, Math.round(Number(b.network_discount_pct))))
    : 5;
  const acceptsBnpl = b.accepts_bnpl !== false;
  const acceptsCashback = b.accepts_cashback !== false;
  const acceptsCredit = b.accepts_credit !== false;
  const deliveryZones = typeof b.delivery_zones === 'string' ? b.delivery_zones.trim().slice(0, 120) : 'Lima Metropolitana';
  const whatsappOrders = typeof b.whatsapp_orders === 'string' && b.whatsapp_orders.trim() ? b.whatsapp_orders.trim().slice(0, 20) : null;
  const ts = nowIso();

  await db
    .prepare(
      `INSERT INTO network_suppliers
       (merchant_id, active, wholesale_category, min_order_cents, network_discount_pct, accepts_bnpl, accepts_cashback, accepts_credit, delivery_zones, whatsapp_orders, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (merchant_id) DO UPDATE SET
         active = excluded.active,
         wholesale_category = excluded.wholesale_category,
         min_order_cents = excluded.min_order_cents,
         network_discount_pct = excluded.network_discount_pct,
         accepts_bnpl = excluded.accepts_bnpl,
         accepts_cashback = excluded.accepts_cashback,
         accepts_credit = excluded.accepts_credit,
         delivery_zones = excluded.delivery_zones,
         whatsapp_orders = excluded.whatsapp_orders,
         updated_at = excluded.updated_at`
    )
    .run(
      merchant.id,
      active,
      wholesaleCategory,
      minOrderCents,
      networkDiscountPct,
      acceptsBnpl,
      acceptsCashback,
      acceptsCredit,
      deliveryZones,
      whatsappOrders,
      ts
    );

  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: active ? 'NETWORK_SUPPLIER_ENABLED' : 'NETWORK_SUPPLIER_PAUSED',
    result: 'OK',
    ip: clientIp(req)
  });

  res.json({
    supplier: {
      active,
      wholesale_category: wholesaleCategory,
      min_order_cents: minOrderCents,
      network_discount_pct: networkDiscountPct,
      accepts_bnpl: acceptsBnpl,
      accepts_cashback: acceptsCashback,
      accepts_credit: acceptsCredit,
      delivery_zones: deliveryZones,
      whatsapp_orders: whatsappOrders
    }
  });
});

// ── 3. BNPL Diario 0% con escala de días de gracia ────────────────────────────

phase4Router.get('/bnpl', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const [profile, cashback] = await Promise.all([
    computeBnplProfile(merchant),
    ensureCashbackWallet(merchant.id)
  ]);
  res.json({
    ...profile,
    cashback_balance_cents: cashback.balance_cents
  });
});

// CORE-06 / CORE-08: autenticar antes de idempotencia; validar línea no congelada, reglas del proveedor y descuento proporcional.
phase4Router.post('/bnpl/orders', phase4Limiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;

  const creditLine = (await db
    .prepare('SELECT status FROM credit_lines WHERE merchant_id = ? LIMIT 1')
    .get(merchant.id)) as { status?: string } | undefined;
  if (creditLine?.status === 'FROZEN') {
    return fail(res, 403, 'CREDIT_LINE_FROZEN', 'Tu línea de crédito está congelada. Reactiva tu cuenta antes de operar BNPL.');
  }

  const pinCheck = await checkPin(merchant.id, typeof b.pin === 'string' ? b.pin : '', {
    ip: clientIp(req),
    deviceId: headerString(req, 'x-device-id') || undefined,
    purpose: 'BNPL_ORDER'
  });
  if (!pinCheck.ok) {
    return fail(res, pinCheck.status, pinCheck.code, pinCheck.message, pinCheck.extra);
  }

  const supplierId = typeof b.supplier_id === 'string' ? b.supplier_id.trim() : '';
  const principalCents = Math.round(Number(b.principal_cents));
  const description = typeof b.description === 'string' && b.description.trim()
    ? b.description.trim().slice(0, 140)
    : 'Reposición de mercadería en red Kuota';
  const requestedCashbackCents = Math.max(0, Math.round(Number(b.apply_cashback_cents || 0)));

  if (!supplierId) return fail(res, 422, 'SUPPLIER_REQUIRED', 'Elige un proveedor de la red Kuota.');
  if (supplierId === merchant.id) return fail(res, 422, 'SELF_PURCHASE_BLOCKED', 'No puedes comprar con BNPL en tu propio comercio.');
  if (!Number.isFinite(principalCents) || principalCents < 2000 || principalCents > 500_000) {
    return fail(res, 422, 'AMOUNT_INVALID', 'El monto BNPL debe estar entre S/ 20.00 y S/ 5,000.00.');
  }

  // Resolver proveedor (afiliado base o comercio activo en network_suppliers)
  let supplierName = '';
  let discountPct = 5;
  let isMerchantSupplier = false;
  const baseSupplier = BASE_NETWORK_SUPPLIERS.find((s) => s.id === supplierId);
  if (baseSupplier) {
    supplierName = baseSupplier.name;
    discountPct = baseSupplier.network_discount_pct;
  } else {
    const ms = (await db
      .prepare(
        `SELECT ns.*, mp.business_name FROM network_suppliers ns
         JOIN merchant_profiles mp ON mp.id = ns.merchant_id
         WHERE ns.merchant_id = ? AND ns.active = TRUE AND ns.accepts_bnpl = TRUE`
      )
      .get(supplierId)) as Record<string, any> | undefined;
    if (!ms) return fail(res, 404, 'SUPPLIER_NOT_FOUND', 'Proveedor no disponible para BNPL.');
    if (Number(ms.min_order_cents || 0) > 0 && principalCents < Number(ms.min_order_cents)) {
      return fail(res, 422, 'MIN_ORDER_NOT_MET', `El monto mínimo de este proveedor es ${formatSoles(Number(ms.min_order_cents))}.`);
    }
    if (requestedCashbackCents > 0 && ms.accepts_cashback === false) {
      return fail(res, 422, 'CASHBACK_NOT_ACCEPTED', 'Este proveedor no acepta pago con cashback.');
    }
    supplierName = String(ms.business_name || 'Proveedor Kuota');
    discountPct = Math.min(30, Math.max(0, Number(ms.network_discount_pct ?? 5)));
    isMerchantSupplier = true;
  }

  const ts = nowIso();
  const orderId = 'bnpl_' + uuidv4().substring(0, 10);

  const outcome = await db.tx(async () => {
    await db.lock(`bnpl:${merchant.id}`);
    const profile = await computeBnplProfile(merchant);
    const cashbackWallet = await ensureCashbackWallet(merchant.id);

    const cashbackApplied = Math.min(requestedCashbackCents, cashbackWallet.balance_cents, principalCents);
    // CORE-08: exigir umbral mínimo de cashback (5% del principal o S/ 5.00) para desbloquear el descuento de red completo;
    // montos menores reciben solo descuento proporcional al cashback aplicado (evita abuso con S/ 0.01).
    const minCashbackForFullDiscount = Math.min(principalCents, Math.max(500, Math.round(principalCents * 0.05)));
    const discountCents = cashbackApplied > 0
      ? Math.min(
          principalCents - cashbackApplied,
          cashbackApplied >= minCashbackForFullDiscount
            ? Math.round(principalCents * (discountPct / 100))
            : Math.round(cashbackApplied * (discountPct / 100))
        )
      : 0;
    const financedCents = Math.max(0, principalCents - discountCents - cashbackApplied);

    if (financedCents > profile.available_cents) {
      return {
        error: {
          status: 422,
          code: 'BNPL_LIMIT_EXCEEDED',
          message: `Tu disponible BNPL es ${formatSoles(profile.available_cents)} y el monto a financiar es ${formatSoles(financedCents)}.`
        }
      };
    }

    if (cashbackApplied > 0) {
      const deb = await db
        .prepare(
          `UPDATE merchant_cashback_wallets
           SET balance_cents = balance_cents - ?, total_spent_network_cents = total_spent_network_cents + ?, updated_at = ?
           WHERE merchant_id = ? AND balance_cents >= ?`
        )
        .run(cashbackApplied, cashbackApplied, ts, merchant.id, cashbackApplied);
      if (deb.changes !== 1) {
        return { error: { status: 409, code: 'INSUFFICIENT_CASHBACK', message: 'Tu saldo de cashback cambió. Inténtalo nuevamente.' } };
      }
      await db
        .prepare(
          `INSERT INTO cashback_ledger (id, merchant_id, kind, amount_cents, discount_bonus_cents, ref_id, description, created_at)
           VALUES (?, ?, 'SPENT_NETWORK', ?, ?, ?, ?, ?)`
        )
        .run(
          randomId('cbk', 8),
          merchant.id,
          cashbackApplied,
          discountCents,
          orderId,
          `Compra en ${supplierName} (+${discountPct}% descuento red)`,
          ts
        );
    }

    const now = new Date();
    const dueGraceAt = addHours(now, profile.grace_days * 24).toISOString();
    const dueCreditAt = addHours(now, 60 * 24).toISOString();
    const initialStatus = financedCents === 0 ? 'PAID' : 'ACTIVE_GRACE';

    await db
      .prepare(
        `INSERT INTO bnpl_orders
         (id, merchant_id, supplier_id, supplier_name, description, principal_cents, cashback_applied_cents, discount_cents, financed_cents, grace_days, interest_rate_bps, interest_cents, total_due_cents, status, due_grace_at, due_credit_at, paid_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        orderId,
        merchant.id,
        supplierId,
        supplierName,
        description,
        principalCents,
        cashbackApplied,
        discountCents,
        financedCents,
        profile.grace_days,
        financedCents,
        initialStatus,
        dueGraceAt,
        dueCreditAt,
        initialStatus === 'PAID' ? ts : null,
        ts
      );

    if (isMerchantSupplier) {
      await db
        .prepare('UPDATE network_suppliers SET total_network_sales_cents = total_network_sales_cents + ?, updated_at = ? WHERE merchant_id = ?')
        .run(principalCents, ts, supplierId);
      await db
        .prepare(
          `INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at)
           VALUES (?, ?, 'NETWORK_ORDER', ?, ?, ?, ?)`
        )
        .run(
          randomId('ntf', 8),
          supplierId,
          `Pedido mayorista en la Red · ${formatSoles(principalCents)}`,
          `${merchant.business_name || 'Un comercio Kuota'} te compró: ${description}.`,
          orderId,
          ts
        );
    }

    const order = await db.prepare('SELECT * FROM bnpl_orders WHERE id = ?').get(orderId);
    return { order };
  });

  if ('error' in outcome && outcome.error) {
    return fail(res, outcome.error.status, outcome.error.code, outcome.error.message);
  }

  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: 'BNPL_ORDER_CREATED',
    target: orderId,
    result: 'OK',
    ip: clientIp(req)
  });

  res.status(201).json({ order: outcome.order });
});

phase4Router.post('/bnpl/orders/:id/pay', phase4Limiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (config.sandboxBlocked) {
    return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.');
  }
  if (!config.sandboxEnabled) {
    return fail(res, 503, 'REPAYMENT_GATEWAY_NOT_CONFIGURED', 'El pago directo de BNPL requiere pasarela en vivo.');
  }

  const order = (await db
    .prepare('SELECT * FROM bnpl_orders WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!order) return fail(res, 404, 'BNPL_ORDER_NOT_FOUND', 'Orden BNPL no encontrada.');
  if (order.status === 'PAID') return fail(res, 409, 'ALREADY_PAID', 'Esta orden BNPL ya está pagada.');
  if (order.status === 'CANCELLED') return fail(res, 409, 'ORDER_CANCELLED', 'Esta orden está cancelada.');

  const now = new Date();
  const ts = nowIso();
  const inGrace = order.status === 'ACTIVE_GRACE' && now <= new Date(String(order.due_grace_at));
  const interestBps = inGrace ? 0 : 500;
  const interestCents = inGrace ? 0 : Math.round(Number(order.financed_cents) * 0.05);
  const totalPaidCents = Number(order.financed_cents) + interestCents;

  const paidOk = await db.tx(async () => {
    await db.lock(`bnpl:${merchant.id}`);
    const upd = await db
      .prepare(
        `UPDATE bnpl_orders
         SET status = 'PAID', interest_rate_bps = ?, interest_cents = ?, total_due_cents = ?, paid_at = ?
         WHERE id = ? AND merchant_id = ? AND status IN ('ACTIVE_GRACE', 'CONVERTED_CREDIT')`
      )
      .run(interestBps, interestCents, totalPaidCents, ts, order.id, merchant.id);
    if (upd.changes !== 1) return false;

    if (inGrace && Number(order.financed_cents || 0) > 0) {
      await db
        .prepare("INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, 'BNPL_ON_TIME', 15, ?)")
        .run(randomId('sev', 8), merchant.id, order.id);
      await db
        .prepare('UPDATE credit_scores SET score = LEAST(850, score + 15) WHERE merchant_id = ?')
        .run(merchant.id);
    }
    return true;
  });
  if (!paidOk) return fail(res, 409, 'ALREADY_PAID', 'Esta orden BNPL ya fue pagada o actualizada.');

  const nextProfile = await computeBnplProfile(merchant);
  res.json({
    id: order.id,
    status: 'PAID',
    paid_in_grace: inGrace,
    interest_cents: interestCents,
    total_paid_cents: totalPaidCents,
    new_grace_days: nextProfile.grace_days,
    on_time_count: nextProfile.on_time_count,
    sandbox: true
  });
});

phase4Router.post('/bnpl/orders/:id/convert', phase4Limiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const order = (await db
    .prepare('SELECT * FROM bnpl_orders WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!order) return fail(res, 404, 'BNPL_ORDER_NOT_FOUND', 'Orden BNPL no encontrada.');
  if (order.status !== 'ACTIVE_GRACE') {
    return fail(res, 409, 'NOT_IN_GRACE', 'Solo una orden en periodo de gracia puede convertirse a crédito bimensual.');
  }

  const interestCents = Math.round(Number(order.financed_cents) * 0.05);
  const totalDueCents = Number(order.financed_cents) + interestCents;
  const dueCreditAt = addHours(new Date(), 60 * 24).toISOString();

  const converted = await db
    .prepare(
      `UPDATE bnpl_orders
       SET status = 'CONVERTED_CREDIT', interest_rate_bps = 500, interest_cents = ?, total_due_cents = ?, due_credit_at = ?
       WHERE id = ? AND merchant_id = ? AND status = 'ACTIVE_GRACE'`
    )
    .run(interestCents, totalDueCents, dueCreditAt, order.id, merchant.id);
  if (converted.changes !== 1) {
    return fail(res, 409, 'NOT_IN_GRACE', 'Esta orden ya no está en periodo de gracia.');
  }

  const updated = await db.prepare('SELECT * FROM bnpl_orders WHERE id = ?').get(order.id);
  res.json({
    order: updated,
    message: 'Orden convertida a crédito al 5% con plazo bimensual (60 días).'
  });
});

// ── 4. Resumen unificado Fase 3 + Fase 4 ──────────────────────────────────────

phase4Router.get('/phase4/summary', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const [cashback, bnpl, creditLine, score, supplier, store] = await Promise.all([
    ensureCashbackWallet(merchant.id),
    computeBnplProfile(merchant),
    db.prepare('SELECT level, total_limit_cents, used_cents, status FROM credit_lines WHERE merchant_id = ?').get(merchant.id) as Promise<Record<string, any> | undefined>,
    computeScore(merchant.id).catch(() => ({ total: 600 })),
    db.prepare('SELECT active, network_discount_pct, total_network_sales_cents FROM network_suppliers WHERE merchant_id = ?').get(merchant.id) as Promise<Record<string, any> | undefined>,
    db.prepare('SELECT slug, active FROM merchant_stores WHERE merchant_id = ?').get(merchant.id) as Promise<{ slug: string; active: boolean } | undefined>
  ]);
  const scoreVal = Number((score as any)?.total || 600);
  const scoreTier = scoreVal >= 750 ? 'EXCELENTE' : scoreVal >= 650 ? 'BUENO' : 'EN_CRECIMIENTO';

  res.json({
    cashback: {
      balance_cents: cashback.balance_cents,
      total_earned_cents: cashback.total_earned_cents
    },
    bnpl: {
      limit_cents: bnpl.limit_cents,
      available_cents: bnpl.available_cents,
      grace_days: bnpl.grace_days,
      on_time_count: bnpl.on_time_count,
      active_count: bnpl.active_orders.length
    },
    credit: {
      level: Number(creditLine?.level || 1),
      limit_cents: Number(creditLine?.total_limit_cents || 140_000),
      used_cents: Number(creditLine?.used_cents || 0),
      available_cents: Math.max(0, Number(creditLine?.total_limit_cents || 140_000) - Number(creditLine?.used_cents || 0)),
      score: scoreVal,
      tier: scoreTier
    },
    supplier: {
      active: Boolean(supplier?.active),
      network_discount_pct: Number(supplier?.network_discount_pct ?? 5),
      total_network_sales_cents: Number(supplier?.total_network_sales_cents || 0)
    },
    store: {
      active: Boolean(store?.active),
      slug: store?.slug ?? null
    }
  });
});
