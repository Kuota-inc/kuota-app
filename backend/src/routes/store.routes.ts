// Fase 3 · Tienda Agentic Commerce:
//   - Generación en 1 clic a partir de Mi catálogo (V5), solo comercios formales (RUC).
//   - API pública de catálogo (/public/:slug) + Manifiesto estructurado para agentes de IA (/public/:slug/agent-manifest.json).
//   - Creación de pedidos web / agente de compras con conciliación automática en sales, boleta electrónica y cashback 2.5%.
import { Router, type Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { checkPin } from '../security/auth.js';
import { randomId, randomToken, sha256Hex } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import { rateLimit } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { formatSoles, limaDate, nowIso, parseTime } from '../security/time.js';
import { emitElectronicBoleta } from '../integrations/sunatBilling.js';
import { creditCashbackForPosSale } from '../services/cashback.service.js';
import { cleanupOrphanProductMedia } from '../services/mediaStorage.service.js';
import { emitMerchantSync, type MerchantSyncSource } from '../services/paymentEventsBus.js';
import { sendJsonWithEtag, withRedisJsonCache } from '../security/edgeCache.js';
import { saveValidatedProductMedia } from './agent/merchantTools.js';
import { scanProductWithAi, upsertGlobalGtinKnowledge } from '../services/aiProductScanner.service.js';
import { reindexMerchantCatalogEmbeddings, upsertProductEmbedding } from '../services/semanticSearch.service.js';
import {
  buildPay360Instructions,
  createAgenticOrder,
  ensureDefaultDeliveryMethods,
  formatOrderRow,
  getEnrichedStoreCatalog,
  releaseExpiredReservations,
  transitionAgenticOrder,
  type DeliveryType
} from '../services/agenticCommerce.service.js';

export const storeRouter = Router();

const publicOrderLimiter = rateLimit({ name: 'store-public-orders', windowMs: 60_000, max: 60 });
const aiScannerLimiter = rateLimit({ name: 'store-ai-product-scanner', windowMs: 60_000, max: 30 });

export function slugifyStoreName(input: string, fallbackSuffix = 'tienda'): string {
  const cleaned = input
    .normalize('NFD')
    .replace(/[\u0000-\u001f\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned.length >= 3 ? cleaned : `kuota-${fallbackSuffix.slice(-6).toLowerCase()}`;
}

/** Sanitiza HTML enriquecido del editor de productos (solo etiquetas seguras de formato; sin scripts/eventos). */
export function sanitizeRichHtml(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let out = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 8000);
  const allowed = new Set(['b', 'strong', 'i', 'em', 's', 'strike', 'u', 'p', 'br', 'div', 'span', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'a']);
  // SEC-06: iterar hasta punto fijo incluyendo la lista blanca de etiquetas para evitar reensamblado (ej. <<x>form>).
  let prev = '';
  for (let pass = 0; pass < 8 && out !== prev; pass++) {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, '');
    out = out.replace(/<(script|style|iframe|object|embed|svg|math|form|input|textarea|button|meta|link|base)[^>]*>[\s\S]*?<\/\1>/gi, '');
    out = out.replace(/<(script|style|iframe|object|embed|svg|math|form|input|textarea|button|meta|link|base)[^>]*\/?>/gi, '');
    out = out.replace(/[\s/]on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    out = out.replace(/(?:javascript|vbscript|data)\s*:/gi, '');
    out = out.replace(/<\/?([a-zA-Z0-9]+)([^>]*)>/g, (match, tagRaw: string, attrs: string) => {
      const tag = tagRaw.toLowerCase();
      if (!allowed.has(tag)) return '';
      if (match.startsWith('</')) return `</${tag}>`;
      if (tag === 'br') return '<br>';
      if (tag === 'a') {
        const hrefMatch = attrs.match(/href\s*=\s*(?:"(https?:\/\/[^"\s<>]+)"|'(https?:\/\/[^'\s<>]+)')/i);
        const href = (hrefMatch?.[1] || hrefMatch?.[2] || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">` : '<a>';
      }
      const alignMatch = attrs.match(/text-align\s*:\s*(left|center|right)/i);
      if (alignMatch) return `<${tag} style="text-align:${alignMatch[1].toLowerCase()}">`;
      return `<${tag}>`;
    });
  }
  return out.trim();
}

function safeHttpUrl(raw: unknown, maxLen = 600): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed.length <= 550_000 ? trimmed : null;
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed.slice(0, maxLen) : null;
}

export interface CustomStoreSection {
  id: string;
  kind: 'BENEFITS' | 'FAQ' | 'BANNER' | 'TESTIMONIALS';
  title: string;
  body: string;
  items: Array<{ title: string; text: string }>;
}

const CUSTOM_SECTION_KINDS = new Set(['BENEFITS', 'FAQ', 'BANNER', 'TESTIMONIALS']);

export function sanitizeCustomSections(raw: unknown): CustomStoreSection[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomStoreSection[] = [];
  for (let i = 0; i < raw.length && out.length < 8; i++) {
    const row = raw[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object') continue;
    const rawKind = String(row.kind || 'BANNER').toUpperCase();
    const kind = (CUSTOM_SECTION_KINDS.has(rawKind) ? rawKind : 'BANNER') as CustomStoreSection['kind'];
    const title = typeof row.title === 'string' ? row.title.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 90) : '';
    const body = typeof row.body === 'string' ? row.body.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 450) : '';
    const rawItems = Array.isArray(row.items) ? row.items : [];
    const items: Array<{ title: string; text: string }> = [];
    for (const it of rawItems.slice(0, 6)) {
      if (!it || typeof it !== 'object') continue;
      const obj = it as Record<string, unknown>;
      const t = typeof obj.title === 'string' ? obj.title.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80) : '';
      const tx = typeof obj.text === 'string' ? obj.text.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 240) : '';
      if (t || tx) items.push({ title: t, text: tx });
    }
    if (!title && !body && !items.length) continue;
    const id = typeof row.id === 'string' && /^[a-zA-Z0-9_-]{3,40}$/.test(row.id) ? row.id : `sec_${i + 1}`;
    out.push({ id, kind, title: title || 'Sección destacada', body, items });
  }
  return out;
}

export function parseCustomSections(rawJson: unknown): CustomStoreSection[] {
  if (Array.isArray(rawJson)) return sanitizeCustomSections(rawJson);
  if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
  try {
    return sanitizeCustomSections(JSON.parse(rawJson));
  } catch {
    return [];
  }
}

function safeSocialUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 260);
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

const ALLOWED_FORWARDED_KUOTA_HOSTS = new Set([
  'kuota.pro',
  'www.kuota.pro',
  'app.kuota.pro',
  'kuota-studio.vercel.app'
]);

// SEC-02: nunca reflejar X-Forwarded-Host / X-Forwarded-Proto arbitrarios en HTML, OAuth discovery o caches públicas.
export function requestOrigin(req: Request): string {
  const candidates = [
    (req.query as Record<string, unknown> | undefined)?.__kuota_host,
    req.headers['x-kuota-forwarded-host'],
    req.headers['x-forwarded-host'],
    req.get('host')
  ].map((v) => String(v || '').split(',')[0].trim().toLowerCase());

  for (const h of candidates) {
    if (ALLOWED_FORWARDED_KUOTA_HOSTS.has(h)) {
      return `https://${h}`;
    }
    if (!config.isProd && /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(h)) {
      const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim().toLowerCase();
      const proto = rawProto === 'https' ? 'https' : 'http';
      return `${proto}://${h}`;
    }
  }
  return 'https://kuota-studio.vercel.app';
}

function syncSource(req: Request): MerchantSyncSource {
  return String(req.headers['x-kuota-client'] || '').toLowerCase() === 'studio' ? 'studio' : 'app';
}

export interface StoreOrderItemInput {
  product_id: string;
  name: string;
  price_cents: number;
  qty: number;
}

export interface CreateStoreOrderParams {
  storeSlug: string;
  merchantId: string;
  buyerId?: string | null;
  buyerName: string | null;
  buyerPhone: string | null;
  channel: 'WEB_STORE' | 'BUYER_AGENT' | 'WHATSAPP_CATALOG';
  paymentMethod: 'KUOTA_BALANCE' | 'KUOTA_PAYMENTS' | 'YAPE_PLIN';
  items: StoreOrderItemInput[];
  autoMarkPaid: boolean;
}

/**
 * Crea un pedido en store_orders y, si queda pagado (KUOTA_BALANCE o KUOTA_PAYMENTS),
 * lo concilia en sales, emite boleta electrónica automática (si es comercio formal),
 * acumula cashback 2.5% y notifica al comercio.
 */
