// Núcleo de Kuota Agentic Commerce (ACTPRD Fase 3a + 3b · 30-nov-2026):
// Capa única compartida por las 4 puertas de entrada:
//   1) App Kuota (Comercio T1–T6/O1–O3 y Comprador B1–B9)
//   2) Tienda web (/t/:slug y /tienda/:slug · W1–W5)
//   3) API de agentes externos (UCP + servidor MCP · 7 operaciones estándar)
//   4) WhatsApp API (Agente de venta del comercio)
//
// Reglas clave del ACTPRD:
//   - Cero custodia de dinero: todo pedido de tienda genera su propio cupón 360 Pay (Modo A).
//   - Tarifa fija 360 Pay S/ 3.82 sin IGV; comisión Kuota 1 % mínimo S/ 5 + IGV.
//   - Stock único (Mi catálogo + store_products): se reserva al crear pedido, se descuenta al pagar,
//     y se libera automáticamente si vence el cupón o se cancela antes del pago.
//   - 7 estados de pedido: PENDING_PAYMENT -> PAID -> ACCEPTED/REJECTED -> SHIPPED -> DELIVERED (con código corto) -> CANCELLED/REFUNDED.
import { randomBytes } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { randomId } from '../security/crypto.js';
import { addHours, addMinutes, formatSoles, nowIso } from '../security/time.js';
import { centsToSoles, computeStorePaymentFees, pay360, pay360Enabled } from '../integrations/pay360.js';
import { customerFor } from '../security/pay360Links.js';
import { emitElectronicBoleta } from '../integrations/sunatBilling.js';
import { sendWhatsAppText } from '../integrations/messaging.js';
import { creditCashbackForPosSale } from './cashback.service.js';
import { emitMerchantSync } from './paymentEventsBus.js';
import { enqueueOutboxJob } from './resilience.service.js';

export type OrderChannel = 'WEB' | 'WHATSAPP' | 'KUOTA_AGENT' | 'EXTERNAL_AGENT' | 'WEB_STORE' | 'BUYER_AGENT' | 'WHATSAPP_CATALOG';
export type DeliveryType = 'PICKUP' | 'LOCAL' | 'PROVINCE';

export interface EnrichedStoreProduct {
  id: string;
  product_id: string;
  name: string;
  price_cents: number;
  compare_at_price_cents: number | null;
  description: string;
  rich_description_html: string;
  photos: string[];
  category: string;
  collections: string[];
  tags: string[];
  variants: Array<{ name: string; options: string[] }>;
  stock: number | null;
  reserved_stock: number;
  available_stock: number | null; // null = siempre disponible
  visible: boolean;
  status: 'PUBLISHED' | 'DRAFT' | 'ARCHIVED';
  hidden_from_storefront: boolean;
  weight_grams: number;
  weight_unit: 'g' | 'kg';
  sku: string | null;
  track_inventory: boolean;
  agent_excluded: boolean;
  is_frequent: boolean;
}