export async function createStoreOrderAndReconcile(params: CreateStoreOrderParams) {
  if (config.sandboxBlocked && params.autoMarkPaid) {
    const err = new Error('Modo degradado: KUOTA_SANDBOX=1 está bloqueado en producción.') as Error & { status?: number; code?: string };
    err.status = 503;
    err.code = 'SANDBOX_BLOCKED';
    throw err;
  }
  const ts = nowIso();
  const orderId = 'ord_' + uuidv4().substring(0, 10);
  const totalCents = params.items.reduce((acc, it) => acc + it.price_cents * it.qty, 0);
  const concept = params.items
    .map((it) => (it.qty > 1 ? `${it.qty}x ${it.name}` : it.name))
    .join(', ')
    .slice(0, 140);

  const merchantRow = (await db
    .prepare(
      'SELECT id, ruc, ruc_verified, business_name, address, billing_series, billing_enabled, ose_api_url, ose_api_token_enc FROM merchant_profiles WHERE id = ?'
    )
    .get(params.merchantId)) as Record<string, any> | undefined;

  let saleId: string | null = null;
  let boletaNumber: string | null = null;
  let cashbackCents = 0;

  if (params.autoMarkPaid) {
    saleId = 'sale_' + uuidv4().substring(0, 10);

    if (merchantRow?.ruc_verified === true && merchantRow.ruc && merchantRow.billing_enabled !== false) {
      const series = String(merchantRow.billing_series || 'B001').toUpperCase().slice(0, 4);
      await db.lock(`boleta:${params.merchantId}:${series}`);
      const seqRow = (await db
        .prepare('SELECT coalesce(max(correlative), 0) + 1 AS next_num FROM electronic_receipts WHERE merchant_id = ? AND series = ?')
        .get(params.merchantId, series)) as { next_num: number } | undefined;
      const correlative = Number(seqRow?.next_num || 1);
      boletaNumber = `${series}-${String(correlative).padStart(6, '0')}`;
      const igvCents = Math.round(totalCents - totalCents / 1.18);
      const emission = await emitElectronicBoleta({
        merchantRuc: String(merchantRow.ruc),
        merchantName: String(merchantRow.business_name || 'Comercio Kuota'),
        merchantAddress: merchantRow.address ?? null,
        series,
        correlative,
        customerName: params.buyerName || 'Cliente Tienda Kuota',
        concept: concept || 'Pedido Tienda Agentic',
        amountCents: totalCents,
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
          params.merchantId,
          saleId,
          series,
          correlative,
          boletaNumber,
          params.buyerName || 'Cliente Tienda Kuota',
          params.buyerPhone,
          concept || 'Pedido Tienda Agentic',
          totalCents,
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
    }

    const saleSource = params.channel === 'BUYER_AGENT' ? 'AGENT_POS' : 'PAYMENT_LINK';
    await db
      .prepare(
        `INSERT INTO sales (id, merchant_id, source, amount_cents, concept, operation_ref, payer_name, channel_type, status, boleta_number, verified, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ONLINE', 'VALIDATED', ?, 1, ?)`
      )
      .run(
        saleId,
        params.merchantId,
        saleSource,
        totalCents,
        `${params.channel === 'BUYER_AGENT' ? 'Agente IA · ' : 'Tienda · '}${concept}`.slice(0, 160),
        orderId.toUpperCase(),
        params.buyerName || 'Comprador Kuota',
        boletaNumber,
        ts
      );

    // Pre-scoring + Cashback 2.5%
    const pts = Math.max(5, Math.floor(totalCents / 1000));
    await db
      .prepare("INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, 'VERIFIED_SALE', ?, ?)")
      .run(randomId('sev', 8), params.merchantId, pts, saleId);
    await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(pts, params.merchantId);

    cashbackCents = await creditCashbackForPosSale(db, params.merchantId, saleId, totalCents, ts);

    await db
      .prepare(
        `INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at)
         VALUES (?, ?, 'STORE_ORDER', ?, ?, ?, ?)`
      )
      .run(
        randomId('ntf', 8),
        params.merchantId,
        `Nuevo pedido ${params.channel === 'BUYER_AGENT' ? 'de Agente IA' : 'en tu Tienda'} · ${formatSoles(totalCents)}`,
        `${params.buyerName || 'Cliente'}: ${concept}${boletaNumber ? ` · Boleta ${boletaNumber}` : ''}${cashbackCents > 0 ? ` · +${formatSoles(cashbackCents)} cashback` : ''}`,
        saleId,
        ts
      );
  }

  const status = params.autoMarkPaid ? 'PAID' : 'PENDING';
  await db
    .prepare(
      `INSERT INTO store_orders (id, store_slug, merchant_id, buyer_id, buyer_name, buyer_phone, channel, items_json, total_cents, payment_method, status, sale_id, boleta_number, created_at, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      orderId,
      params.storeSlug,
      params.merchantId,
      params.buyerId ?? null,
      params.buyerName,
      params.buyerPhone,
      params.channel,
      JSON.stringify(params.items),
      totalCents,
      params.paymentMethod,
      status,
      saleId,
      boletaNumber,
      ts,
      params.autoMarkPaid ? ts : null
    );

  return {
    id: orderId,
    store_slug: params.storeSlug,
    merchant_id: params.merchantId,
    channel: params.channel,
    items: params.items,
    total_cents: totalCents,
    payment_method: params.paymentMethod,
    status,
    sale_id: saleId,
    boleta_number: boletaNumber,
    cashback_cents: cashbackCents,
    created_at: ts,
    paid_at: params.autoMarkPaid ? ts : null
  };
}

// ── Rutas autenticadas del Comercio ───────────────────────────────────────────

storeRouter.get('/me', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const isFormal = merchant.ruc_verified === true;
  await releaseExpiredReservations(String(merchant.id));

  const store = (await db
    .prepare('SELECT * FROM merchant_stores WHERE merchant_id = ?')
    .get(merchant.id)) as Record<string, any> | undefined;

  const catalog = await getEnrichedStoreCatalog(String(merchant.id), { onlyVisible: false, forAgent: false });
  const deliveryMethods = await ensureDefaultDeliveryMethods(String(merchant.id));

  const sub = (await db
    .prepare(
      "SELECT plan_code, status FROM merchant_subscriptions WHERE merchant_id = ? AND product_code = 'SALES_AGENT' AND status = 'ACTIVE' ORDER BY started_at DESC LIMIT 1"
    )
    .get(merchant.id)) as { plan_code: string; status: string } | undefined;

  const stats = (await db
    .prepare(
      `SELECT
         count(*) AS total_orders,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') THEN 1 ELSE 0 END), 0) AS paid_orders,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') THEN total_cents ELSE 0 END), 0) AS revenue_cents,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') AND channel IN ('WEB', 'WEB_STORE') THEN total_cents ELSE 0 END), 0) AS web_cents,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') AND channel IN ('WHATSAPP', 'WHATSAPP_CATALOG') THEN total_cents ELSE 0 END), 0) AS whatsapp_cents,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') AND channel IN ('KUOTA_AGENT', 'BUYER_AGENT') THEN total_cents ELSE 0 END), 0) AS kuota_agent_cents,
         coalesce(sum(CASE WHEN status IN ('PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED') AND channel = 'EXTERNAL_AGENT' THEN total_cents ELSE 0 END), 0) AS external_agent_cents,
         coalesce(sum(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END), 0) AS awaiting_accept_count
       FROM store_orders WHERE merchant_id = ?`
    )
    .get(merchant.id)) as Record<string, any>;

  const refundsRow = (await db
    .prepare("SELECT count(*) AS cnt FROM order_refunds WHERE merchant_id = ? AND status IN ('REQUESTED', 'APPROVED_AWAITING_PROOF', 'DISPUTED')")
    .get(merchant.id)) as { cnt: number };

  const collections = (await db
    .prepare('SELECT * FROM store_collections WHERE merchant_id = ? ORDER BY sort_order ASC, created_at DESC LIMIT 60')
    .all(merchant.id)) as Array<Record<string, any>>;

  const origin = requestOrigin(req);
  const suggestedSlug = store?.slug || slugifyStoreName(String(merchant.business_name || 'mi-tienda'), String(merchant.id));

  res.json({
    is_formal: isFormal,
    merchant_name: merchant.business_name,
    merchant_zone: merchant.zone ?? null,
    merchant_district: merchant.district ?? null,
    merchant_address: merchant.address ?? null,
    has_agent_store_plan: sub?.plan_code === 'AGENT_STORE',
    active_agent_plan: sub?.plan_code ?? null,
    plan_pricing: { code: 'AGENT_STORE', name: 'Agente + Tienda', monthly_cents: 33700, conversations: '1,500+' },
    suggested_slug: suggestedSlug,
    store: store ? { ...store, custom_sections: parseCustomSections(store.custom_sections_json) } : null,
    storefront_url: store ? `${origin}/t/${store.slug}` : null,
    studio_url: `${origin}/studio`,
    legacy_storefront_url: store ? `${origin}/tienda/${store.slug}` : null,
    agent_manifest_url: store ? `${origin}/api/v1/store/public/${store.slug}/agent-manifest.json` : null,
    ucp_url: store ? `${origin}/api/v1/ucp/stores/${store.slug}` : null,
    mcp_url: `${origin}/api/v1/mcp`,
    catalog_count: catalog.length,
    catalog,
    collections,
    delivery_methods: deliveryMethods,
    pending_refunds_count: Number(refundsRow?.cnt || 0),
    stats: {
      total_orders: Number(stats?.total_orders || 0),
      paid_orders: Number(stats?.paid_orders || 0),
      revenue_cents: Number(stats?.revenue_cents || 0),
      awaiting_accept_count: Number(stats?.awaiting_accept_count || 0),
      by_channel: {
        web_cents: Number(stats?.web_cents || 0),
        whatsapp_cents: Number(stats?.whatsapp_cents || 0),
        kuota_agent_cents: Number(stats?.kuota_agent_cents || 0),
        external_agent_cents: Number(stats?.external_agent_cents || 0)
      }
    }
  });
});

storeRouter.put('/me', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) {
    return fail(res, 403, 'RUC_REQUIRED', 'La Tienda Agentic Commerce requiere RUC verificado para cobrar con Kuota Payments y emitir boletas.');
  }

  const b = (req.body ?? {}) as Record<string, any>;
  const existing = (await db
    .prepare('SELECT * FROM merchant_stores WHERE merchant_id = ?')
    .get(merchant.id)) as Record<string, any> | undefined;

  const rawSlug = typeof b.slug === 'string' && b.slug.trim()
    ? slugifyStoreName(b.slug.trim(), String(merchant.id))
    : existing?.slug || slugifyStoreName(String(merchant.business_name || 'mi-tienda'), String(merchant.id));

  if (!/^[a-z0-9][a-z0-9-]{2,47}$/.test(rawSlug)) {
    return fail(res, 422, 'SLUG_INVALID', 'El enlace de tienda debe tener entre 3 y 48 caracteres (letras, números o guiones).');
  }

  const taken = (await db
    .prepare('SELECT merchant_id FROM merchant_stores WHERE slug = ? AND merchant_id <> ?')
    .get(rawSlug, merchant.id)) as { merchant_id: string } | undefined;
  if (taken) {
    return fail(res, 409, 'SLUG_TAKEN', 'Ese enlace de tienda ya está en uso por otro comercio. Prueba otro nombre.');
  }

  const title = typeof b.title === 'string' && b.title.trim().length >= 2
    ? b.title.trim().slice(0, 80)
    : existing?.title || String(merchant.business_name || 'Mi Tienda Kuota');
  const tagline = typeof b.tagline === 'string'
    ? b.tagline.trim().slice(0, 140)
    : existing?.tagline ?? `Compra directo en ${title} · Envíos y pagos con 360 Pay`;
  const whatsappPhone = typeof b.whatsapp_phone === 'string' && b.whatsapp_phone.trim()
    ? b.whatsapp_phone.trim().slice(0, 20)
    : existing?.whatsapp_phone ?? null;
  const logoUrl = b.logo_url !== undefined ? safeHttpUrl(b.logo_url, 600) : existing?.logo_url ?? null;

  const nextStatus =
    typeof b.status === 'string' && ['DRAFT', 'LIVE', 'PAUSED'].includes(b.status)
      ? b.status
      : typeof b.active === 'boolean'
        ? b.active
          ? 'LIVE'
          : 'PAUSED'
        : existing?.status || 'LIVE';
  const active = nextStatus === 'LIVE';

  const agentsMode =
    typeof b.agents_mode === 'string' && ['ALL', 'KUOTA_ONLY', 'NONE'].includes(b.agents_mode)
      ? b.agents_mode
      : typeof b.accept_ai_agents === 'boolean'
        ? b.accept_ai_agents
          ? 'ALL'
          : 'NONE'
        : existing?.agents_mode || 'ALL';
  const acceptAiAgents = agentsMode !== 'NONE';

  const agentMaxOrderCents =
    b.agent_max_order_cents !== undefined && Number.isFinite(Number(b.agent_max_order_cents))
      ? Math.max(1000, Math.min(5_000_000, Math.round(Number(b.agent_max_order_cents))))
      : Number(existing?.agent_max_order_cents || 200000);

  const scheduleText =
    typeof b.schedule_text === 'string' && b.schedule_text.trim()
      ? b.schedule_text.trim().slice(0, 140)
      : existing?.schedule_text || 'Lunes a sábado 9:00 a.m. – 8:00 p.m.';
  const returnPolicyText =
    typeof b.return_policy_text === 'string' && b.return_policy_text.trim()
      ? b.return_policy_text.trim().slice(0, 400)
      : existing?.return_policy_text || 'Cambios y devoluciones dentro de los 7 días calendario presentando tu boleta y el producto en buen estado.';
  const returnWindowDays =
    b.return_window_days !== undefined && Number.isFinite(Number(b.return_window_days))
      ? Math.max(1, Math.min(30, Math.round(Number(b.return_window_days))))
      : Number(existing?.return_window_days || 7);

  const themeColor = typeof b.theme_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.theme_color.trim())
    ? b.theme_color.trim()
    : existing?.theme_color || '#00248b';
  const accentColor = typeof b.accent_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.accent_color.trim())
    ? b.accent_color.trim()
    : existing?.accent_color || '#10b981';
  const bgColor = typeof b.bg_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.bg_color.trim())
    ? b.bg_color.trim()
    : existing?.bg_color || '#f9f9ff';
  const fontFamily = typeof b.font_family === 'string' && ['PLUS_JAKARTA', 'INTER', 'PLAYFAIR', 'SPACE_GROTESK', 'SYSTEM'].includes(b.font_family)
    ? b.font_family
    : existing?.font_family || 'PLUS_JAKARTA';
  const layoutStyle = typeof b.layout_style === 'string' && ['GRID', 'EDITORIAL', 'MINIMAL', 'CATALOG'].includes(b.layout_style)
    ? b.layout_style
    : existing?.layout_style || 'GRID';
  const buttonRadius = typeof b.button_radius === 'string' && ['SM', 'MD', 'FULL'].includes(b.button_radius)
    ? b.button_radius
    : existing?.button_radius || 'MD';
  const heroTitle = b.hero_title !== undefined
    ? (typeof b.hero_title === 'string' ? b.hero_title.trim().slice(0, 100) || null : null)
    : existing?.hero_title ?? null;
  const heroSubtitle = b.hero_subtitle !== undefined
    ? (typeof b.hero_subtitle === 'string' ? b.hero_subtitle.trim().slice(0, 220) || null : null)
    : existing?.hero_subtitle ?? null;
  const bannerUrl = b.banner_url !== undefined ? safeHttpUrl(b.banner_url, 600) : existing?.banner_url ?? null;
  const announcementBar = b.announcement_bar !== undefined
    ? (typeof b.announcement_bar === 'string' ? b.announcement_bar.trim().slice(0, 160) || null : null)
    : existing?.announcement_bar ?? null;
  const announcementEnabled = typeof b.announcement_enabled === 'boolean'
    ? b.announcement_enabled
    : Boolean(existing?.announcement_enabled);
  const footerText = b.footer_text !== undefined
    ? (typeof b.footer_text === 'string' ? b.footer_text.trim().slice(0, 240) || null : null)
    : existing?.footer_text ?? null;
  const instagramUrl = b.instagram_url !== undefined ? safeSocialUrl(b.instagram_url) : existing?.instagram_url ?? null;
  const tiktokUrl = b.tiktok_url !== undefined ? safeSocialUrl(b.tiktok_url) : existing?.tiktok_url ?? null;
  const facebookUrl = b.facebook_url !== undefined ? safeSocialUrl(b.facebook_url) : existing?.facebook_url ?? null;
  const seoTitle = b.seo_title !== undefined
    ? (typeof b.seo_title === 'string' ? b.seo_title.trim().slice(0, 90) || null : null)
    : existing?.seo_title ?? null;
  const seoDescription = b.seo_description !== undefined
    ? (typeof b.seo_description === 'string' ? b.seo_description.trim().slice(0, 220) || null : null)
    : existing?.seo_description ?? null;
  const showWhatsappFab = typeof b.show_whatsapp_fab === 'boolean'
    ? b.show_whatsapp_fab
    : existing?.show_whatsapp_fab !== false;
  const showAgentBadge = typeof b.show_agent_badge === 'boolean'
    ? b.show_agent_badge
    : existing?.show_agent_badge !== false;
  const customSections = Array.isArray(b.custom_sections)
    ? sanitizeCustomSections(b.custom_sections)
    : parseCustomSections(existing?.custom_sections_json);
  const customSectionsJson = JSON.stringify(customSections);

  const ts = nowIso();
  const publishedAt = active ? existing?.published_at || ts : existing?.published_at || null;

  await db
    .prepare(
      `INSERT INTO merchant_stores (
         merchant_id, slug, title, tagline, whatsapp_phone, logo_url,
         active, status, accept_ai_agents, agents_mode, agent_max_order_cents,
         schedule_text, return_policy_text, return_window_days, theme_color,
         hero_title, hero_subtitle, banner_url, announcement_bar, announcement_enabled,
         font_family, layout_style, button_radius, accent_color, bg_color,
         footer_text, instagram_url, tiktok_url, facebook_url,
         seo_title, seo_description, show_whatsapp_fab, show_agent_badge, custom_sections_json,
         published_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (merchant_id) DO UPDATE SET
         slug = excluded.slug,
         title = excluded.title,
         tagline = excluded.tagline,
         whatsapp_phone = excluded.whatsapp_phone,
         logo_url = excluded.logo_url,
         active = excluded.active,
         status = excluded.status,
         accept_ai_agents = excluded.accept_ai_agents,
         agents_mode = excluded.agents_mode,
         agent_max_order_cents = excluded.agent_max_order_cents,
         schedule_text = excluded.schedule_text,
         return_policy_text = excluded.return_policy_text,
         return_window_days = excluded.return_window_days,
         theme_color = excluded.theme_color,
         hero_title = excluded.hero_title,
         hero_subtitle = excluded.hero_subtitle,
         banner_url = excluded.banner_url,
         announcement_bar = excluded.announcement_bar,
         announcement_enabled = excluded.announcement_enabled,
         font_family = excluded.font_family,
         layout_style = excluded.layout_style,
         button_radius = excluded.button_radius,
         accent_color = excluded.accent_color,
         bg_color = excluded.bg_color,
         footer_text = excluded.footer_text,
         instagram_url = excluded.instagram_url,
         tiktok_url = excluded.tiktok_url,
         facebook_url = excluded.facebook_url,
         seo_title = excluded.seo_title,
         seo_description = excluded.seo_description,
         show_whatsapp_fab = excluded.show_whatsapp_fab,
         show_agent_badge = excluded.show_agent_badge,
         custom_sections_json = excluded.custom_sections_json,
         published_at = COALESCE(merchant_stores.published_at, excluded.published_at),
         updated_at = excluded.updated_at`
    )
    .run(
      merchant.id,
      rawSlug,
      title,
      tagline,
      whatsappPhone,
      logoUrl,
      active,
      nextStatus,
      acceptAiAgents,
      agentsMode,
      agentMaxOrderCents,
      scheduleText,
      returnPolicyText,
      returnWindowDays,
      themeColor,
      heroTitle,
      heroSubtitle,
      bannerUrl,
      announcementBar,
      announcementEnabled,
      fontFamily,
      layoutStyle,
      buttonRadius,
      accentColor,
      bgColor,
      footerText,
      instagramUrl,
      tiktokUrl,
      facebookUrl,
      seoTitle,
      seoDescription,
      showWhatsappFab,
      showAgentBadge,
      customSectionsJson,
      publishedAt,
      ts,
      ts
    );

  await ensureDefaultDeliveryMethods(String(merchant.id));
  const updated = (await db.prepare('SELECT * FROM merchant_stores WHERE merchant_id = ?').get(merchant.id)) as Record<string, any>;
  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: active ? 'STORE_ACTIVATED' : 'STORE_PAUSED',
    target: rawSlug,
    result: 'OK',
    ip: clientIp(req)
  });

  const origin = requestOrigin(req);
  const removedStoreMedia: unknown[] = [];
  if (existing?.logo_url && existing.logo_url !== updated.logo_url) removedStoreMedia.push(existing.logo_url);
  if (existing?.banner_url && existing.banner_url !== updated.banner_url) removedStoreMedia.push(existing.banner_url);
  if (removedStoreMedia.length) {
    void cleanupOrphanProductMedia(String(merchant.id), removedStoreMedia).catch(() => {});
  }
  emitMerchantSync(String(merchant.id), 'store', 'store.updated', String(updated.slug), syncSource(req));
  res.json({
    store: { ...updated, custom_sections: parseCustomSections(updated.custom_sections_json) },
    storefront_url: `${origin}/t/${updated.slug}`,
    legacy_storefront_url: `${origin}/tienda/${updated.slug}`,
    ucp_url: `${origin}/api/v1/ucp/stores/${updated.slug}`,
    mcp_url: `${origin}/api/v1/mcp`,
    agent_manifest_url: `${origin}/api/v1/store/public/${updated.slug}/agent-manifest.json`
  });
});

// T5 / T6 · Publicar o pausar tienda (modo vacaciones sin perder catálogo)
storeRouter.post('/me/publish', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Requiere RUC verificado para publicar tu tienda.');
  const ts = nowIso();
  const upd = await db
    .prepare("UPDATE merchant_stores SET active = TRUE, status = 'LIVE', published_at = COALESCE(published_at, ?), updated_at = ? WHERE merchant_id = ?")
    .run(ts, ts, merchant.id);
  if (upd.changes === 0) return fail(res, 404, 'STORE_NOT_CREATED', 'Primero configura tu tienda en Crear mi tienda (T1).');
  const store = (await db.prepare('SELECT * FROM merchant_stores WHERE merchant_id = ?').get(merchant.id)) as Record<string, any>;
  const origin = requestOrigin(req);
  emitMerchantSync(String(merchant.id), 'store', 'store.published', String(store.slug), syncSource(req));
  res.json({ status: 'LIVE', store, storefront_url: `${origin}/t/${store.slug}` });
});

storeRouter.post('/me/pause', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const ts = nowIso();
  await db.prepare("UPDATE merchant_stores SET active = FALSE, status = 'PAUSED', updated_at = ? WHERE merchant_id = ?").run(ts, merchant.id);
  emitMerchantSync(String(merchant.id), 'store', 'store.paused', null, syncSource(req));
  res.json({ status: 'PAUSED', paused: true });
});

// T2 · Productos de la tienda (foto, descripción, stock, variantes, categoría, visible y exclusión de agentes)
storeRouter.get('/me/products', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const items = await getEnrichedStoreCatalog(String(merchant.id), { onlyVisible: false, forAgent: false });
  res.json({ items });
});

// Kuota v5.6 · Carga masiva transaccional de productos (hasta 100 ítems en una sola transacción)
storeRouter.post('/me/products/bulk', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!rawItems.length || rawItems.length > 100) {
    return fail(res, 422, 'BULK_ITEMS_INVALID', 'Envía entre 1 y 100 productos por lote.');
  }
  const upsert = req.body?.upsert !== false;
  const ts = nowIso();

  const existingRows = (await db
    .prepare(
      `SELECT p.id, p.name, sp.sku
       FROM products p
       LEFT JOIN store_products sp ON sp.product_id = p.id
       WHERE p.merchant_id = ? AND p.deleted_at IS NULL`
    )
    .all(merchant.id)) as Array<{ id: string; name: string; sku: string | null }>;

  const bySku = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const r of existingRows) {
    if (r.sku) bySku.set(r.sku.trim().toLowerCase(), r.id);
    if (r.name) byName.set(r.name.trim().toLowerCase(), r.id);
  }

  let created = 0;
  let updated = 0;
  const errors: Array<{ row: number; message: string }> = [];
  const touchedIds: string[] = [];

  await db.tx(async () => {
    for (let i = 0; i < rawItems.length; i++) {
      const b = (rawItems[i] ?? {}) as Record<string, any>;
      const name = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 120) : '';
      const priceCents =
        b.price_cents !== undefined && Number.isFinite(Number(b.price_cents)) && Number(b.price_cents) > 0
          ? Math.round(Number(b.price_cents))
          : b.price_soles !== undefined && Number.isFinite(Number(b.price_soles)) && Number(b.price_soles) > 0
            ? Math.round(Number(b.price_soles) * 100)
            : 0;

      if (!name) {
        errors.push({ row: i + 1, message: 'Nombre requerido (mín. 2 caracteres).' });
        continue;
      }
      if (!Number.isFinite(priceCents) || priceCents <= 0 || priceCents > 50_000_000) {
        errors.push({ row: i + 1, message: `Precio inválido para "${name}".` });
        continue;
      }

      const sku = typeof b.sku === 'string' && b.sku.trim() ? b.sku.trim().slice(0, 60) : null;
      const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 50) : 'General';
      const description = typeof b.description === 'string' ? b.description.trim().slice(0, 1200) : '';
      const stock =
        b.stock === null || b.stock === '' || b.stock === undefined
          ? null
          : Math.max(0, Math.min(99999, Math.floor(Number(b.stock))));
      const status = ['PUBLISHED', 'DRAFT', 'ARCHIVED'].includes(String(b.status || '').toUpperCase())
        ? String(b.status).toUpperCase()
        : 'PUBLISHED';
      const visible = status === 'PUBLISHED';

      const matchId = upsert
        ? (sku ? bySku.get(sku.toLowerCase()) : undefined) || byName.get(name.toLowerCase())
        : undefined;

      if (matchId) {
        await db
          .prepare('UPDATE products SET name = ?, price_cents = ?, stock = ?, barcode = COALESCE(?, barcode), updated_at = ? WHERE id = ? AND merchant_id = ?')
          .run(name, priceCents, stock, sku ? sku.slice(0, 48) : null, ts, matchId, merchant.id);
        await db
          .prepare(
            `INSERT INTO store_products (id, merchant_id, product_id, description, category, stock, visible, status, sku, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (product_id) DO UPDATE SET
               description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE store_products.description END,
               category = excluded.category,
               stock = excluded.stock,
               visible = excluded.visible,
               status = excluded.status,
               sku = COALESCE(excluded.sku, store_products.sku),
               updated_at = excluded.updated_at`
          )
          .run(randomId('sp', 8), merchant.id, matchId, description, category, stock, visible, status, sku, ts);
        updated += 1;
        touchedIds.push(matchId);
      } else {
        const productId = 'prd_' + uuidv4().substring(0, 10);
        await db
          .prepare('INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, barcode, stock, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?, ?)')
          .run(productId, merchant.id, name, priceCents, sku ? sku.slice(0, 48) : null, stock, ts, ts);
        await db
          .prepare(
            `INSERT INTO store_products (
               id, merchant_id, product_id, description, rich_description_html, photos_json, category,
               collections_json, tags_json, variants_json, stock, visible, status, hidden_from_storefront,
               compare_at_price_cents, weight_grams, weight_unit, sku, track_inventory, agent_excluded, updated_at
             ) VALUES (?, ?, ?, ?, '', '[]', ?, '[]', '[]', '[]', ?, ?, ?, FALSE, NULL, 0, 'g', ?, TRUE, FALSE, ?)`
          )
          .run(randomId('sp', 8), merchant.id, productId, description, category, stock, visible, status, sku, ts);
        if (sku) bySku.set(sku.toLowerCase(), productId);
        byName.set(name.toLowerCase(), productId);
        created += 1;
        touchedIds.push(productId);
      }
    }
  });

  if (touchedIds.length) {
    void reindexMerchantCatalogEmbeddings(String(merchant.id)).catch(() => {});
    emitMerchantSync(String(merchant.id), 'catalog', 'products.bulk_upserted', String(touchedIds.length), syncSource(req));
  }

  res.status(201).json({
    created,
    updated,
    failed: errors.length,
    total_processed: created + updated,
    errors
  });
});

// Kuota v5.6 · Actualización masiva de stock (botón "Guardar todo" en Inventario)
storeRouter.put('/me/inventory/bulk', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
  if (!updates.length || updates.length > 200) {
    return fail(res, 422, 'INVENTORY_UPDATES_INVALID', 'Envía entre 1 y 200 productos para actualizar stock.');
  }
  const ts = nowIso();
  let updatedCount = 0;

  await db.tx(async () => {
    for (const u of updates) {
      const productId = typeof u?.product_id === 'string' ? u.product_id.trim() : '';
      if (!productId) continue;
      const stock =
        u.stock === null || u.stock === '' || u.stock === undefined
          ? null
          : Math.max(0, Math.min(99999, Math.floor(Number(u.stock))));
      if (stock !== null && !Number.isFinite(stock)) continue;
      const r = await db
        .prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
        .run(stock, ts, productId, merchant.id);
      if (r.changes > 0) {
        await db
          .prepare(
            `INSERT INTO store_products (id, merchant_id, product_id, stock, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (product_id) DO UPDATE SET stock = excluded.stock, updated_at = excluded.updated_at`
          )
          .run(randomId('sp', 8), merchant.id, productId, stock, ts);
        updatedCount += 1;
      }
    }
  });

  if (updatedCount > 0) {
    emitMerchantSync(String(merchant.id), 'catalog', 'inventory.bulk_updated', String(updatedCount), syncSource(req));
  }
  res.json({ updated: updatedCount });
});

// T2 + Desktop Studio · Crear producto completo (Mi catálogo + store_products en una sola llamada)
storeRouter.post('/me/products', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const name = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 120) : '';
  const priceCents = Math.round(Number(b.price_cents));
  if (!name) return fail(res, 422, 'NAME_REQUIRED', 'Ingresa el título del producto (mínimo 2 caracteres).');
  if (!Number.isFinite(priceCents) || priceCents <= 0 || priceCents > 50_000_000) {
    return fail(res, 422, 'PRICE_INVALID', 'Ingresa un precio válido en soles.');
  }

  const productId = 'prd_' + uuidv4().substring(0, 10);
  const ts = nowIso();
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 1200) : '';
  const richHtml = sanitizeRichHtml(b.rich_description_html);
  const photos = Array.isArray(b.photos)
    ? b.photos.map((u: unknown) => safeHttpUrl(u, 600)).filter((u): u is string => Boolean(u)).slice(0, 8)
    : [];
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 50) : 'General';
  const collections = Array.isArray(b.collections)
    ? b.collections.map((c: unknown) => String(c).trim()).filter(Boolean).slice(0, 10)
    : [];
  const tags = Array.isArray(b.tags)
    ? b.tags.map((t: unknown) => String(t).trim().slice(0, 32)).filter(Boolean).slice(0, 20)
    : [];
  const variants = Array.isArray(b.variants) ? b.variants.slice(0, 8) : [];
  const stock = b.stock === null || b.stock === '' || b.stock === undefined ? null : Math.max(0, Math.min(99999, Math.floor(Number(b.stock))));
  const status = ['PUBLISHED', 'DRAFT', 'ARCHIVED'].includes(String(b.status || '').toUpperCase())
    ? String(b.status).toUpperCase()
    : 'PUBLISHED';
  const visible = typeof b.visible === 'boolean' ? b.visible : status === 'PUBLISHED';
  const hiddenFromStorefront = Boolean(b.hidden_from_storefront);
  const compareAt = b.compare_at_price_cents !== null && b.compare_at_price_cents !== undefined && b.compare_at_price_cents !== ''
    ? Math.max(0, Math.min(50_000_000, Math.round(Number(b.compare_at_price_cents))))
    : null;
  const weightGrams = Math.max(0, Math.min(1_000_000, Math.round(Number(b.weight_grams || 0))));
  const weightUnit = b.weight_unit === 'kg' ? 'kg' : 'g';
  const sku = typeof b.sku === 'string' && b.sku.trim() ? b.sku.trim().slice(0, 60) : null;
  const trackInventory = b.track_inventory !== false;
  const agentExcluded = Boolean(b.agent_excluded);

  await db.tx(async () => {
    await db
      .prepare('INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, barcode, stock, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?, ?)')
      .run(productId, merchant.id, name, priceCents, sku ? sku.slice(0, 48) : null, stock, ts, ts);
    await db
      .prepare(
        `INSERT INTO store_products (
           id, merchant_id, product_id, description, rich_description_html, photos_json, category,
           collections_json, tags_json, variants_json, stock, visible, status, hidden_from_storefront,
           compare_at_price_cents, weight_grams, weight_unit, sku, track_inventory, agent_excluded, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomId('sp', 8), merchant.id, productId, description, richHtml, JSON.stringify(photos), category,
        JSON.stringify(collections), JSON.stringify(tags), JSON.stringify(variants), stock, visible, status,
        hiddenFromStorefront, compareAt, weightGrams, weightUnit, sku, trackInventory, agentExcluded, ts
      );
  });

  await upsertProductEmbedding(String(merchant.id), productId).catch(() => {});
  emitMerchantSync(String(merchant.id), 'catalog', 'product.created', productId, syncSource(req));
  const all = await getEnrichedStoreCatalog(String(merchant.id), { onlyVisible: false, forAgent: false });
  res.status(201).json({ product: all.find((p) => p.product_id === productId) ?? null });
});

// Kuota v5.16–v5.19 · Escáner de cámara con Visión IA Multimodal Dual-Scale + GS1 GTIN Graph: reconoce producto desde foto y propone borrador
storeRouter.post('/me/products/ai-scan', aiScannerLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const scanned = await scanProductWithAi({
    merchant,
    imageBase64: req.body?.image_base64,
    roiCropBase64: req.body?.roi_crop_base64,
    focusBox2d: req.body?.focus_box_2d,
    hint: req.body?.hint,
    detectedBarcode: req.body?.detected_barcode
  });
  if (!scanned.ok) {
    return fail(res, scanned.status, scanned.code, scanned.message);
  }
  res.json({
    scan: scanned.draft,
    catalog_count: scanned.catalog_count
  });
});

// Kuota v5.16 · Confirmación del producto reconocido por IA -> aloja foto real + inserta/actualiza Mi catálogo + Tienda Agentic + vector semántico
storeRouter.post('/me/products/ai-confirm', aiScannerLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const name = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 120) : '';
  const priceCents = Math.round(Number(b.price_cents));
  if (!name) return fail(res, 422, 'NAME_REQUIRED', 'Confirma el nombre del producto (mínimo 2 caracteres).');
  if (!Number.isFinite(priceCents) || priceCents <= 0 || priceCents > 50_000_000) {
    return fail(res, 422, 'PRICE_INVALID', 'Confirma un precio válido en soles (mayor a S/ 0.00).');
  }

  const origin = requestOrigin(req);
  let hostedPhotoUrl: string | null = null;
  if (typeof b.image_base64 === 'string' && b.image_base64.trim()) {
    const savedMedia = await saveValidatedProductMedia(String(merchant.id), b.image_base64, origin);
    if (!savedMedia.ok) {
      return fail(res, savedMedia.status, savedMedia.code, savedMedia.message);
    }
    hostedPhotoUrl = savedMedia.media_url;
  }

  const ts = nowIso();
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 1200) : '';
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 50) : 'General';
  const tags = Array.isArray(b.tags)
    ? b.tags.map((t: unknown) => String(t || '').trim().slice(0, 32)).filter(Boolean).slice(0, 12)
    : [];
  const stock =
    b.stock === null || b.stock === '' || b.stock === undefined
      ? 10
      : Math.max(0, Math.min(99999, Math.floor(Number(b.stock))));
  const sku = typeof b.sku === 'string' && b.sku.trim() ? b.sku.trim().slice(0, 60) : null;
  const requestedUpdateId = typeof b.update_product_id === 'string' && b.update_product_id.trim() ? b.update_product_id.trim() : null;

  let finalProductId = 'prd_' + uuidv4().substring(0, 10);
  let updatedExisting = false;

  await db.tx(async () => {
    // Asegurar fila base de merchant_stores (en DRAFT si aún no está formalizado, o conservando estado actual)
    const existingStore = (await db
      .prepare('SELECT slug FROM merchant_stores WHERE merchant_id = ?')
      .get(merchant.id)) as { slug: string } | undefined;
    if (!existingStore) {
      const baseSlug = slugifyStoreName(String(merchant.business_name || 'tienda'), String(merchant.id));
      const conflict = await db.prepare('SELECT 1 FROM merchant_stores WHERE slug = ?').get(baseSlug);
      const slug = conflict ? `${baseSlug}-${String(merchant.id).slice(-4).toLowerCase()}` : baseSlug;
      const isFormal = merchant.ruc_verified === true;
      await db
        .prepare(
          `INSERT INTO merchant_stores (
             merchant_id, slug, title, tagline, whatsapp_phone, active, status,
             accept_ai_agents, agents_mode, agent_max_order_cents, theme_color, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, TRUE, 'ALL', 200000, '#1A3BB0', ?, ?)`
        )
        .run(
          merchant.id,
          slug,
          String(merchant.business_name || 'Mi Tienda Kuota'),
          'Catálogo oficial con pagos verificados',
          merchant.phone ?? null,
          isFormal,
          isFormal ? 'LIVE' : 'DRAFT',
          ts,
          ts
        );
    }

    if (requestedUpdateId) {
      const found = (await db
        .prepare('SELECT id FROM products WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
        .get(requestedUpdateId, merchant.id)) as { id: string } | undefined;
      if (found) {
        finalProductId = found.id;
        updatedExisting = true;
      }
    }

    if (updatedExisting) {
      const prevSp = (await db
        .prepare('SELECT photos_json FROM store_products WHERE product_id = ? AND merchant_id = ?')
        .get(finalProductId, merchant.id)) as { photos_json?: string } | undefined;
      let prevPhotos: string[] = [];
      try {
        prevPhotos = JSON.parse(prevSp?.photos_json || '[]');
      } catch {
        prevPhotos = [];
      }
      const nextPhotos = hostedPhotoUrl
        ? [hostedPhotoUrl, ...prevPhotos.filter((u) => u !== hostedPhotoUrl)].slice(0, 8)
        : prevPhotos;

      await db
        .prepare('UPDATE products SET name = ?, price_cents = ?, stock = ?, barcode = COALESCE(?, barcode), updated_at = ? WHERE id = ? AND merchant_id = ?')
        .run(name, priceCents, stock, sku ? sku.slice(0, 48) : null, ts, finalProductId, merchant.id);

      await db
        .prepare(
          `INSERT INTO store_products (
             id, merchant_id, product_id, description, photos_json, category, tags_json, stock, visible, status, sku, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'PUBLISHED', ?, ?)
           ON CONFLICT (product_id) DO UPDATE SET
             description = excluded.description,
             photos_json = excluded.photos_json,
             category = excluded.category,
             tags_json = excluded.tags_json,
             stock = excluded.stock,
             visible = TRUE,
             status = 'PUBLISHED',
             sku = COALESCE(excluded.sku, store_products.sku),
             updated_at = excluded.updated_at`
        )
        .run(
          randomId('sp', 8),
          merchant.id,
          finalProductId,
          description,
          JSON.stringify(nextPhotos),
          category,
          JSON.stringify(tags),
          stock,
          sku,
          ts
        );
    } else {
      const countRow = (await db
        .prepare('SELECT COUNT(*)::int AS cnt FROM products WHERE merchant_id = ? AND deleted_at IS NULL')
        .get(merchant.id)) as { cnt?: number } | undefined;
      const isFrequent = Number(countRow?.cnt || 0) < 8 ? 1 : 0;
      const photos = hostedPhotoUrl ? [hostedPhotoUrl] : [];

      await db
        .prepare(
          'INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, barcode, stock, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)'
        )
        .run(finalProductId, merchant.id, name, priceCents, isFrequent, sku ? sku.slice(0, 48) : null, stock, ts, ts);

      await db
        .prepare(
          `INSERT INTO store_products (
             id, merchant_id, product_id, description, rich_description_html, photos_json, category,
             collections_json, tags_json, variants_json, stock, visible, status, hidden_from_storefront,
             compare_at_price_cents, weight_grams, weight_unit, sku, track_inventory, agent_excluded, updated_at
           ) VALUES (?, ?, ?, ?, '', ?, ?, '[]', ?, '[]', ?, TRUE, 'PUBLISHED', FALSE, NULL, 0, 'g', ?, TRUE, FALSE, ?)`
        )
        .run(
          randomId('sp', 8),
          merchant.id,
          finalProductId,
          description,
          JSON.stringify(photos),
          category,
          JSON.stringify(tags),
          stock,
          sku,
          ts
        );
    }
  });

  await upsertProductEmbedding(String(merchant.id), finalProductId).catch(() => {});
  if (sku || b.barcode) {
    await upsertGlobalGtinKnowledge({
      barcodeOrSku: b.barcode || sku,
      name,
      brand: typeof b.brand === 'string' ? b.brand : null,
      presentation: typeof b.presentation === 'string' ? b.presentation : null,
      category,
      description,
      priceCents,
      source: 'MERCHANT_CONFIRMED'
    }).catch(() => false);
  }
  emitMerchantSync(String(merchant.id), 'catalog', updatedExisting ? 'product.updated' : 'product.created', finalProductId, syncSource(req));

  const all = await getEnrichedStoreCatalog(String(merchant.id), { onlyVisible: false, forAgent: false });
  res.status(201).json({
    product: all.find((p) => p.product_id === finalProductId) ?? null,
    media_url: hostedPhotoUrl,
    catalog_count: all.length,
    updated_existing: updatedExisting
  });
});