export interface DeliveryMethodRow {
  id: string;
  merchant_id: string;
  type: DeliveryType;
  label: string;
  zones: string[];
  fee_cents: number;
  eta_text: string;
  active: boolean;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function generateDeliveryCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export function generateSandboxPay360Code(): string {
  const num = randomBytes(4).readUInt32BE(0) % 90000000 + 10000000;
  return `360P${num}`;
}

export function buildPay360Instructions(paymentCode: string, amountCents: number, expiresAt: string, storeName: string) {
  return {
    provider: '360PAY',
    mode: pay360Enabled() ? 'LIVE_360PAY' : 'SANDBOX',
    sandbox_label: pay360Enabled() ? null : 'Simulado · sandbox',
    payment_code: paymentCode,
    amount_cents: amountCents,
    amount_formatted: formatSoles(amountCents),
    expires_at: expiresAt,
    steps: [
      'Abre la app de tu banco (BCP, BBVA, Interbank, Scotiabank) o Yape.',
      'Entra a «Pago de servicios» o «Yapear Servicios» y busca «360pay».',
      `Ingresa el código de pago ${paymentCode} por ${formatSoles(amountCents)} (${storeName}).`,
      'Confirma el pago: Kuota lo detectará automáticamente y emitirá tu boleta electrónica.'
    ]
  };
}

/** Garantiza que el comercio tenga al menos el método de entrega «Recojo en tienda» por defecto. */
export async function ensureDefaultDeliveryMethods(merchantId: string): Promise<DeliveryMethodRow[]> {
  const existing = (await db
    .prepare('SELECT * FROM delivery_methods WHERE merchant_id = ? ORDER BY type ASC, created_at ASC')
    .all(merchantId)) as Array<Record<string, any>>;

  if (existing.length === 0) {
    const merchant = (await db
      .prepare('SELECT address, zone, district FROM merchant_profiles WHERE id = ?')
      .get(merchantId)) as Record<string, any> | undefined;
    const pickupZone = [merchant?.address, merchant?.zone, merchant?.district].filter(Boolean).join(', ') || 'Dirección del comercio';
    const ts = nowIso();
    const idPickup = randomId('del', 8);
    const idLocal = randomId('del', 8);
    await db
      .prepare(
        `INSERT INTO delivery_methods (id, merchant_id, type, label, zones_json, fee_cents, eta_text, active, created_at)
         VALUES (?, ?, 'PICKUP', 'Recojo en tienda', ?, 0, 'Listo en 1 a 2 h', TRUE, ?)`
      )
      .run(idPickup, merchantId, JSON.stringify([pickupZone]), ts);
    await db
      .prepare(
        `INSERT INTO delivery_methods (id, merchant_id, type, label, zones_json, fee_cents, eta_text, active, created_at)
         VALUES (?, ?, 'LOCAL', 'Delivery local', ?, 1000, 'Mismo día (2 a 4 h)', TRUE, ?)`
      )
      .run(idLocal, merchantId, JSON.stringify([merchant?.district || 'Lima Metropolitana']), ts);
  }

  const rows = (await db
    .prepare('SELECT * FROM delivery_methods WHERE merchant_id = ? ORDER BY type ASC, created_at ASC')
    .all(merchantId)) as Array<Record<string, any>>;

  return rows.map((r) => ({
    id: String(r.id),
    merchant_id: String(r.merchant_id),
    type: r.type as DeliveryType,
    label: String(r.label),
    zones: safeJsonParse<string[]>(r.zones_json, []),
    fee_cents: Number(r.fee_cents || 0),
    eta_text: String(r.eta_text || 'Mismo día'),
    active: Boolean(r.active)
  }));
}

/** Libera reservas de stock y anula cupones 360 Pay de pedidos vencidos sin pagar (ACTPRD §3 & §6). */
export async function releaseExpiredReservations(merchantId?: string): Promise<number> {
  const now = nowIso();
  const expiredOrders = (await db
    .prepare(
      `SELECT o.id, o.merchant_id, o.items_json, op.id AS payment_id, op.provider_ref
       FROM store_orders o
       LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE o.status IN ('PENDING', 'PENDING_PAYMENT')
         AND o.expires_at IS NOT NULL
         AND o.expires_at < ?
         ${merchantId ? 'AND o.merchant_id = ?' : ''}
       LIMIT 50`
    )
    .all(...(merchantId ? [now, merchantId] : [now]))) as Array<Record<string, any>>;

  let released = 0;
  for (const ord of expiredOrders) {
    const upd = await db
      .prepare(
        "UPDATE store_orders SET status = 'CANCELLED', cancelled_at = ?, rejection_reason = COALESCE(rejection_reason, 'Cupón vencido sin pago') WHERE id = ? AND status IN ('PENDING', 'PENDING_PAYMENT')"
      )
      .run(now, ord.id);
    if (upd.changes !== 1) continue;
    released += 1;

    // Liberar stock reservado
    const items = safeJsonParse<Array<{ product_id?: string; qty?: number }>>(ord.items_json, []);
    for (const it of items) {
      if (it.product_id && Number(it.qty) > 0) {
        await db
          .prepare('UPDATE store_products SET reserved_stock = GREATEST(0, reserved_stock - ?) WHERE product_id = ?')
          .run(Number(it.qty), it.product_id);
      }
    }

    if (ord.payment_id) {
      await db
        .prepare("UPDATE order_payments SET status = 'EXPIRED' WHERE id = ? AND status = 'AWAITING_PAYMENT'")
        .run(ord.payment_id);
      if (ord.provider_ref && pay360Enabled() && !String(ord.provider_ref).startsWith('sbx_')) {
        await pay360.annulCoupon(String(ord.provider_ref)).catch(() => {});
      }
    }
  }
  return released;
}

/** Catálogo unificado de una tienda (Mi catálogo V5 + enriquecimiento de store_products). */
export async function getEnrichedStoreCatalog(
  merchantId: string,
  opts: { onlyVisible?: boolean; includeHidden?: boolean; forAgent?: boolean; q?: string; category?: string; collection?: string } = {}
): Promise<EnrichedStoreProduct[]> {
  await releaseExpiredReservations(merchantId);

  const rows = (await db
    .prepare(
      `SELECT p.id AS product_id, p.name, p.price_cents, p.is_frequent,
              sp.id AS sp_id, sp.description, sp.rich_description_html, sp.photos_json, sp.category, sp.variants_json,
              COALESCE(sp.stock, p.stock) AS stock, sp.reserved_stock, sp.visible, sp.agent_excluded,
              sp.status, sp.hidden_from_storefront, sp.compare_at_price_cents,
              sp.collections_json, sp.tags_json, sp.weight_grams, sp.weight_unit, COALESCE(sp.sku, p.barcode) AS sku, sp.track_inventory
       FROM products p
       LEFT JOIN store_products sp ON sp.product_id = p.id
       WHERE p.merchant_id = ? AND p.deleted_at IS NULL
       ORDER BY p.is_frequent DESC, p.sort_order ASC, p.created_at DESC
       LIMIT 150`
    )
    .all(merchantId)) as Array<Record<string, any>>;

  const qNorm = (opts.q || '').trim().toLowerCase();
  const catNorm = (opts.category || '').trim().toLowerCase();
  const colNorm = (opts.collection || '').trim().toLowerCase();

  return rows
    .map((r) => {
      const stock = r.stock === null || r.stock === undefined ? null : Number(r.stock);
      const reserved = Number(r.reserved_stock || 0);
      const available = stock === null ? null : Math.max(0, stock - reserved);
      const visible = r.visible === null || r.visible === undefined ? true : Boolean(r.visible);
      const rawStatus = String(r.status || 'PUBLISHED').toUpperCase();
      const status: 'PUBLISHED' | 'DRAFT' | 'ARCHIVED' =
        rawStatus === 'DRAFT' || rawStatus === 'ARCHIVED' ? rawStatus : 'PUBLISHED';
      const hiddenFromStorefront = Boolean(r.hidden_from_storefront);
      const compareAt =
        r.compare_at_price_cents !== null && r.compare_at_price_cents !== undefined
          ? Number(r.compare_at_price_cents)
          : null;
      const agentExcluded = Boolean(r.agent_excluded);
      return {
        id: String(r.sp_id || r.product_id),
        product_id: String(r.product_id),
        name: String(r.name),
        price_cents: Number(r.price_cents),
        compare_at_price_cents: compareAt,
        description: String(r.description || ''),
        rich_description_html: String(r.rich_description_html || ''),
        photos: safeJsonParse<string[]>(r.photos_json, []),
        category: String(r.category || 'General'),
        collections: safeJsonParse<string[]>(r.collections_json, []),
        tags: safeJsonParse<string[]>(r.tags_json, []),
        variants: safeJsonParse<Array<{ name: string; options: string[] }>>(r.variants_json, []),
        stock,
        reserved_stock: reserved,
        available_stock: available,
        visible,
        status,
        hidden_from_storefront: hiddenFromStorefront,
        weight_grams: Number(r.weight_grams || 0),
        weight_unit: r.weight_unit === 'kg' ? ('kg' as const) : ('g' as const),
        sku: r.sku ? String(r.sku) : null,
        track_inventory: r.track_inventory === null || r.track_inventory === undefined ? true : Boolean(r.track_inventory),
        agent_excluded: agentExcluded,
        is_frequent: Boolean(r.is_frequent)
      };
    })
    .filter((p) => {
      if (opts.onlyVisible) {
        if (!p.visible || p.status !== 'PUBLISHED') return false;
        if (!opts.includeHidden && p.hidden_from_storefront) return false;
      }
      if (opts.forAgent && (p.agent_excluded || p.hidden_from_storefront || p.status !== 'PUBLISHED')) return false;
      if (catNorm && catNorm !== 'all' && catNorm !== 'todas' && p.category.toLowerCase() !== catNorm) return false;
      if (colNorm && !p.collections.some((c) => c.toLowerCase() === colNorm)) return false;
      if (qNorm) {
        const hay = `${p.name} ${p.description} ${p.category} ${p.sku || ''} ${p.tags.join(' ')} ${p.collections.join(' ')}`.toLowerCase();
        const tokens = qNorm.split(/\s+/).filter(Boolean);
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
}

/** Carga una tienda pública activa (LIVE) por slug con datos del comercio y entrega. */
export async function getLiveStoreBySlug(slug: string): Promise<(Record<string, any> & { delivery_methods: DeliveryMethodRow[] }) | null> {
  const clean = slug.toLowerCase().trim();
  const row = (await db
    .prepare(
      `SELECT ms.*, mp.business_name, mp.category AS merchant_category, mp.zone, mp.district,
              mp.address, mp.ruc, mp.ruc_verified, mp.pay360_business_id
       FROM merchant_stores ms
       JOIN merchant_profiles mp ON mp.id = ms.merchant_id
       WHERE ms.slug = ? AND (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))`
    )
    .get(clean)) as Record<string, any> | undefined;
  if (!row) return null;
  const deliveryMethods = await ensureDefaultDeliveryMethods(String(row.merchant_id));
  return {
    ...row,
    delivery_methods: deliveryMethods.filter((d) => d.active)
  };
}

/** Operación 1 · store.describe (UCP + MCP + Web W1). */
export async function describeStorePublic(slug: string, origin: string) {
  const store = await getLiveStoreBySlug(slug);
  if (!store) return null;
  const products = await getEnrichedStoreCatalog(String(store.merchant_id), { onlyVisible: true, forAgent: false });
  const categories = Array.from(new Set(products.map((p) => p.category))).filter(Boolean);

  return {
    protocol: 'ucp/2026-01',
    compatible_protocols: ['UCP', 'MCP'],
    store: {
      id: store.merchant_id,
      slug: store.slug,
      name: store.title,
      business_name: store.business_name,
      tagline: store.tagline || '',
      logo_url: store.logo_url || store.avatar_url || null,
      theme_color: store.theme_color || '#1a3bb0',
      category: store.merchant_category || 'General',
      zone: store.zone || null,
      district: store.district || null,
      address: store.address || null,
      schedule_text: store.schedule_text,
      return_policy_text: store.return_policy_text,
      return_window_days: Number(store.return_window_days || 7),
      whatsapp_phone: store.whatsapp_phone || null,
      formal_verified: Boolean(store.ruc_verified),
      agents_mode: store.agents_mode || (store.accept_ai_agents ? 'ALL' : 'NONE'),
      agent_max_order_cents: Number(store.agent_max_order_cents || 200000),
      url: `${origin}/t/${store.slug}`,
      legacy_url: `${origin}/tienda/${store.slug}`,
      complaints_book_url: `${origin}/libro-de-reclamaciones`
    },
    capabilities: {
      currency: 'PEN',
      prices_include_igv: true,
      auto_electronic_boleta: Boolean(store.ruc_verified),
      payment_mode: 'MODE_A_APPROVE_IN_BANK',
      payment_providers: ['360PAY'],
      settlement_sla: '48 h hábiles directo al comercio (sin custodia de Kuota)',
      delivery_methods: store.delivery_methods,
      categories,
      product_count: products.length
    },
    endpoints: {
      ucp_discovery: `${origin}/.well-known/ucp`,
      ucp_catalog: `${origin}/api/v1/ucp/stores/${store.slug}/catalog`,
      ucp_quote: `${origin}/api/v1/ucp/stores/${store.slug}/quote`,
      ucp_orders: `${origin}/api/v1/ucp/orders`,
      mcp_server: `${origin}/api/v1/mcp`
    }
  };
}

/** Operación 3 · cart.quote (valida stock, modo de agentes, calcula envío y crea cotización con vencimiento 30 min). */
export async function quoteStoreCart(params: {
  slug: string;
  items: Array<{ product_id: string; qty: number; variant?: string }>;
  deliveryType?: DeliveryType;
  district?: string;
  agentType?: 'KUOTA' | 'EXTERNAL' | null;
  agentId?: string | null;
}) {
  const store = await getLiveStoreBySlug(params.slug);
  if (!store) return { ok: false as const, status: 404, code: 'STORE_NOT_FOUND', message: 'Tienda no disponible o pausada.' };

  const agentsMode = String(store.agents_mode || (store.accept_ai_agents ? 'ALL' : 'NONE'));
  if (params.agentType === 'EXTERNAL' && agentsMode !== 'ALL') {
    return { ok: false as const, status: 403, code: 'AGENTS_DISABLED', message: 'Esta tienda no acepta pedidos de agentes externos.' };
  }
  if (params.agentType === 'KUOTA' && agentsMode === 'NONE') {
    return { ok: false as const, status: 403, code: 'AGENTS_DISABLED', message: 'Esta tienda no acepta pedidos de agentes de IA.' };
  }

  const forAgent = Boolean(params.agentType);
  const catalog = await getEnrichedStoreCatalog(String(store.merchant_id), { onlyVisible: true, forAgent });
  const byId = new Map(catalog.map((p) => [p.product_id, p]));

  if (!Array.isArray(params.items) || params.items.length === 0) {
    return { ok: false as const, status: 422, code: 'ITEMS_REQUIRED', message: 'Agrega al menos un producto para cotizar.' };
  }

  const normalizedItems: Array<{ product_id: string; name: string; price_cents: number; qty: number; variant?: string }> = [];
  let subtotalCents = 0;
  for (const raw of params.items) {
    const qty = Math.max(1, Math.min(50, Math.floor(Number(raw?.qty || 1))));
    const prod = byId.get(String(raw?.product_id || ''));
    if (!prod) {
      return { ok: false as const, status: 404, code: 'PRODUCT_UNAVAILABLE', message: `Producto no disponible en esta tienda (${raw?.product_id || ''}).` };
    }
    if (prod.available_stock !== null && prod.available_stock < qty) {
      return {
        ok: false as const,
        status: 409,
        code: 'OUT_OF_STOCK',
        message: `Stock insuficiente para ${prod.name}. Disponible: ${prod.available_stock}.`
      };
    }
    subtotalCents += prod.price_cents * qty;
    normalizedItems.push({
      product_id: prod.product_id,
      name: prod.name,
      price_cents: prod.price_cents,
      qty,
      ...(raw?.variant ? { variant: String(raw.variant).slice(0, 60) } : {})
    });
  }

  const methods = store.delivery_methods as DeliveryMethodRow[];
  const requestedType: DeliveryType = params.deliveryType && ['PICKUP', 'LOCAL', 'PROVINCE'].includes(params.deliveryType)
    ? params.deliveryType
    : methods[0]?.type || 'PICKUP';
  const chosenMethod = methods.find((m) => m.type === requestedType) || methods[0] || {
    type: 'PICKUP' as DeliveryType,
    label: 'Recojo en tienda',
    fee_cents: 0,
    eta_text: 'Listo en 1 a 2 h',
    zones: []
  };

  const shippingCents = Number(chosenMethod.fee_cents || 0);
  const totalCents = subtotalCents + shippingCents;
  const maxAgentOrder = Number(store.agent_max_order_cents || 200000);
  const requiresManualMerchantAccept = forAgent && totalCents > maxAgentOrder;

  const quoteId = randomId('qt', 8);
  const expiresAt = addMinutes(new Date(), 30).toISOString();
  await db
    .prepare(
      `INSERT INTO agent_quotes (id, store_slug, merchant_id, agent_id, items_json, delivery_type, district, subtotal_cents, shipping_cents, total_cents, eta_text, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      quoteId,
      store.slug,
      store.merchant_id,
      params.agentId ?? null,
      JSON.stringify(normalizedItems),
      chosenMethod.type,
      params.district ? String(params.district).slice(0, 80) : null,
      subtotalCents,
      shippingCents,
      totalCents,
      chosenMethod.eta_text,
      expiresAt,
      nowIso()
    );

  return {
    ok: true as const,
    quote: {
      quote_id: quoteId,
      store_slug: store.slug,
      store_name: store.title,
      merchant_id: store.merchant_id,
      items: normalizedItems,
      delivery_type: chosenMethod.type,
      delivery_label: chosenMethod.label,
      district: params.district || null,
      eta_text: chosenMethod.eta_text,
      subtotal_cents: subtotalCents,
      shipping_cents: shippingCents,
      total_cents: totalCents,
      currency: 'PEN',
      prices_include_igv: true,
      requires_manual_merchant_accept: requiresManualMerchantAccept,
      expires_at: expiresAt
    }
  };
}

/**
 * Crea un pedido con reserva de stock y cupón 360 Pay (Modo A: «Apruébalo en tu banco»).
 * Si `autoMarkPaid` es true (solo flujos heredados v3.0 / KUOTA_BALANCE), lo confirma de inmediato.
 */
export async function createAgenticOrder(params: {
  slug: string;
  items: Array<{ product_id: string; qty: number; variant?: string }>;
  buyerId?: string | null;
  buyerName: string;
  buyerPhone: string | null;
  channel: OrderChannel;
  paymentMethod?: 'PAY360_COUPON' | 'KUOTA_PAYMENTS' | 'YAPE_PLIN' | 'KUOTA_BALANCE';
  deliveryType?: DeliveryType;
  deliveryAddress?: string | null;
  deliveryDistrict?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  quoteId?: string | null;
  orderIntentHash?: string | null;
  autoMarkPaid?: boolean;
}) {
  const agentType = params.channel === 'EXTERNAL_AGENT' ? 'EXTERNAL' : params.channel === 'KUOTA_AGENT' || params.channel === 'BUYER_AGENT' ? 'KUOTA' : null;
  const quoted = await quoteStoreCart({
    slug: params.slug,
    items: params.items,
    deliveryType: params.deliveryType,
    district: params.deliveryDistrict || undefined,
    agentType,
    agentId: params.agentId
  });
  if (!quoted.ok) return quoted;

  const q = quoted.quote;
  const ts = nowIso();
  const orderId = 'ord_' + uuidv4().substring(0, 10);
  const deliveryCode = generateDeliveryCode();
  const isWhatsApp = params.channel === 'WHATSAPP' || params.channel === 'WHATSAPP_CATALOG';
  const expiresAt = (isWhatsApp ? addHours(new Date(), 24) : addMinutes(new Date(), 30)).toISOString();
  const paymentMethod = params.paymentMethod || 'PAY360_COUPON';

  // Reservar stock en store_products (solo si existe registro con stock finito)
  for (const it of q.items) {
    const sp = (await db
      .prepare('SELECT id, stock, reserved_stock FROM store_products WHERE product_id = ?')
      .get(it.product_id)) as { id: string; stock: number | null; reserved_stock: number } | undefined;
    if (sp && sp.stock !== null) {
      const upd = await db
        .prepare('UPDATE store_products SET reserved_stock = reserved_stock + ? WHERE id = ? AND (stock - reserved_stock) >= ?')
        .run(it.qty, sp.id, it.qty);
      if (upd.changes !== 1) {
        return { ok: false as const, status: 409, code: 'OUT_OF_STOCK', message: `Sin stock suficiente para ${it.name}.` };
      }
    }
  }

  await db
    .prepare(
      `INSERT INTO store_orders (
         id, store_slug, merchant_id, buyer_id, buyer_name, buyer_phone, channel,
         agent_id, agent_name, items_json, subtotal_cents, shipping_cents, total_cents,
         delivery_type, delivery_address, delivery_district, delivery_eta, delivery_code,
         payment_method, status, expires_at, order_intent_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', ?, ?, ?)`
    )
    .run(
      orderId,
      q.store_slug,
      q.merchant_id,
      params.buyerId ?? null,
      params.buyerName,
      params.buyerPhone,
      params.channel,
      params.agentId ?? null,
      params.agentName ?? (params.channel === 'KUOTA_AGENT' ? 'Agente Kuota' : null),
      JSON.stringify(q.items),
      q.subtotal_cents,
      q.shipping_cents,
      q.total_cents,
      q.delivery_type,
      params.deliveryAddress || null,
      params.deliveryDistrict || null,
      q.eta_text,
      deliveryCode,
      paymentMethod,
      expiresAt,
      params.orderIntentHash ?? null,
      ts
    );

  if (params.quoteId) {
    await db.prepare('UPDATE agent_quotes SET used_order_id = ? WHERE id = ?').run(orderId, params.quoteId);
  }

  // Crear cupón 360 Pay (live si KUOTA_360PAY_API_KEY, si no simulador sandbox)
  const fees = computeStorePaymentFees(q.total_cents);
  let providerRef = `sbx_cpn_${randomId('c', 6)}`;
  let paymentCode = generateSandboxPay360Code();
  let qrPayload = `kuota://360pay?code=${paymentCode}&order=${orderId}&amount=${centsToSoles(q.total_cents).toFixed(2)}`;
  let payMode = 'SANDBOX';

  if (pay360Enabled() && paymentMethod !== 'KUOTA_BALANCE') {
    try {
      const storeRow = (await db
        .prepare('SELECT id, business_name, ruc, pay360_business_id FROM merchant_profiles WHERE id = ?')
        .get(q.merchant_id)) as { id?: string; business_name?: string | null; ruc?: string | null; pay360_business_id?: string | null } | undefined;
      const targetFields = storeRow?.pay360_business_id
        ? { business_id: storeRow.pay360_business_id }
        : {
            customer_id: await customerFor({
              id: String(q.merchant_id),
              business_name: storeRow?.business_name || q.store_name || 'Comercio Kuota',
              ruc: storeRow?.ruc ?? null
            })
          };
      const cpn = await pay360.createCoupon({
        ...targetFields,
        amount: centsToSoles(q.total_cents),
        external_ref: orderId,
        description: `Pedido ${orderId} · ${q.store_name}`.slice(0, 120),
        due_date: expiresAt,
        expiry_date: expiresAt
      });
      providerRef = cpn._id;
      paymentCode = cpn.coupon_code || paymentCode;
      qrPayload = cpn.qr_payload || `360PAY:${paymentCode}:${centsToSoles(q.total_cents).toFixed(2)}`;
      payMode = 'LIVE_360PAY';
    } catch (err) {
      // En sandbox/fallback no bloqueamos el pedido si el sandbox remoto no responde
      if (!config.sandboxEnabled) throw err;
    }
  }

  const orderPaymentId = randomId('opay', 8);
  await db
    .prepare(
      `INSERT INTO order_payments (
         id, order_id, merchant_id, provider, provider_ref, payment_code, qr_payload,
         amount_cents, pay360_fee_cents, kuota_fee_cents, expires_at, status,
         idempotency_key, mode, created_at
       ) VALUES (?, ?, ?, '360PAY', ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', ?, ?, ?)`
    )
    .run(
      orderPaymentId,
      orderId,
      q.merchant_id,
      providerRef,
      paymentCode,
      qrPayload,
      q.total_cents,
      fees.pay360_fee_cents,
      fees.kuota_fee_cents,
      expiresAt,
      `ordpay:${orderId}`,
      payMode,
      ts
    );

  if (params.autoMarkPaid) {
    const confirmed = await confirmAgenticOrderPayment(orderId, {
      providerRef,
      method: paymentMethod === 'KUOTA_BALANCE' ? 'KUOTA_BALANCE' : 'CARD',
      paidAt: ts
    });
    return { ok: true as const, order: confirmed.order, payment: confirmed.payment };
  }

  emitMerchantSync(String(q.merchant_id), 'orders', 'order.created', orderId, params.channel === 'WEB' || params.channel === 'WEB_STORE' ? 'storefront' : 'agent');
  emitMerchantSync(String(q.merchant_id), 'catalog', 'stock.reserved', orderId, 'storefront');

  return {
    ok: true as const,
    order: {
      id: orderId,
      store_slug: q.store_slug,
      store_name: q.store_name,
      merchant_id: q.merchant_id,
      channel: params.channel,
      agent_id: params.agentId ?? null,
      agent_name: params.agentName ?? (params.channel === 'KUOTA_AGENT' ? 'Agente Kuota' : null),
      items: q.items,
      subtotal_cents: q.subtotal_cents,
      shipping_cents: q.shipping_cents,
      total_cents: q.total_cents,
      delivery_type: q.delivery_type,
      delivery_address: params.deliveryAddress || null,
      delivery_district: params.deliveryDistrict || null,
      delivery_eta: q.eta_text,
      delivery_code: deliveryCode,
      payment_method: paymentMethod,
      status: 'PENDING_PAYMENT',
      sale_id: null,
      boleta_number: null,
      expires_at: expiresAt,
      created_at: ts
    },
    payment: {
      id: orderPaymentId,
      provider: '360PAY',
      provider_ref: providerRef,
      payment_code: paymentCode,
      qr_payload: qrPayload,
      status: 'AWAITING_PAYMENT',
      expires_at: expiresAt,
      mode: payMode,
      fees,
      instructions: buildPay360Instructions(paymentCode, q.total_cents, expiresAt, q.store_name)
    }
  };
}

/** Confirma el pago de un pedido (disparado por webhook PAYMENT_PAID de 360 Pay o sandbox). */
export async function confirmAgenticOrderPayment(
  orderId: string,
  opts: { providerRef?: string | null; method?: string; paidAt?: string } = {}
) {
  const ts = opts.paidAt || nowIso();
  const order = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any> | undefined;
  if (!order) throw Object.assign(new Error('Pedido no encontrado.'), { status: 404, code: 'ORDER_NOT_FOUND' });

  const existingPay = (await db.prepare('SELECT * FROM order_payments WHERE order_id = ?').get(orderId)) as Record<string, any> | undefined;
  if (['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(String(order.status))) {
    // Idempotente: si 360 Pay reenvía PAYMENT_PAID (corrección del banco), se trata como actualización.
    return {
      already_paid: true,
      order: formatOrderRow(order),
      payment: existingPay ?? null
    };
  }

  const items = safeJsonParse<Array<{ product_id?: string; name: string; price_cents: number; qty: number }>>(order.items_json, []);
  const concept = items
    .map((it) => (it.qty > 1 ? `${it.qty}x ${it.name}` : it.name))
    .join(', ')
    .slice(0, 140);
  const totalCents = Number(order.total_cents);
  const saleId = 'sale_' + uuidv4().substring(0, 10);

  // P0-03 / P0-07: Claim atómico + descuento de stock dentro de db.tx() para impedir doble confirmación/doble descuento.
  const claimed = await db.tx(async () => {
    const upd = await db
      .prepare("UPDATE store_orders SET status = 'PAID', sale_id = ?, paid_at = ? WHERE id = ? AND status IN ('PENDING', 'PENDING_PAYMENT')")
      .run(saleId, ts, orderId);
    if (upd.changes !== 1) return false;
    for (const it of items) {
      if (it.product_id && Number(it.qty) > 0) {
        await db
          .prepare(
            `UPDATE store_products
             SET stock = CASE WHEN stock IS NULL THEN NULL ELSE GREATEST(0, stock - ?) END,
                 reserved_stock = GREATEST(0, reserved_stock - ?),
                 updated_at = ?
             WHERE product_id = ?`
          )
          .run(Number(it.qty), Number(it.qty), ts, it.product_id);
        await db
          .prepare(
            `UPDATE products
             SET stock = CASE WHEN stock IS NULL THEN NULL ELSE GREATEST(0, stock - ?) END,
                 updated_at = ?
             WHERE id = ? AND merchant_id = ?`
          )
          .run(Number(it.qty), ts, it.product_id, order.merchant_id);
      }
    }
    return true;
  });

  if (!claimed) {
    const freshOrder = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any> | undefined;
    return {
      already_paid: true,
      order: formatOrderRow(freshOrder ?? order),
      payment: existingPay ?? null
    };
  }

  // Emitir boleta electrónica automática (comercio formal): reserva correlativo en tx corta y llama a OSE fuera del lock.
  const merchantRow = (await db
    .prepare('SELECT id, ruc, ruc_verified, business_name, address, billing_series, billing_enabled, ose_api_url, ose_api_token_enc FROM merchant_profiles WHERE id = ?')
    .get(order.merchant_id)) as Record<string, any> | undefined;

  let boletaNumber: string | null = null;
  if (merchantRow?.ruc_verified === true && merchantRow.ruc && merchantRow.billing_enabled !== false) {
    const series = String(merchantRow.billing_series || 'B001').toUpperCase().slice(0, 4);
    const { correlative, boletaId } = await db.tx(async () => {
      await db.lock(`boleta:${order.merchant_id}:${series}`);
      const seqRow = (await db
        .prepare('SELECT coalesce(max(correlative), 0) + 1 AS next_num FROM electronic_receipts WHERE merchant_id = ? AND series = ?')
        .get(order.merchant_id, series)) as { next_num: number } | undefined;
      const nextNum = Number(seqRow?.next_num || 1);
      const id = randomId('bol', 8);
      const num = `${series}-${String(nextNum).padStart(6, '0')}`;
      const igvCents = Math.round(totalCents - totalCents / 1.18);
      await db
        .prepare(
          `INSERT INTO electronic_receipts
           (id, merchant_id, payment_link_id, sale_id, receipt_type, series, correlative, number, customer_name, customer_phone, concept, amount_cents, igv_cents, currency, issuer_ruc, issuer_name, provider_status, sunat_hash, pdf_url, xml_url, ose_provider, sunat_accepted, sent_via_whatsapp, issued_at)
           VALUES (?, ?, NULL, ?, 'BOLETA', ?, ?, ?, ?, ?, ?, ?, ?, 'PEN', ?, ?, 'PENDING_OSE', NULL, NULL, NULL, 'PENDING', FALSE, FALSE, ?)`
        )
        .run(
          id,
          order.merchant_id,
          saleId,
          series,
          nextNum,
          num,
          String(order.buyer_name || 'Cliente Tienda Kuota'),
          order.buyer_phone ?? null,
          concept || 'Pedido Tienda Kuota',
          totalCents,
          igvCents,
          String(merchantRow.ruc),
          String(merchantRow.business_name || 'Comercio Kuota'),
          ts
        );
      return { correlative: nextNum, boletaId: id };
    });
    boletaNumber = `${series}-${String(correlative).padStart(6, '0')}`;
    const emission = await emitElectronicBoleta({
      merchantRuc: String(merchantRow.ruc),
      merchantName: String(merchantRow.business_name || 'Comercio Kuota'),
      merchantAddress: merchantRow.address ?? null,
      series,
      correlative,
      customerName: String(order.buyer_name || 'Cliente Tienda Kuota'),
      concept: concept || 'Pedido Tienda Kuota',
      amountCents: totalCents,
      issuedAtIso: ts,
      merchantOse: { apiUrl: merchantRow.ose_api_url, apiTokenEnc: merchantRow.ose_api_token_enc }
    });
    await db
      .prepare(
        `UPDATE electronic_receipts
         SET provider_status = ?, sunat_hash = ?, pdf_url = ?, xml_url = ?, ose_provider = ?, sunat_accepted = ?
         WHERE id = ?`
      )
      .run(
        emission.status,
        emission.sunat_hash,
        emission.pdf_url,
        emission.xml_url,
        emission.provider,
        emission.sunat_accepted,
        boletaId
      );
  }

  const ch = String(order.channel || 'WEB');
  const channelLabel =
    ch === 'EXTERNAL_AGENT'
      ? `Agente externo (${order.agent_name || 'IA'})`
      : ch === 'KUOTA_AGENT' || ch === 'BUYER_AGENT'
        ? 'Agente Kuota'
        : ch === 'WHATSAPP' || ch === 'WHATSAPP_CATALOG'
          ? 'WhatsApp'
          : 'Tienda Web';
  const saleSource = ch === 'EXTERNAL_AGENT' || ch === 'KUOTA_AGENT' || ch === 'BUYER_AGENT' ? 'AGENT_POS' : 'PAYMENT_LINK';

  await db
    .prepare(
      `INSERT INTO sales (id, merchant_id, source, amount_cents, concept, operation_ref, payer_name, channel_type, status, boleta_number, verified, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ONLINE', 'VALIDATED', ?, 1, ?)`
    )
    .run(
      saleId,
      order.merchant_id,
      saleSource,
      totalCents,
      `${channelLabel} · ${concept}`.slice(0, 160),
      String(orderId).toUpperCase(),
      String(order.buyer_name || 'Comprador Kuota'),
      boletaNumber,
      ts
    );

  // Score + Cashback 2.5%
  const pts = Math.max(5, Math.floor(totalCents / 1000));
  await db
    .prepare("INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, 'VERIFIED_SALE', ?, ?)")
    .run(randomId('sev', 8), order.merchant_id, pts, saleId);
  await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(pts, order.merchant_id);
  const cashbackCents = await creditCashbackForPosSale(db, String(order.merchant_id), saleId, totalCents, ts);

  const settlementExpectedAt = addHours(new Date(ts), 48).toISOString();
  await db
    .prepare("UPDATE store_orders SET status = 'PAID', sale_id = ?, boleta_number = ?, paid_at = ? WHERE id = ?")
    .run(saleId, boletaNumber, ts, orderId);

  if (existingPay) {
    await db
      .prepare(
        "UPDATE order_payments SET status = 'PAID', paid_at = ?, settlement_expected_at = ?, provider_ref = COALESCE(?, provider_ref) WHERE id = ?"
      )
      .run(ts, settlementExpectedAt, opts.providerRef ?? null, existingPay.id);
  }

  // Notificación sonora/in-app al comercio
  await db
    .prepare(
      `INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at)
       VALUES (?, ?, 'STORE_ORDER', ?, ?, ?, ?)`
    )
    .run(
      randomId('ntf', 8),
      order.merchant_id,
      `Pedido pagado (${channelLabel}) · ${formatSoles(totalCents)}`,
      `${order.buyer_name || 'Cliente'}: ${concept}${boletaNumber ? ` · Boleta ${boletaNumber}` : ''} · Entra a Ventas → Pedidos para aceptar.`,
      orderId,
      ts
    );

  // Si hay teléfono del comprador, encolamos aviso WhatsApp durable (Outbox con reintentos exponenciales)
  if (order.buyer_phone) {
    const waMsg = `¡Pago confirmado en ${merchantRow?.business_name || 'Kuota'}! Pedido ${orderId} por ${formatSoles(totalCents)}.${boletaNumber ? ` Boleta: ${boletaNumber}.` : ''} Tu código de entrega es: ${order.delivery_code}.`;
    await enqueueOutboxJob({
      jobType: 'WHATSAPP_BUYER_STATUS_ALERT',
      dedupeKey: `wa_buyer_paid:${orderId}`,
      merchantId: String(order.merchant_id),
      payload: { phone: String(order.buyer_phone), message: waMsg, order_id: orderId },
      runImmediately: true
    }).catch(() => {});
  }

  // Kuota v5.0/v5.1 Naked Commerce · Aviso operativo al WhatsApp del comercio vía cola Outbox durable
  const storeWaRow = (await db
    .prepare('SELECT whatsapp_phone, merchant_wa_approval_enabled FROM merchant_stores WHERE merchant_id = ? LIMIT 1')
    .get(order.merchant_id)) as { whatsapp_phone?: string | null; merchant_wa_approval_enabled?: boolean } | undefined;
  const merchantPhoneRow = (await db
    .prepare('SELECT phone FROM merchant_profiles WHERE id = ?')
    .get(order.merchant_id)) as { phone?: string | null } | undefined;
  const ownerWaPhone = storeWaRow?.whatsapp_phone || merchantPhoneRow?.phone || null;
  if (ownerWaPhone && storeWaRow?.merchant_wa_approval_enabled !== false) {
    const ownerMsg = `Nuevo pedido Kuota ${orderId} (${channelLabel}) por ${formatSoles(totalCents)}. Cliente: ${order.buyer_name || 'Cliente'}. Ítems: ${concept}.${boletaNumber ? ` Boleta: ${boletaNumber}.` : ''} Responde "ACEPTAR ${orderId}" (o 1) para confirmar, o "RECHAZAR ${orderId} motivo" (o 2) para rechazar.`;
    await enqueueOutboxJob({
      jobType: 'WHATSAPP_MERCHANT_ORDER_ALERT',
      dedupeKey: `wa_merchant_order:${orderId}`,
      merchantId: String(order.merchant_id),
      payload: { phone: String(ownerWaPhone), message: ownerMsg, order_id: orderId },
      runImmediately: true
    }).catch(() => {});
    await db.prepare('UPDATE store_orders SET wa_approval_notified_at = ? WHERE id = ?').run(ts, orderId).catch(() => {});
  }

  const refreshedOrder = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any>;
  const refreshedPay = (await db.prepare('SELECT * FROM order_payments WHERE order_id = ?').get(orderId)) as Record<string, any> | undefined;
  emitMerchantSync(String(order.merchant_id), 'orders', 'order.paid', orderId, 'storefront');
  emitMerchantSync(String(order.merchant_id), 'sales', 'sale.created', saleId, 'storefront');
  emitMerchantSync(String(order.merchant_id), 'catalog', 'stock.updated', orderId, 'storefront');
  return {
    already_paid: false,
    cashback_cents: cashbackCents,
    order: formatOrderRow(refreshedOrder),
    payment: refreshedPay ?? null
  };
}

/** Transiciones de estado del pedido (O2 + W5 + B6 + UCP/MCP order.cancel). */
export async function transitionAgenticOrder(
  orderId: string,
  action: 'accept' | 'reject' | 'ship' | 'deliver' | 'cancel',
  opts: { merchantId?: string; buyerId?: string; reason?: string; deliveryCode?: string; byBuyer?: boolean } = {}
) {
  const order = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any> | undefined;
  if (!order) return { ok: false as const, status: 404, code: 'ORDER_NOT_FOUND', message: 'Pedido no encontrado.' };
  if (opts.merchantId && order.merchant_id !== opts.merchantId) {
    return { ok: false as const, status: 403, code: 'FORBIDDEN', message: 'Este pedido no pertenece a tu comercio.' };
  }
  // SEC-03: fallar cerrado si el pedido no pertenece explícitamente a este comprador (incluye buyer_id IS NULL).
  if (opts.buyerId && (!order.buyer_id || String(order.buyer_id) !== opts.buyerId)) {
    return { ok: false as const, status: 403, code: 'FORBIDDEN', message: 'Este pedido no pertenece a tu cuenta.' };
  }

  const ts = nowIso();
  const st = String(order.status);

  if (action === 'accept') {
    if (st !== 'PAID') return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'Solo se pueden aceptar pedidos pagados.' };
    const u = await db.prepare("UPDATE store_orders SET status = 'ACCEPTED', accepted_at = ? WHERE id = ? AND status = 'PAID'").run(ts, orderId);
    if (u.changes !== 1) return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'El estado del pedido cambió concurrentemente.' };
    if (order.buyer_phone) {
      await sendWhatsAppText(String(order.buyer_phone), `Tu pedido ${orderId} fue aceptado por el comercio y ya está en preparación.`).catch(() => {});
    }
  } else if (action === 'reject') {
    if (st !== 'PAID' && st !== 'ACCEPTED') {
      return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'Solo se pueden rechazar pedidos pagados antes de despachar.' };
    }
    const reason = (opts.reason || 'Sin disponibilidad en tienda').trim().slice(0, 200);
    const u = await db.prepare("UPDATE store_orders SET status = 'REJECTED', rejection_reason = ?, cancelled_at = ? WHERE id = ? AND status IN ('PAID', 'ACCEPTED')").run(reason, ts, orderId);
    if (u.changes !== 1) return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'El estado del pedido cambió concurrentemente.' };
    // Abrir devolución automática pendiente de constancia del comercio (360 Pay no tiene reembolsos en API)
    await db
      .prepare(
        `INSERT INTO order_refunds (id, order_id, merchant_id, buyer_id, amount_cents, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'APPROVED_AWAITING_PROOF', ?)`
      )
      .run(randomId('ref', 8), orderId, order.merchant_id, order.buyer_id ?? null, Number(order.total_cents), `Pedido rechazado por el comercio: ${reason}`, ts);
  } else if (action === 'ship') {
    if (st !== 'ACCEPTED' && st !== 'PAID') {
      return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'Acepta el pedido antes de marcarlo en camino o listo.' };
    }
    const u = await db.prepare("UPDATE store_orders SET status = 'SHIPPED', accepted_at = COALESCE(accepted_at, ?), shipped_at = ? WHERE id = ? AND status IN ('PAID', 'ACCEPTED')").run(ts, ts, orderId);
    if (u.changes !== 1) return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'El estado del pedido cambió concurrentemente.' };
    if (order.buyer_phone) {
      const label = order.delivery_type === 'PICKUP' ? 'está listo para recoger' : 'va en camino';
      await sendWhatsAppText(String(order.buyer_phone), `Tu pedido ${orderId} ${label}. Muestra tu código de entrega: ${order.delivery_code}.`).catch(() => {});
    }
  } else if (action === 'deliver') {
    if (!['PAID', 'ACCEPTED', 'SHIPPED'].includes(st)) {
      return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'El pedido no está listo para entrega.' };
    }
    if (!opts.byBuyer && order.delivery_code) {
      const provided = String(opts.deliveryCode || '').trim().toUpperCase();
      if (!provided || provided !== String(order.delivery_code).toUpperCase()) {
        return {
          ok: false as const,
          status: 422,
          code: 'DELIVERY_CODE_INVALID',
          message: 'Ingresa el código de entrega de 6 caracteres que te muestra el comprador.'
        };
      }
    }
    const u = await db.prepare("UPDATE store_orders SET status = 'DELIVERED', delivered_at = ? WHERE id = ? AND status IN ('PAID', 'ACCEPTED', 'SHIPPED')").run(ts, orderId);
    if (u.changes !== 1) return { ok: false as const, status: 409, code: 'INVALID_STATE', message: 'El estado del pedido cambió concurrentemente.' };
  } else if (action === 'cancel') {
    if (!['PENDING', 'PENDING_PAYMENT'].includes(st)) {
      return { ok: false as const, status: 409, code: 'CANNOT_CANCEL_PAID', message: 'Solo se puede cancelar antes del pago. Si ya pagaste, solicita una devolución.' };
    }
    const u = await db
      .prepare("UPDATE store_orders SET status = 'CANCELLED', cancelled_at = ?, rejection_reason = ? WHERE id = ? AND status IN ('PENDING', 'PENDING_PAYMENT')")
      .run(ts, (opts.reason || 'Cancelado antes del pago').slice(0, 160), orderId);
    if (u.changes !== 1) return { ok: false as const, status: 409, code: 'CANNOT_CANCEL_PAID', message: 'El pedido ya fue procesado o cancelado.' };

    const items = safeJsonParse<Array<{ product_id?: string; qty?: number }>>(order.items_json, []);
    for (const it of items) {
      if (it.product_id && Number(it.qty) > 0) {
        await db.prepare('UPDATE store_products SET reserved_stock = GREATEST(0, reserved_stock - ?) WHERE product_id = ?').run(Number(it.qty), it.product_id);
      }
    }
    const pay = (await db.prepare('SELECT id, provider_ref FROM order_payments WHERE order_id = ?').get(orderId)) as
      | { id: string; provider_ref: string | null }
      | undefined;
    if (pay) {
      await db.prepare("UPDATE order_payments SET status = 'CANCELLED' WHERE id = ?").run(pay.id);
      if (pay.provider_ref && pay360Enabled() && !pay.provider_ref.startsWith('sbx_')) {
        await pay360.annulCoupon(pay.provider_ref).catch(() => {});
      }
    }
  }

  const updated = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any>;
  emitMerchantSync(String(order.merchant_id), 'orders', `order.${action}`, orderId, opts.byBuyer ? 'storefront' : 'app');
  if (action === 'reject') emitMerchantSync(String(order.merchant_id), 'refunds', 'refund.created', orderId, 'app');
  if (action === 'cancel') emitMerchantSync(String(order.merchant_id), 'catalog', 'stock.released', orderId, opts.byBuyer ? 'storefront' : 'app');
  return { ok: true as const, order: formatOrderRow(updated) };
}