storeRouter.put('/me/products/:productId', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const prod = (await db
    .prepare('SELECT id, name, price_cents FROM products WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
    .get(req.params.productId, merchant.id)) as { id: string; name: string; price_cents: number } | undefined;
  if (!prod) return fail(res, 404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado en Mi catálogo.');

  const prevSp = (await db
    .prepare('SELECT * FROM store_products WHERE product_id = ? AND merchant_id = ?')
    .get(prod.id, merchant.id)) as Record<string, any> | undefined;

  const b = (req.body ?? {}) as Record<string, any>;
  const nextName = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 120) : prod.name;
  const nextPriceCents = b.price_cents !== undefined && Number.isFinite(Number(b.price_cents)) && Number(b.price_cents) > 0
    ? Math.min(50_000_000, Math.round(Number(b.price_cents)))
    : prod.price_cents;

  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 1200) : String(prevSp?.description || '');
  const richHtml = b.rich_description_html !== undefined ? sanitizeRichHtml(b.rich_description_html) : String(prevSp?.rich_description_html || '');
  const photos = Array.isArray(b.photos)
    ? b.photos.map((u: unknown) => safeHttpUrl(u, 600)).filter((u): u is string => Boolean(u)).slice(0, 8)
    : prevSp?.photos_json ? JSON.parse(String(prevSp.photos_json)) : [];
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 50) : String(prevSp?.category || 'General');
  const collections = Array.isArray(b.collections)
    ? b.collections.map((c: unknown) => String(c).trim()).filter(Boolean).slice(0, 10)
    : prevSp?.collections_json ? JSON.parse(String(prevSp.collections_json)) : [];
  const tags = Array.isArray(b.tags)
    ? b.tags.map((t: unknown) => String(t).trim().slice(0, 32)).filter(Boolean).slice(0, 20)
    : prevSp?.tags_json ? JSON.parse(String(prevSp.tags_json)) : [];
  const variants = Array.isArray(b.variants) ? b.variants.slice(0, 8) : prevSp?.variants_json ? JSON.parse(String(prevSp.variants_json)) : [];
  const stock = b.stock === undefined
    ? (prevSp?.stock ?? null)
    : (b.stock === null || b.stock === '' ? null : Math.max(0, Math.min(99999, Math.floor(Number(b.stock)))));
  const status = b.status !== undefined && ['PUBLISHED', 'DRAFT', 'ARCHIVED'].includes(String(b.status).toUpperCase())
    ? String(b.status).toUpperCase()
    : String(prevSp?.status || 'PUBLISHED');
  const visible = typeof b.visible === 'boolean' ? b.visible : (prevSp?.visible !== undefined ? Boolean(prevSp.visible) : status === 'PUBLISHED');
  const hiddenFromStorefront = typeof b.hidden_from_storefront === 'boolean' ? b.hidden_from_storefront : Boolean(prevSp?.hidden_from_storefront);
  const compareAt = b.compare_at_price_cents === undefined
    ? (prevSp?.compare_at_price_cents ?? null)
    : (b.compare_at_price_cents === null || b.compare_at_price_cents === '' ? null : Math.max(0, Math.min(50_000_000, Math.round(Number(b.compare_at_price_cents)))));
  const weightGrams = b.weight_grams !== undefined ? Math.max(0, Math.min(1_000_000, Math.round(Number(b.weight_grams || 0)))) : Number(prevSp?.weight_grams || 0);
  const weightUnit = b.weight_unit !== undefined ? (b.weight_unit === 'kg' ? 'kg' : 'g') : (prevSp?.weight_unit === 'kg' ? 'kg' : 'g');
  const sku = b.sku !== undefined ? (typeof b.sku === 'string' && b.sku.trim() ? b.sku.trim().slice(0, 60) : null) : (prevSp?.sku ?? null);
  const trackInventory = typeof b.track_inventory === 'boolean' ? b.track_inventory : (prevSp?.track_inventory !== false);
  const agentExcluded = typeof b.agent_excluded === 'boolean' ? b.agent_excluded : Boolean(prevSp?.agent_excluded);
  const ts = nowIso();

  await db.tx(async () => {
    await db
      .prepare('UPDATE products SET name = ?, price_cents = ?, stock = ?, barcode = COALESCE(?, barcode), updated_at = ? WHERE id = ? AND merchant_id = ?')
      .run(nextName, nextPriceCents, stock, sku ? sku.slice(0, 48) : null, ts, prod.id, merchant.id);
    await db
      .prepare(
        `INSERT INTO store_products (
           id, merchant_id, product_id, description, rich_description_html, photos_json, category,
           collections_json, tags_json, variants_json, stock, visible, status, hidden_from_storefront,
           compare_at_price_cents, weight_grams, weight_unit, sku, track_inventory, agent_excluded, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (product_id) DO UPDATE SET
           description = excluded.description,
           rich_description_html = excluded.rich_description_html,
           photos_json = excluded.photos_json,
           category = excluded.category,
           collections_json = excluded.collections_json,
           tags_json = excluded.tags_json,
           variants_json = excluded.variants_json,
           stock = excluded.stock,
           visible = excluded.visible,
           status = excluded.status,
           hidden_from_storefront = excluded.hidden_from_storefront,
           compare_at_price_cents = excluded.compare_at_price_cents,
           weight_grams = excluded.weight_grams,
           weight_unit = excluded.weight_unit,
           sku = excluded.sku,
           track_inventory = excluded.track_inventory,
           agent_excluded = excluded.agent_excluded,
           updated_at = excluded.updated_at`
      )
      .run(
        randomId('sp', 8), merchant.id, prod.id, description, richHtml, JSON.stringify(photos), category,
        JSON.stringify(collections), JSON.stringify(tags), JSON.stringify(variants), stock, visible, status,
        hiddenFromStorefront, compareAt, weightGrams, weightUnit, sku, trackInventory, agentExcluded, ts
      );
  });

  const prevPhotos: string[] = prevSp?.photos_json ? JSON.parse(String(prevSp.photos_json)) : [];
  const nextPhotoSet = new Set(photos);
  const removedPhotos = prevPhotos.filter((u) => !nextPhotoSet.has(u));
  if (removedPhotos.length) {
    void cleanupOrphanProductMedia(String(merchant.id), removedPhotos).catch(() => {});
  }

  emitMerchantSync(String(merchant.id), 'catalog', 'product.updated', prod.id, syncSource(req));
  const all = await getEnrichedStoreCatalog(String(merchant.id), { onlyVisible: false, forAgent: false });
  res.json({ product: all.find((p) => p.product_id === prod.id) ?? null });
});

storeRouter.delete('/me/products/:productId', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const ts = nowIso();
  const prevSp = (await db
    .prepare('SELECT photos_json FROM store_products WHERE product_id = ? AND merchant_id = ?')
    .get(req.params.productId, merchant.id)) as { photos_json?: string | null } | undefined;
  const upd = await db
    .prepare('UPDATE products SET deleted_at = ?, updated_at = ? WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
    .run(ts, ts, req.params.productId, merchant.id);
  if (upd.changes === 0) return fail(res, 404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.');
  if (prevSp?.photos_json) {
    try {
      const removed = JSON.parse(prevSp.photos_json);
      if (Array.isArray(removed) && removed.length) {
        void cleanupOrphanProductMedia(String(merchant.id), removed).catch(() => {});
      }
    } catch {
      /* noop */
    }
  }
  emitMerchantSync(String(merchant.id), 'catalog', 'product.deleted', String(req.params.productId), syncSource(req));
  res.json({ deleted: true, product_id: req.params.productId });
});

// Colecciones de tienda (Desktop Store Studio)
storeRouter.get('/me/collections', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const items = await db
    .prepare('SELECT * FROM store_collections WHERE merchant_id = ? ORDER BY sort_order ASC, created_at DESC LIMIT 60')
    .all(merchant.id);
  res.json({ items });
});

storeRouter.post('/me/collections', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const name = typeof b.name === 'string' && b.name.trim().length >= 2 ? b.name.trim().slice(0, 60) : '';
  if (!name) return fail(res, 422, 'COLLECTION_NAME_REQUIRED', 'Ingresa un nombre para la colección.');
  const slug = slugifyStoreName(typeof b.slug === 'string' && b.slug.trim() ? b.slug : name, randomId('col', 4));
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 240) : '';
  const imageUrl = safeHttpUrl(b.image_url, 500);
  const id = randomId('col', 8);
  const ts = nowIso();
  try {
    await db
      .prepare(
        `INSERT INTO store_collections (id, merchant_id, slug, name, description, image_url, sort_order, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?)`
      )
      .run(id, merchant.id, slug, name, description, imageUrl, Math.max(0, Number(b.sort_order || 0)), ts, ts);
  } catch {
    return fail(res, 409, 'COLLECTION_EXISTS', 'Ya existe una colección con ese nombre o enlace.');
  }
  const created = await db.prepare('SELECT * FROM store_collections WHERE id = ?').get(id);
  emitMerchantSync(String(merchant.id), 'collections', 'collection.created', id, syncSource(req));
  res.status(201).json({ collection: created });
});

storeRouter.delete('/me/collections/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await db.prepare('DELETE FROM store_collections WHERE id = ? AND merchant_id = ?').run(req.params.id, merchant.id);
  emitMerchantSync(String(merchant.id), 'collections', 'collection.deleted', String(req.params.id), syncSource(req));
  res.json({ deleted: true });
});

storeRouter.post('/me/products/:productId/suggest-description', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const prod = (await db
    .prepare('SELECT id, name, price_cents FROM products WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
    .get(req.params.productId, merchant.id)) as { id: string; name: string; price_cents: number } | undefined;
  if (!prod) return fail(res, 404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.');
  const cat = typeof req.body?.category === 'string' && req.body.category.trim() ? req.body.category.trim() : String(merchant.category || 'calidad');
  const suggestion = `${prod.name} de ${merchant.business_name} (${cat}). Precio final ${formatSoles(Number(prod.price_cents))} con IGV y boleta electrónica automática. Disponible para recojo o entrega coordinada.`;
  res.json({ suggestion });
});

// T3 · Métodos de entrega (PICKUP, LOCAL por zonas, PROVINCE)
storeRouter.get('/me/delivery', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const methods = await ensureDefaultDeliveryMethods(String(merchant.id));
  res.json({ methods });
});