export function formatOrderRow(r: Record<string, any>) {
  return {
    id: r.id,
    store_slug: r.store_slug,
    merchant_id: r.merchant_id,
    buyer_id: r.buyer_id ?? null,
    buyer_name: r.buyer_name ?? null,
    buyer_phone: r.buyer_phone ?? null,
    channel: r.channel,
    agent_id: r.agent_id ?? null,
    agent_name: r.agent_name ?? null,
    items: safeJsonParse<any[]>(r.items_json, []),
    subtotal_cents: Number(r.subtotal_cents ?? r.total_cents),
    shipping_cents: Number(r.shipping_cents ?? 0),
    total_cents: Number(r.total_cents),
    delivery_type: r.delivery_type || 'PICKUP',
    delivery_address: r.delivery_address ?? null,
    delivery_district: r.delivery_district ?? null,
    delivery_eta: r.delivery_eta ?? null,
    delivery_code: r.delivery_code ?? null,
    payment_method: r.payment_method,
    status: r.status,
    sale_id: r.sale_id ?? null,
    boleta_number: r.boleta_number ?? null,
    rejection_reason: r.rejection_reason ?? null,
    expires_at: r.expires_at ?? null,
    created_at: r.created_at,
    paid_at: r.paid_at ?? null,
    accepted_at: r.accepted_at ?? null,
    shipped_at: r.shipped_at ?? null,
    delivered_at: r.delivered_at ?? null,
    cancelled_at: r.cancelled_at ?? null,
    rating: r.rating ?? null,
    rating_comment: r.rating_comment ?? null,
    rated_at: r.rated_at ?? null
  };
}