storeRouter.put('/me/delivery', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rawMethods = Array.isArray(req.body?.methods) ? req.body.methods : [];
  if (!rawMethods.length) return fail(res, 422, 'DELIVERY_REQUIRED', 'Configura al menos un método de entrega.');

  const ts = nowIso();
  await db.tx(async () => {
    await db.prepare('DELETE FROM delivery_methods WHERE merchant_id = ?').run(merchant.id);
    for (const m of rawMethods.slice(0, 6)) {
      const type: DeliveryType = ['PICKUP', 'LOCAL', 'PROVINCE'].includes(m?.type) ? m.type : 'PICKUP';
      const label = typeof m?.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 60) : type === 'PICKUP' ? 'Recojo en tienda' : type === 'LOCAL' ? 'Delivery local' : 'Envío a provincia';
      const zones = Array.isArray(m?.zones)
        ? m.zones.map((z: unknown) => String(z).trim()).filter(Boolean).slice(0, 20)
        : typeof m?.zones === 'string'
          ? m.zones.split(',').map((z: string) => z.trim()).filter(Boolean).slice(0, 20)
          : [];
      const feeCents = type === 'PICKUP' ? 0 : Math.max(0, Math.min(50_000, Math.round(Number(m?.fee_cents || 0))));
      const etaText = typeof m?.eta_text === 'string' && m.eta_text.trim() ? m.eta_text.trim().slice(0, 60) : 'Mismo día (2 a 4 h)';
      const active = m?.active !== false;
      await db
        .prepare(
          `INSERT INTO delivery_methods (id, merchant_id, type, label, zones_json, fee_cents, eta_text, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(randomId('del', 8), merchant.id, type, label, JSON.stringify(zones), feeCents, etaText, active, ts);
    }
  });
  const methods = await ensureDefaultDeliveryMethods(String(merchant.id));
  emitMerchantSync(String(merchant.id), 'delivery', 'delivery.updated', null, syncSource(req));
  res.json({ methods });
});

// T4 · Controles de Agentes de IA (ALL | KUOTA_ONLY | NONE + tope + productos excluidos)
storeRouter.put('/me/agents', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const agentsMode = ['ALL', 'KUOTA_ONLY', 'NONE'].includes(b.agents_mode) ? b.agents_mode : 'ALL';
  const maxCents = Math.max(1000, Math.min(5_000_000, Math.round(Number(b.agent_max_order_cents || 200000))));
  const ts = nowIso();

  await db
    .prepare('UPDATE merchant_stores SET agents_mode = ?, accept_ai_agents = ?, agent_max_order_cents = ?, updated_at = ? WHERE merchant_id = ?')
    .run(agentsMode, agentsMode !== 'NONE', maxCents, ts, merchant.id);

  if (Array.isArray(b.excluded_product_ids)) {
    const excludedSet = new Set(b.excluded_product_ids.map((x: unknown) => String(x)));
    const prods = (await db.prepare('SELECT id FROM products WHERE merchant_id = ? AND deleted_at IS NULL').all(merchant.id)) as Array<{ id: string }>;
    for (const p of prods) {
      const ex = excludedSet.has(p.id);
      await db
        .prepare(
          `INSERT INTO store_products (id, merchant_id, product_id, agent_excluded, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (product_id) DO UPDATE SET agent_excluded = excluded.agent_excluded, updated_at = excluded.updated_at`
        )
        .run(randomId('sp', 8), merchant.id, p.id, ex, ts);
    }
  }
  emitMerchantSync(String(merchant.id), 'store', 'agents.updated', null, syncSource(req));
  res.json({ agents_mode: agentsMode, agent_max_order_cents: maxCents, updated: true });
});

// O1 · Pedidos del comercio (paginado, filtrable por estado/canal/búsqueda/fechas, con datos 360 Pay y devoluciones)
storeRouter.get('/me/orders', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await releaseExpiredReservations(String(merchant.id));
  const statusFilter = typeof req.query.status === 'string' && req.query.status !== 'ALL' ? req.query.status.toUpperCase() : null;
  const channelFilter = typeof req.query.channel === 'string' && req.query.channel !== 'ALL' ? req.query.channel.toUpperCase() : null;
  const searchQ = typeof req.query.q === 'string' ? req.query.q.split(String.fromCharCode(0)).join('').trim().slice(0, 80) : '';
  const fromDate = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? `${req.query.from}T00:00:00.000Z` : null;
  const toDate = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? `${req.query.to}T23:59:59.999Z` : null;
  const limit = Math.max(1, Math.min(200, Math.floor(Number(req.query.limit || 50)) || 50));
  const offset = Math.max(0, Math.floor(Number(req.query.offset || 0)) || 0);

  const whereParts: string[] = ['o.merchant_id = ?'];
  const params: unknown[] = [merchant.id];

  if (statusFilter) {
    if (statusFilter === 'PAID_WAIT') {
      whereParts.push("o.status = 'PAID'");
    } else if (statusFilter === 'IN_PROGRESS') {
      whereParts.push("o.status IN ('ACCEPTED', 'SHIPPED')");
    } else if (statusFilter === 'DONE') {
      whereParts.push("o.status IN ('DELIVERED', 'FULFILLED')");
    } else if (statusFilter === 'CLOSED') {
      whereParts.push("o.status IN ('CANCELLED', 'REJECTED', 'REFUNDED')");
    } else {
      whereParts.push('o.status = ?');
      params.push(statusFilter);
    }
  }
  if (channelFilter) {
    whereParts.push('o.channel = ?');
    params.push(channelFilter);
  }
  if (fromDate) {
    whereParts.push('o.created_at >= ?');
    params.push(fromDate);
  }
  if (toDate) {
    whereParts.push('o.created_at <= ?');
    params.push(toDate);
  }
  if (searchQ) {
    const needle = `%${searchQ.replace(/[!%_]/g, (c) => '!' + c)}%`;
    whereParts.push("(o.id ILIKE ? ESCAPE '!' OR coalesce(o.buyer_name, '') ILIKE ? ESCAPE '!' OR coalesce(o.buyer_phone, '') ILIKE ? ESCAPE '!' OR coalesce(o.boleta_number, '') ILIKE ? ESCAPE '!')");
    params.push(needle, needle, needle, needle);
  }

  const whereSql = whereParts.join(' AND ');
  const countRow = (await db
    .prepare(`SELECT count(*)::int AS cnt FROM store_orders o WHERE ${whereSql}`)
    .get(...params)) as { cnt: number } | undefined;
  const total = Number(countRow?.cnt || 0);

  const rows = (await db
    .prepare(
      `SELECT o.*,
              op.payment_code, op.status AS payment_status, op.expires_at AS payment_expires_at,
              op.paid_at AS payment_paid_at, op.settled_at AS payment_settled_at, op.pay360_fee_cents, op.kuota_fee_cents
       FROM store_orders o
       LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE ${whereSql}
       ORDER BY CASE WHEN o.status = 'PAID' THEN 0 ELSE 1 END, o.created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset)) as Array<Record<string, any>>;

  const refunds = (await db
    .prepare('SELECT * FROM order_refunds WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 60')
    .all(merchant.id)) as Array<Record<string, any>>;
  const refundsByOrder = new Map<string, Record<string, any>[]>();
  for (const rf of refunds) {
    const list = refundsByOrder.get(String(rf.order_id)) || [];
    list.push(rf);
    refundsByOrder.set(String(rf.order_id), list);
  }

  const items = rows.map((r) => ({
    ...formatOrderRow(r),
    payment: r.payment_code
      ? {
          payment_code: r.payment_code,
          status: r.payment_status,
          expires_at: r.payment_expires_at,
          paid_at: r.payment_paid_at,
          settled_at: r.payment_settled_at,
          pay360_fee_cents: Number(r.pay360_fee_cents || 382),
          kuota_fee_cents: Number(r.kuota_fee_cents || 500)
        }
      : null,
    refunds: refundsByOrder.get(String(r.id)) || []
  }));

  res.json({ items, refunds, total, limit, offset, has_more: offset + items.length < total });
});

// Kuota v5.6 · Analítica de ventas de Tienda por rango de días (serie diaria + top productos)
storeRouter.get('/me/analytics', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rawDays = Math.floor(Number(req.query.days || 30));
  const days = [7, 14, 30, 90].includes(rawDays) ? rawDays : 30;
  const now = Date.now();
  const startMs = now - (days - 1) * 86_400_000;
  const cutoffIso = new Date(startMs - 86_400_000).toISOString();

  const orders = (await db
    .prepare(
      `SELECT id, channel, status, total_cents, items_json, created_at, paid_at
       FROM store_orders
       WHERE merchant_id = ? AND created_at >= ?
       ORDER BY created_at ASC`
    )
    .all(merchant.id, cutoffIso)) as Array<Record<string, any>>;

  const seriesMap = new Map<string, { date: string; revenue_cents: number; web_cents: number; agents_cents: number; orders: number }>();
  for (let i = days - 1; i >= 0; i--) {
    const d = limaDate(new Date(now - i * 86_400_000));
    seriesMap.set(d, { date: d, revenue_cents: 0, web_cents: 0, agents_cents: 0, orders: 0 });
  }

  const PAID = new Set(['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED']);
  const byChannel = { web_cents: 0, whatsapp_cents: 0, kuota_agent_cents: 0, external_agent_cents: 0 };
  const productTotals = new Map<string, { name: string; qty: number; revenue_cents: number }>();
  let totalOrders = 0;
  let paidOrders = 0;
  let revenueCents = 0;

  for (const o of orders) {
    const dt = parseTime(String(o.paid_at || o.created_at || ''));
    const dayKey = limaDate(dt ?? new Date());
    const bucket = seriesMap.get(dayKey);
    if (!bucket) continue;
    totalOrders += 1;
    if (!PAID.has(String(o.status))) continue;

    const amt = Number(o.total_cents || 0);
    paidOrders += 1;
    revenueCents += amt;
    bucket.revenue_cents += amt;
    bucket.orders += 1;

    const ch = String(o.channel || 'WEB');
    if (ch === 'WEB' || ch === 'WEB_STORE') {
      byChannel.web_cents += amt;
      bucket.web_cents += amt;
    } else if (ch === 'WHATSAPP' || ch === 'WHATSAPP_CATALOG') {
      byChannel.whatsapp_cents += amt;
      bucket.agents_cents += amt;
    } else if (ch === 'KUOTA_AGENT' || ch === 'BUYER_AGENT') {
      byChannel.kuota_agent_cents += amt;
      bucket.agents_cents += amt;
    } else {
      byChannel.external_agent_cents += amt;
      bucket.agents_cents += amt;
    }

    try {
      const its = JSON.parse(String(o.items_json || '[]'));
      if (Array.isArray(its)) {
        for (const it of its) {
          const pname = String(it?.name || 'Producto').trim();
          const qty = Math.max(1, Number(it?.qty || 1));
          const rev = Number(it?.price_cents || 0) * qty;
          const prev = productTotals.get(pname) || { name: pname, qty: 0, revenue_cents: 0 };
          prev.qty += qty;
          prev.revenue_cents += rev;
          productTotals.set(pname, prev);
        }
      }
    } catch {
      /* noop */
    }
  }

  const series = Array.from(seriesMap.values());
  const topProducts = Array.from(productTotals.values())
    .sort((a, b) => b.revenue_cents - a.revenue_cents)
    .slice(0, 6);

  res.json({
    days,
    total_orders: totalOrders,
    paid_orders: paidOrders,
    revenue_cents: revenueCents,
    avg_ticket_cents: paidOrders > 0 ? Math.round(revenueCents / paidOrders) : 0,
    conversion_pct: totalOrders > 0 ? Math.round((paidOrders / totalOrders) * 100) : 0,
    by_channel: byChannel,
    series,
    top_products: topProducts
  });
});

// O2 · Transiciones del pedido (Aceptar, Rechazar con motivo, En camino/Listo, Entregado con código de entrega, Cancelar)
storeRouter.post('/me/orders/:id/accept', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const r = await transitionAgenticOrder(req.params.id, 'accept', { merchantId: String(merchant.id) });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

storeRouter.post('/me/orders/:id/reject', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Sin disponibilidad';
  const r = await transitionAgenticOrder(req.params.id, 'reject', { merchantId: String(merchant.id), reason });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

storeRouter.post('/me/orders/:id/ship', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const r = await transitionAgenticOrder(req.params.id, 'ship', { merchantId: String(merchant.id) });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

storeRouter.post('/me/orders/:id/deliver', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const code = typeof req.body?.delivery_code === 'string' ? req.body.delivery_code : '';
  const r = await transitionAgenticOrder(req.params.id, 'deliver', { merchantId: String(merchant.id), deliveryCode: code });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

storeRouter.post('/me/orders/:id/fulfill', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const order = (await db
    .prepare('SELECT * FROM store_orders WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Pedido no encontrado.');
  if (order.status === 'CANCELLED') return fail(res, 409, 'ORDER_CANCELLED', 'Este pedido está cancelado.');

  const ts = nowIso();
  await db
    .prepare("UPDATE store_orders SET status = 'FULFILLED', delivered_at = coalesce(delivered_at, ?), paid_at = coalesce(paid_at, ?) WHERE id = ? AND merchant_id = ?")
    .run(ts, ts, order.id, merchant.id);

  emitMerchantSync(String(merchant.id), 'orders', 'order.fulfilled', String(order.id), syncSource(req));
  res.json({ id: order.id, status: 'FULFILLED' });
});

// O3 · Devoluciones y disputas (constancia de devolución por Yape/transferencia + Nota de Crédito)
storeRouter.get('/me/refunds', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rows = await db
    .prepare(
      `SELECT r.*, o.buyer_name, o.buyer_phone, o.boleta_number, o.total_cents AS order_total_cents
       FROM order_refunds r
       LEFT JOIN store_orders o ON o.id = r.order_id
       WHERE r.merchant_id = ?
       ORDER BY r.created_at DESC LIMIT 50`
    )
    .all(merchant.id);
  res.json({ items: rows });
});

storeRouter.post('/me/orders/:id/refunds/:refundId/resolve', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const refund = (await db
    .prepare('SELECT * FROM order_refunds WHERE id = ? AND order_id = ? AND merchant_id = ?')
    .get(req.params.refundId, req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!refund) return fail(res, 404, 'REFUND_NOT_FOUND', 'Solicitud de devolución no encontrada.');

  const decision = req.body?.decision === 'REJECT' ? 'REJECT' : 'APPROVE';
  const ts = nowIso();

  if (decision === 'REJECT') {
    const responseText = typeof req.body?.response === 'string' && req.body.response.trim() ? req.body.response.trim().slice(0, 300) : 'Fuera de política de devolución.';
    await db
      .prepare("UPDATE order_refunds SET status = 'REJECTED', merchant_response = ?, resolved_at = ? WHERE id = ?")
      .run(responseText, ts, refund.id);
    return res.json({ id: refund.id, status: 'REJECTED', merchant_response: responseText });
  }

  const proofRef = typeof req.body?.proof_ref === 'string' ? req.body.proof_ref.trim().slice(0, 120) : '';
  const proofChannel = req.body?.proof_channel === 'TRANSFER' ? 'TRANSFER' : 'YAPE';
  if (proofRef.length < 3) {
    return fail(res, 422, 'PROOF_REQUIRED', 'Ingresa el número de operación o constancia de tu devolución (Yape/transferencia) ya que 360 Pay no procesa reembolsos por API.');
  }

  // Emitir correlativo de Nota de Crédito electrónica asociada
  const ncSeq = (await db
    .prepare("SELECT count(*) + 1 AS next_num FROM order_refunds WHERE merchant_id = ? AND credit_note_number IS NOT NULL")
    .get(merchant.id)) as { next_num: number };
  const creditNote = `NC01-${String(Number(ncSeq?.next_num || 1)).padStart(6, '0')}`;

  await db
    .prepare(
      `UPDATE order_refunds
       SET status = 'COMPLETED', proof_ref = ?, proof_channel = ?, merchant_response = ?, credit_note_number = ?, resolved_at = ?
       WHERE id = ?`
    )
    .run(proofRef, proofChannel, typeof req.body?.response === 'string' ? req.body.response.slice(0, 200) : 'Devolución completada con constancia', creditNote, ts, refund.id);

  await db.prepare("UPDATE store_orders SET status = 'REFUNDED' WHERE id = ?").run(refund.order_id);
  await db.prepare("UPDATE order_payments SET status = 'REFUNDED' WHERE order_id = ?").run(refund.order_id);

  emitMerchantSync(String(merchant.id), 'refunds', 'refund.completed', String(refund.id), syncSource(req));
  emitMerchantSync(String(merchant.id), 'orders', 'order.refunded', String(refund.order_id), syncSource(req));
  res.json({ id: refund.id, status: 'COMPLETED', proof_ref: proofRef, proof_channel: proofChannel, credit_note_number: creditNote });
});

// ── Rutas públicas & Protocolo Agentic Commerce ───────────────────────────────

storeRouter.get('/public/directory', async (req, res) => {
  const origin = requestOrigin(req);
  const { data } = await withRedisJsonCache(`kuota:pub:dir:${sha256Hex(origin).slice(0, 10)}`, 30, async () => {
    const rows = (await db
      .prepare(
        `SELECT ms.slug, ms.title, ms.tagline, ms.theme_color, ms.accept_ai_agents,
                mp.business_name, mp.category, mp.zone, mp.district,
                (SELECT count(*) FROM products p WHERE p.merchant_id = ms.merchant_id AND p.deleted_at IS NULL) AS product_count
         FROM merchant_stores ms
         JOIN merchant_profiles mp ON mp.id = ms.merchant_id
         WHERE ms.active = TRUE
         ORDER BY ms.updated_at DESC LIMIT 40`
      )
      .all()) as Array<Record<string, any>>;

    return {
      stores: rows.map((r) => ({
        ...r,
        product_count: Number(r.product_count || 0),
        storefront_url: `${origin}/tienda/${r.slug}`,
        agent_manifest_url: `${origin}/api/v1/store/public/${r.slug}/agent-manifest.json`
      }))
    };
  });

  sendJsonWithEtag(req, res, data, { maxAgeSec: 15, sMaxAgeSec: 30, swrSec: 120 });
});

storeRouter.get('/public/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().trim();
  const origin = requestOrigin(req);
  const { data: payload } = await withRedisJsonCache(
    `kuota:pub:store:${slug}:${sha256Hex(origin).slice(0, 8)}`,
    30,
    async () => {
      const row = (await db
        .prepare(
          `SELECT ms.*, mp.business_name, mp.category, mp.zone, mp.district, mp.ruc_verified
           FROM merchant_stores ms
           JOIN merchant_profiles mp ON mp.id = ms.merchant_id
           WHERE ms.slug = ? AND ms.active = TRUE`
        )
        .get(slug)) as Record<string, any> | undefined;

      if (!row) return null;

      const [enriched, collections] = await Promise.all([
        getEnrichedStoreCatalog(String(row.merchant_id), { onlyVisible: true, forAgent: false }),
        db
          .prepare('SELECT id, slug, name, description, image_url FROM store_collections WHERE merchant_id = ? AND active = TRUE ORDER BY sort_order ASC, name ASC LIMIT 40')
          .all(row.merchant_id)
      ]);

      return {
        store: {
          slug: row.slug,
          title: row.title,
          tagline: row.tagline,
          hero_title: row.hero_title ?? null,
          hero_subtitle: row.hero_subtitle ?? null,
          banner_url: row.banner_url ?? null,
          announcement_bar: row.announcement_bar ?? null,
          announcement_enabled: Boolean(row.announcement_enabled),
          whatsapp_phone: row.whatsapp_phone,
          logo_url: row.logo_url ?? null,
          theme_color: row.theme_color,
          accent_color: row.accent_color ?? '#10b981',
          bg_color: row.bg_color ?? '#f5f7ff',
          font_family: row.font_family ?? 'PLUS_JAKARTA',
          layout_style: row.layout_style ?? 'GRID',
          button_radius: row.button_radius ?? 'MD',
          footer_text: row.footer_text ?? null,
          instagram_url: row.instagram_url ?? null,
          tiktok_url: row.tiktok_url ?? null,
          facebook_url: row.facebook_url ?? null,
          seo_title: row.seo_title ?? null,
          seo_description: row.seo_description ?? null,
          custom_sections: parseCustomSections(row.custom_sections_json),
          accept_ai_agents: Boolean(row.accept_ai_agents),
          business_name: row.business_name,
          category: row.category,
          zone: row.zone,
          district: row.district,
          ruc_verified: Boolean(row.ruc_verified)
        },
        currency: 'PEN',
        payment_methods: ['KUOTA_PAYMENTS', 'KUOTA_BALANCE', 'YAPE_PLIN'],
        products: enriched,
        catalog: enriched,
        collections,
        storefront_url: `${origin}/t/${row.slug}`,
        legacy_storefront_url: `${origin}/tienda/${row.slug}`,
        agent_manifest_url: `${origin}/api/v1/store/public/${row.slug}/agent-manifest.json`
      };
    }
  );

  if (!payload) return fail(res, 404, 'STORE_NOT_FOUND', 'Esta tienda no existe o está pausada.');
  sendJsonWithEtag(req, res, payload, { maxAgeSec: 15, sMaxAgeSec: 30, swrSec: 120 });
});

storeRouter.get('/public/:slug/agent-manifest.json', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().trim();
  const row = (await db
    .prepare(
      `SELECT ms.*, mp.business_name, mp.category, mp.zone, mp.district, mp.ruc, mp.ruc_verified
       FROM merchant_stores ms
       JOIN merchant_profiles mp ON mp.id = ms.merchant_id
       WHERE ms.slug = ? AND ms.active = TRUE`
    )
    .get(slug)) as Record<string, any> | undefined;

  if (!row) return fail(res, 404, 'STORE_NOT_FOUND', 'Tienda no disponible.');

  const products = await getEnrichedStoreCatalog(String(row.merchant_id), { onlyVisible: true, forAgent: true });

  const origin = requestOrigin(req);
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({
    protocol: 'kuota-acp/1.0',
    generated_at: nowIso(),
    store: {
      slug: row.slug,
      title: row.title,
      tagline: row.tagline,
      accepts_ai_agents: Boolean(row.accept_ai_agents),
      storefront_url: `${origin}/t/${row.slug}`
    },
    merchant: {
      business_name: row.business_name,
      category: row.category,
      zone: row.zone,
      district: row.district,
      ruc_verified: Boolean(row.ruc_verified),
      ruc_masked: typeof row.ruc === 'string' && row.ruc.length === 11 ? `${'•'.repeat(8)}${row.ruc.slice(-3)}` : null
    },
    currency: 'PEN',
    catalog: products.map((p) => ({
      id: p.product_id,
      sku: p.sku || `KUO-${String(p.product_id).slice(-6).toUpperCase()}`,
      name: p.name,
      price_cents: Number(p.price_cents),
      compare_at_price_cents: p.compare_at_price_cents,
      price_pen: Number((Number(p.price_cents) / 100).toFixed(2)),
      availability: p.available_stock === 0 ? 'OUT_OF_STOCK' : 'IN_STOCK',
      collections: p.collections,
      tags: p.tags,
      frequent: Boolean(p.is_frequent)
    })),
    checkout: {
      order_endpoint: `${origin}/api/v1/store/public/${row.slug}/orders`,
      method: 'POST',
      accepted_payment_methods: ['KUOTA_BALANCE', 'KUOTA_PAYMENTS', 'YAPE_PLIN'],
      auto_electronic_boleta: Boolean(row.ruc_verified),
      commission_model: '1% + IGV Kuota Payments (0% recargo al comprador)'
    }
  });
});

storeRouter.post('/public/:slug/orders', publicOrderLimiter, async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().trim();
  const store = (await db
    .prepare('SELECT * FROM merchant_stores WHERE slug = ? AND active = TRUE')
    .get(slug)) as Record<string, any> | undefined;
  if (!store) return fail(res, 404, 'STORE_NOT_FOUND', 'Esta tienda no existe o está pausada.');

  const b = (req.body ?? {}) as Record<string, any>;
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (!rawItems.length || rawItems.length > 25) {
    return fail(res, 422, 'ITEMS_REQUIRED', 'Agrega al menos 1 producto a tu pedido.');
  }

  const catalogRows = (await db
    .prepare('SELECT id, name, price_cents FROM products WHERE merchant_id = ? AND deleted_at IS NULL')
    .all(store.merchant_id)) as Array<{ id: string; name: string; price_cents: number }>;
  const catalogById = new Map(catalogRows.map((p) => [p.id, p]));

  const resolvedItems: StoreOrderItemInput[] = [];
  for (const item of rawItems) {
    const pid = String(item?.product_id || '').trim();
    const qty = Math.floor(Number(item?.qty ?? 1));
    const found = catalogById.get(pid);
    if (!found) return fail(res, 422, 'PRODUCT_NOT_IN_STORE', `Producto no encontrado en el catálogo de esta tienda.`);
    if (!Number.isFinite(qty) || qty < 1 || qty > 50) {
      return fail(res, 422, 'QTY_INVALID', 'Cantidad inválida (1 a 50 por producto).');
    }
    resolvedItems.push({
      product_id: found.id,
      name: found.name,
      price_cents: Number(found.price_cents),
      qty
    });
  }

  const paymentMethod = b.payment_method === 'PAY360_COUPON'
    ? 'PAY360_COUPON'
    : b.payment_method === 'YAPE_PLIN'
      ? 'YAPE_PLIN'
      : 'KUOTA_PAYMENTS';
  const channel = b.channel === 'WHATSAPP' || b.channel === 'WHATSAPP_CATALOG'
    ? 'WHATSAPP'
    : b.channel === 'WEB'
      ? 'WEB'
      : 'WEB_STORE';
  const buyerName = typeof b.buyer_name === 'string' && b.buyer_name.trim() ? b.buyer_name.trim().slice(0, 80) : 'Cliente Web';
  const buyerPhone = typeof b.buyer_phone === 'string' && b.buyer_phone.trim() ? b.buyer_phone.trim().slice(0, 20) : null;

  // Modo A oficial (ACTPRD §6): cupón 360 Pay con reserva de stock y código de entrega
  if (paymentMethod === 'PAY360_COUPON') {
    const created = await createAgenticOrder({
      slug: store.slug,
      items: rawItems.map((it: any) => ({
        product_id: String(it.product_id),
        qty: Math.max(1, Math.min(50, Math.floor(Number(it.qty || 1)))),
        ...(it.variant ? { variant: String(it.variant) } : {})
      })),
      buyerName,
      buyerPhone,
      channel: channel === 'WHATSAPP' ? 'WHATSAPP' : 'WEB',
      paymentMethod: 'PAY360_COUPON',
      deliveryType: (['PICKUP', 'LOCAL', 'PROVINCE'].includes(b.delivery_type) ? b.delivery_type : 'PICKUP') as DeliveryType,
      deliveryAddress: typeof b.delivery_address === 'string' ? b.delivery_address.trim().slice(0, 200) : null,
      deliveryDistrict: typeof b.delivery_district === 'string' ? b.delivery_district.trim().slice(0, 80) : null,
      autoMarkPaid: false
    });
    if (!created.ok) return fail(res, created.status, created.code, created.message);
    const cleanWa = String(store.whatsapp_phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
    const waText = `Hola ${store.title}, creé el pedido ${created.order.id} (código 360 Pay: ${created.payment?.payment_code}) por ${formatSoles(created.order.total_cents)}.`;
    return res.status(201).json({
      ...created.order,
      payment: created.payment,
      sandbox_mode: config.sandboxEnabled,
      whatsapp_url: `https://wa.me/${cleanWa.length === 9 ? '51' + cleanWa : ''}?text=${encodeURIComponent(waText)}`
    });
  }

  const autoMarkPaid = paymentMethod === 'KUOTA_PAYMENTS' && config.sandboxEnabled;
  const order = await db.tx(() =>
    createStoreOrderAndReconcile({
      storeSlug: store.slug,
      merchantId: store.merchant_id,
      buyerName,
      buyerPhone,
      channel: channel === 'WHATSAPP' ? 'WHATSAPP_CATALOG' : 'WEB_STORE',
      paymentMethod,
      items: resolvedItems,
      autoMarkPaid
    })
  );

  emitMerchantSync(String(store.merchant_id), 'orders', 'order.created', String(order.id), 'storefront');
  if (order.sale_id) emitMerchantSync(String(store.merchant_id), 'sales', 'sale.created', String(order.sale_id), 'storefront');

  const summaryText = `Hola ${store.title}, hice el pedido ${order.id} (${resolvedItems.map((i) => `${i.qty}x ${i.name}`).join(', ')}) por ${formatSoles(order.total_cents)}.`;
  const cleanWa = String(store.whatsapp_phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  const whatsappUrl = `https://wa.me/${cleanWa.length === 9 ? '51' + cleanWa : ''}?text=${encodeURIComponent(summaryText)}`;

  res.status(201).json({
    ...order,
    sandbox_mode: config.sandboxEnabled,
    whatsapp_url: whatsappUrl
  });
});

// W4 / W5 · Estado en vivo de un pedido web sin cuenta (SEC-04/SEC-22: rate limit + redacción de PII sensible en consulta pública)
const publicOrderPollLimiter = rateLimit({ name: 'public-order-poll', windowMs: 60_000, max: 60 });
storeRouter.get('/public/:slug/orders/:orderId', publicOrderPollLimiter, async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().trim();
  const orderId = String(req.params.orderId || '').trim();
  const ord = (await db
    .prepare('SELECT * FROM store_orders WHERE id = ? AND store_slug = ?')
    .get(orderId, slug)) as Record<string, any> | undefined;
  if (!ord) return fail(res, 404, 'ORDER_NOT_FOUND', 'Pedido no encontrado.');
  const pay = (await db.prepare('SELECT * FROM order_payments WHERE order_id = ?').get(orderId)) as Record<string, any> | undefined;
  const store = (await db.prepare('SELECT title FROM merchant_stores WHERE slug = ?').get(slug)) as { title?: string } | undefined;
  const formatted = formatOrderRow(ord);
  const maskedPhone = formatted.buyer_phone ? `••••••${String(formatted.buyer_phone).slice(-3)}` : null;
  res.json({
    order: {
      ...formatted,
      buyer_phone: maskedPhone,
      delivery_address: formatted.delivery_address ? 'Dirección registrada (protegida)' : null,
      // SEC-04: nunca exponer el secreto delivery_code sin autenticación en la consulta pública.
      delivery_code: null
    },
    payment: pay
      ? {
          id: pay.id,
          provider: pay.provider,
          payment_code: pay.payment_code,
          qr_payload: pay.qr_payload,
          status: pay.status,
          expires_at: pay.expires_at,
          paid_at: pay.paid_at,
          mode: pay.mode,
          instructions: buildPay360Instructions(String(pay.payment_code), Number(pay.amount_cents), String(pay.expires_at), String(store?.title || 'Tienda Kuota'))
        }
      : null,
    sandbox_mode: config.sandboxEnabled
  });
});

// Kuota v5.4 · Reindexar embeddings vectoriales de todo el catálogo del comercio
storeRouter.post('/me/search/reindex', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const indexed = await reindexMerchantCatalogEmbeddings(String(merchant.id));
  res.json({ indexed_count: indexed, model: 'kuota-es-pe-hybrid-128' });
});

// Kuota v5.3 · Alojamiento propio de fotos de producto para Studio y App móvil
storeRouter.post('/me/media', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const saved = await saveValidatedProductMedia(String(merchant.id), req.body?.image_base64 ?? req.body?.image, requestOrigin(req));
  if (!saved.ok) return fail(res, saved.status, saved.code, saved.message);
  res.status(201).json({
    media_id: saved.media_id,
    media_url: saved.media_url,
    mime_type: saved.mime_type,
    bytes: saved.bytes
  });
});

// Kuota v5.1 / v5.3 · Centro de Control MCP y OAuth 2.1 del comercio (Claude, ChatGPT, Cursor, tokens kmc_...)
storeRouter.get('/me/mcp-connectors', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rows = (await db
    .prepare(
      `SELECT c.id, c.client_name, c.token_prefix, c.scopes_json, c.status, c.last_used_at, c.created_at, c.revoked_at,
              (SELECT count(*)::int FROM mcp_oauth_refresh_tokens rt WHERE rt.connector_id = c.id AND rt.revoked_at IS NULL) AS active_refresh_tokens,
              (SELECT count(*)::int FROM mcp_oauth_refresh_tokens rt WHERE rt.connector_id = c.id) AS total_refresh_tokens
       FROM merchant_mcp_connectors c
       WHERE c.merchant_id = ?
       ORDER BY c.created_at DESC
       LIMIT 30`
    )
    .all(merchant.id)) as Array<Record<string, any>>;

  const activity = (await db
    .prepare(
      `SELECT id, connector_id, client_name, tool_name, summary, status_code, created_at
       FROM merchant_mcp_activity
       WHERE merchant_id = ?
       ORDER BY created_at DESC
       LIMIT 20`
    )
    .all(merchant.id)) as Array<Record<string, any>>;

  const origin = requestOrigin(req);
  res.json({
    mcp_store_oauth_url: `${origin}/mcp/store`,
    mcp_merchant_oauth_url: `${origin}/mcp/merchant`,
    mcp_public_url: `${origin}/mcp`,
    oauth_authorization_server: `${origin}/.well-known/oauth-authorization-server`,
    mcp_endpoints: [`${origin}/mcp/store`, `${origin}/mcp`, `${origin}/api/v1/mcp`],
    tools_count: 25,
    connectors: rows.map((r) => ({
      id: r.id,
      client_name: r.client_name,
      token_prefix: r.token_prefix,
      auth_method: Number(r.total_refresh_tokens || 0) > 0 || String(r.client_name || '').includes('(OAuth)') ? 'OAUTH_2_1' : 'MANUAL_TOKEN',
      scopes: JSON.parse(String(r.scopes_json || '[]')),
      status: r.status,
      active_refresh_tokens: Number(r.active_refresh_tokens || 0),
      last_used_at: r.last_used_at ?? null,
      created_at: r.created_at,
      revoked_at: r.revoked_at ?? null
    })),
    recent_activity: activity
  });
});

storeRouter.post('/me/mcp-connectors', publicOrderLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const pinCheck = await checkPin(String(merchant.id), pin, {
    ip: clientIp(req),
    deviceId: headerString(req, 'x-device-id') || undefined,
    purpose: 'MERCHANT_MCP_CONNECTOR'
  });
  if (!pinCheck.ok) {
    return fail(res, pinCheck.status, pinCheck.code, pinCheck.message, pinCheck.extra);
  }
  const clientName =
    typeof req.body?.client_name === 'string' && req.body.client_name.trim().length >= 2
      ? req.body.client_name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40)
      : 'Claude / ChatGPT Comercio';

  const id = randomId('mmcp', 8);
  const rawToken = `kmc_${randomToken(24)}`;
  const hash = sha256Hex(rawToken);
  const prefix = `${rawToken.slice(0, 10)}...`;
  const ts = nowIso();
  const scopes = ['store_read', 'store_write', 'catalog_write', 'orders_manage'];

  await db
    .prepare(
      `INSERT INTO merchant_mcp_connectors (id, merchant_id, client_name, token_hash, token_prefix, scopes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
    )
    .run(id, merchant.id, clientName, hash, prefix, JSON.stringify(scopes), ts);

  await audit({
    actorType: 'MERCHANT',
    actorId: String(merchant.id),
    action: 'MERCHANT_MCP_CONNECTOR_CREATED',
    target: id,
    result: 'OK',
    ip: clientIp(req),
    details: { client_name: clientName }
  });

  const origin = requestOrigin(req);
  res.status(201).json({
    connector: { id, client_name: clientName, token_prefix: prefix, auth_method: 'MANUAL_TOKEN', scopes, status: 'ACTIVE', created_at: ts },
    token: rawToken,
    mcp_server_url: `${origin}/mcp/store`,
    header: `Authorization: Bearer ${rawToken}`,
    note: 'Guarda este token ahora: por seguridad no volverá a mostrarse.'
  });
});

storeRouter.post('/me/mcp-connectors/revoke-all', publicOrderLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const pinCheck = await checkPin(String(merchant.id), pin, {
    ip: clientIp(req),
    deviceId: headerString(req, 'x-device-id') || undefined,
    purpose: 'MERCHANT_MCP_REVOKE_ALL'
  });
  if (!pinCheck.ok) {
    return fail(res, pinCheck.status, pinCheck.code, pinCheck.message, pinCheck.extra);
  }
  const ts = nowIso();
  let revokedCount = 0;
  await db.tx(async () => {
    const upd = await db
      .prepare("UPDATE merchant_mcp_connectors SET status = 'REVOKED', revoked_at = ? WHERE merchant_id = ? AND status = 'ACTIVE'")
      .run(ts, merchant.id);
    revokedCount = upd.changes;
    await db
      .prepare('UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL')
      .run(ts, merchant.id);
  });
  await audit({
    actorType: 'MERCHANT',
    actorId: String(merchant.id),
    action: 'MERCHANT_MCP_CONNECTORS_REVOKED_ALL',
    target: String(merchant.id),
    result: 'OK',
    ip: clientIp(req),
    details: { revoked_count: revokedCount }
  });
  res.json({ revoked_count: revokedCount, revoked_at: ts });
});

storeRouter.delete('/me/mcp-connectors/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const ts = nowIso();
  let changes = 0;
  let revokedRefresh = 0;
  await db.tx(async () => {
    const upd = await db
      .prepare("UPDATE merchant_mcp_connectors SET status = 'REVOKED', revoked_at = ? WHERE id = ? AND merchant_id = ? AND status = 'ACTIVE'")
      .run(ts, req.params.id, merchant.id);
    changes = upd.changes;
    if (changes > 0) {
      const rt = await db
        .prepare('UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE connector_id = ? AND merchant_id = ? AND revoked_at IS NULL')
        .run(ts, req.params.id, merchant.id);
      revokedRefresh = rt.changes;
    }
  });
  if (changes === 0) return fail(res, 404, 'CONNECTOR_NOT_FOUND', 'Conector MCP de comercio no encontrado o ya revocado.');
  await audit({
    actorType: 'MERCHANT',
    actorId: String(merchant.id),
    action: 'MERCHANT_MCP_CONNECTOR_REVOKED',
    target: String(req.params.id),
    result: 'OK',
    ip: clientIp(req),
    details: { revoked_refresh_tokens: revokedRefresh }
  });
  res.json({ id: req.params.id, status: 'REVOKED', revoked_refresh_tokens: revokedRefresh, revoked_at: ts });
});
