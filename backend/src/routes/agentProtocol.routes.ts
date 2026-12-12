// Capa 2 · API Pública para Agentes de IA Externos (UCP + servidor MCP JSON-RPC 2.0 · ACTPRD §4 & §9).
// Expone las 7 operaciones estándar sobre el mismo Núcleo de Kuota que la app y la tienda web:
//   1. store.describe
//   2. catalog.search
//   3. cart.quote
//   4. order.create
//   5. order.payment
//   6. order.status
//   7. order.cancel
import { Router, type Request } from 'express';
import { db } from '../db/database.js';
import { KUOTA_API_VERSION } from '../version.js';
import { randomId, randomToken, sha256Hex } from '../security/crypto.js';
import { rateLimit } from '../security/guards.js';
import { fail, headerString } from '../security/http.js';
import { addMinutes, nowIso } from '../security/time.js';
import {
  buildPay360Instructions,
  createAgenticOrder,
  describeStorePublic,
  formatOrderRow,
  getEnrichedStoreCatalog,
  getLiveStoreBySlug,
  quoteStoreCart,
  transitionAgenticOrder,
  type DeliveryType
} from '../services/agenticCommerce.service.js';
import { validateAndDebitAp2Mandate } from '../services/ap2Mandate.service.js';
import {
  computeOrderIntentHash,
  enforceBuyerOrderGuardrails,
  findRecentDuplicatePendingOrder
} from '../services/buyerGuardrails.service.js';
import { onStreamShutdown } from '../services/paymentEventsBus.js';
import { hybridSemanticCatalogSearch } from '../services/semanticSearch.service.js';
import { requestOrigin } from './store.routes.js';
import { MCP_TOOLS, MUTATING_MCP_TOOLS, UCP_OPERATIONS } from './agent/mcpTools.js';
import { isMerchantAdminOperation, recordMerchantMcpActivity, runMerchantAdminOperation, type ResolvedAgent } from './agent/merchantTools.js';

export const ucpRouter = Router();
export const mcpRouter = Router();
export const mcpStoreRouter = Router();
export const wellKnownUcpRouter = Router();

const agentPublicLimiter = rateLimit({ name: 'ucp-mcp-agents', windowMs: 60_000, max: 120 });

/** Identifica al agente externo (`kag_...`), comprador BYO-Agent (`kbm_...`) o comercio MCP (`kmc_...`). */
async function resolveExternalAgent(req: Request, protocol: 'UCP' | 'MCP'): Promise<{ ok: true; agent: ResolvedAgent } | { ok: false; status: number; code: string; message: string }> {
  const auth = headerString(req, 'authorization') || '';
  const rawKey =
    headerString(req, 'x-kuota-agent-key') ||
    (auth.startsWith('Bearer kag_') || auth.startsWith('Bearer kbm_') || auth.startsWith('Bearer kmc_') ? auth.slice(7).trim() : '');

  if (rawKey.startsWith('kmc_')) {
    const hash = sha256Hex(rawKey);
    const conn = (await db
      .prepare(
        `SELECT c.id, c.merchant_id, c.client_name, c.status, m.business_name, m.ruc_verified
         FROM merchant_mcp_connectors c
         JOIN merchant_profiles m ON m.id = c.merchant_id
         WHERE c.token_hash = ? LIMIT 1`
      )
      .get(hash)) as Record<string, any> | undefined;
    if (!conn || conn.status !== 'ACTIVE') {
      return { ok: false, status: 401, code: 'MERCHANT_CONNECTOR_INVALID', message: 'Conector MCP de comercio inválido o revocado.' };
    }
    await db.prepare('UPDATE merchant_mcp_connectors SET last_used_at = ? WHERE id = ?').run(nowIso(), conn.id);
    return {
      ok: true,
      agent: {
        id: `merchant_${conn.merchant_id}`,
        name: `${conn.client_name} · ${conn.business_name || 'Comercio Kuota'}`.slice(0, 60),
        type: 'KUOTA',
        protocol,
        merchantId: String(conn.merchant_id),
        merchantName: String(conn.business_name || 'Comercio Kuota'),
        rucVerified: conn.ruc_verified === true,
        connectorId: String(conn.id)
      }
    };
  }

  if (rawKey.startsWith('kbm_')) {
    const hash = sha256Hex(rawKey);
    const conn = (await db
      .prepare(
        `SELECT c.id, c.buyer_id, c.client_name, c.status, b.full_name, b.phone, b.status AS buyer_status
         FROM buyer_mcp_connectors c
         JOIN buyer_profiles b ON b.id = c.buyer_id
         WHERE c.token_hash = ? LIMIT 1`
      )
      .get(hash)) as Record<string, any> | undefined;
    if (!conn || conn.status !== 'ACTIVE' || conn.buyer_status === 'CLOSED') {
      return { ok: false, status: 401, code: 'CONNECTOR_INVALID', message: 'Conector MCP personal inválido o revocado.' };
    }
    await db.prepare('UPDATE buyer_mcp_connectors SET last_used_at = ? WHERE id = ?').run(nowIso(), conn.id);
    return {
      ok: true,
      agent: {
        id: `buyer_${conn.buyer_id}`,
        name: `${conn.client_name} · ${conn.full_name}`.slice(0, 60),
        type: 'KUOTA',
        protocol,
        buyerId: String(conn.buyer_id),
        buyerName: String(conn.full_name || 'Comprador Kuota'),
        buyerPhone: conn.phone ? String(conn.phone) : null,
        connectorId: String(conn.id)
      }
    };
  }

  if (rawKey) {
    const hash = sha256Hex(rawKey);
    const row = (await db
      .prepare('SELECT id, name, type, protocol, status, unpaid_strikes FROM external_agents WHERE credential_hash = ? LIMIT 1')
      .get(hash)) as Record<string, any> | undefined;
    if (!row) {
      return { ok: false, status: 401, code: 'AGENT_KEY_INVALID', message: 'Credencial de agente inválida.' };
    }
    if (row.status === 'SUSPENDED') {
      return { ok: false, status: 403, code: 'AGENT_SUSPENDED', message: 'Este agente fue suspendido por pedidos impagos o abuso.' };
    }
    await db.prepare('UPDATE external_agents SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
    return { ok: true, agent: { id: String(row.id), name: String(row.name), type: row.type === 'KUOTA' ? 'KUOTA' : 'EXTERNAL', protocol: String(row.protocol) } };
  }

  // Acceso de descubrimiento/pruebas públicas con identificación declarada por cabecera (sujeto a rate limit)
  const declaredName = (headerString(req, 'x-agent-name') || (protocol === 'MCP' ? 'Agente MCP externo' : 'Agente UCP externo'))
    .replace(/[\u0000-\u001f<>]/g, '')
    .slice(0, 60);
  return { ok: true, agent: { id: `anon_${protocol.toLowerCase()}`, name: declaredName, type: 'EXTERNAL', protocol } };
}

/** Verifica abuso: si el agente acumula >= 10 pedidos abiertos sin pagar, suspende o bloquea nuevos pedidos. */
async function checkAgentOpenOrdersLimit(agentId: string): Promise<string | null> {
  if (!agentId || agentId.startsWith('anon_')) {
    return 'Se requiere una credencial X-Kuota-Agent-Key válida para crear pedidos.';
  }
  const open = (await db
    .prepare("SELECT count(*) AS cnt FROM store_orders WHERE agent_id = ? AND status IN ('PENDING', 'PENDING_PAYMENT')")
    .get(agentId)) as { cnt: number };
  if (Number(open?.cnt || 0) >= 10) {
    await db.prepare("UPDATE external_agents SET status = 'SUSPENDED', unpaid_strikes = unpaid_strikes + 1 WHERE id = ?").run(agentId);
    return 'Agente suspendido por superar el límite de pedidos abiertos sin pagar.';
  }
  return null;
}

/** Oculta PII sensible y el código secreto de entrega al exponer pedidos a agentes externos (P0-07). */
function sanitizeOrderForExternalAgent(order: Record<string, any>): Record<string, any> {
  const { delivery_code: _dc, buyer_phone: _bp, delivery_address: _da, ...safe } = order;
  return safe;
}

/** Ejecuta cualquiera de las 7 operaciones estándar del ACTPRD §9 (compartido entre UCP y MCP). */
async function runAgentOperation(
  op: string,
  args: Record<string, any>,
  origin: string,
  agent: ResolvedAgent
): Promise<{ status: number; body: Record<string, any> }> {
  if (op === 'store.describe') {
    const slug = String(args.slug || '').trim().toLowerCase();
    if (!slug) return { status: 422, body: { error: { code: 'SLUG_REQUIRED', message: 'Indica el slug de la tienda.' } } };
    const desc = await describeStorePublic(slug, origin);
    if (!desc) return { status: 404, body: { error: { code: 'STORE_NOT_FOUND', message: 'Tienda no encontrada o pausada.' } } };
    return { status: 200, body: desc };
  }

  if (op === 'search_merchants') {
    const q = String(args.q || args.texto || '').trim().toLowerCase();
    const category = String(args.category || args.categoria || '').trim().toLowerCase();
    const district = String(args.district || args.distrito || args.zone || args.zona || '').trim().toLowerCase();
    const rows = (await db
      .prepare(
        `SELECT ms.merchant_id, ms.slug, ms.title, ms.tagline, ms.theme_color, ms.schedule_text, ms.agents_mode,
                mp.category, mp.zone, mp.district, mp.ruc_verified,
                (SELECT count(*) FROM products p WHERE p.merchant_id = ms.merchant_id AND p.deleted_at IS NULL) AS product_count
         FROM merchant_stores ms
         JOIN merchant_profiles mp ON mp.id = ms.merchant_id
         WHERE (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))
           AND (ms.agents_mode = 'ALL' OR (ms.agents_mode IS NULL AND ms.accept_ai_agents = TRUE) OR (? = 'KUOTA' AND ms.agents_mode = 'KUOTA_ONLY'))
         ORDER BY ms.updated_at DESC
         LIMIT 60`
      )
      .all(agent.type)) as Array<Record<string, any>>;

    const filtered = rows.filter((r) => {
      if (category && !String(r.category || '').toLowerCase().includes(category)) return false;
      if (district && !`${r.zone || ''} ${r.district || ''}`.toLowerCase().includes(district)) return false;
      if (q) {
        const hay = `${r.title || ''} ${r.tagline || ''} ${r.category || ''} ${r.zone || ''} ${r.district || ''}`.toLowerCase();
        if (!q.split(/\s+/).filter(Boolean).every((t) => hay.includes(t))) return false;
      }
      return true;
    });

    return {
      status: 200,
      body: {
        protocol: 'ucp/2026-01',
        count: filtered.length,
        merchants: filtered.slice(0, 30).map((r) => ({
          slug: r.slug,
          name: r.title,
          tagline: r.tagline || '',
          category: r.category || 'General',
          zone: r.zone || null,
          district: r.district || null,
          schedule_text: r.schedule_text || null,
          ruc_verified: Boolean(r.ruc_verified),
          product_count: Number(r.product_count || 0),
          storefront_url: `${origin}/t/${r.slug}`,
          describe_url: `${origin}/api/v1/ucp/stores/${r.slug}`
        }))
      }
    };
  }

  if (op === 'catalog.search' || op === 'search_catalog') {
    const slug = String(args.slug || '').trim().toLowerCase();
    const q = typeof args.texto === 'string' ? args.texto : typeof args.q === 'string' ? args.q : '';
    const category = typeof args.categoria === 'string' ? args.categoria : typeof args.category === 'string' ? args.category : '';
    const collection = typeof args.collection === 'string' ? args.collection : typeof args.coleccion === 'string' ? args.coleccion : '';
    const maxPriceCents = Number.isFinite(Number(args.max_price_cents)) && Number(args.max_price_cents) > 0
      ? Math.round(Number(args.max_price_cents))
      : Number.isFinite(Number(args.presupuesto_max_soles)) && Number(args.presupuesto_max_soles) > 0
        ? Math.round(Number(args.presupuesto_max_soles) * 100)
        : null;
    const inStockOnly = args.in_stock_only !== false;

    if (slug) {
      const store = await getLiveStoreBySlug(slug);
      if (!store) return { status: 404, body: { error: { code: 'STORE_NOT_FOUND', message: 'Tienda no disponible.' } } };
      const agentsMode = String(store.agents_mode || (store.accept_ai_agents ? 'ALL' : 'NONE'));
      if (agent.type === 'EXTERNAL' && agentsMode !== 'ALL') {
        return { status: 403, body: { error: { code: 'AGENTS_DISABLED', message: 'Esta tienda no expone su catálogo a agentes externos.' } } };
      }
      const sem = await hybridSemanticCatalogSearch({
        merchantIds: [String(store.merchant_id)],
        query: q,
        category,
        collection,
        maxPriceCents,
        inStockOnly,
        forAgent: true,
        limit: 50
      });
      return {
        status: 200,
        body: {
          store_slug: store.slug,
          store_name: store.title,
          currency: 'PEN',
          prices_include_igv: true,
          search_mode: sem.mode,
          query_concepts: sem.query_concepts,
          products: sem.items
        }
      };
    }

    // Búsqueda semántica vectorial híbrida abierta en todas las tiendas LIVE que aceptan agentes
    const stores = (await db
      .prepare(
        `SELECT ms.merchant_id, ms.slug, ms.title, mp.zone, mp.district, mp.category AS merchant_category
         FROM merchant_stores ms
         JOIN merchant_profiles mp ON mp.id = ms.merchant_id
         WHERE (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))
           AND (ms.agents_mode = 'ALL' OR (ms.agents_mode IS NULL AND ms.accept_ai_agents = TRUE) OR (? = 'KUOTA' AND ms.agents_mode = 'KUOTA_ONLY'))
         LIMIT 40`
      )
      .all(agent.type)) as Array<Record<string, any>>;

    const zoneFilter = String(args.zona || args.zone || args.district || args.distrito || '').trim().toLowerCase();
    const eligibleStores = stores.filter((st) => !zoneFilter || `${st.zone || ''} ${st.district || ''}`.toLowerCase().includes(zoneFilter));
    const storeByMerchant = new Map(eligibleStores.map((st) => [String(st.merchant_id), st]));

    const sem = await hybridSemanticCatalogSearch({
      merchantIds: eligibleStores.map((st) => String(st.merchant_id)),
      query: q,
      category,
      collection,
      maxPriceCents,
      inStockOnly,
      forAgent: true,
      limit: 50
    });

    const results = sem.items.map((p) => {
      const st = storeByMerchant.get(p.merchant_id);
      return {
        store_slug: st?.slug ?? null,
        store_name: st?.title ?? null,
        merchant_category: st?.merchant_category ?? null,
        zone: st?.zone ?? null,
        district: st?.district ?? null,
        ...p
      };
    });

    return {
      status: 200,
      body: {
        currency: 'PEN',
        prices_include_igv: true,
        search_mode: sem.mode,
        query_concepts: sem.query_concepts,
        count: results.length,
        products: results
      }
    };
  }

  // ── Grafo con estado multi-turno (UCP / Alter-style Checkout Sessions) ────
  if (op === 'create_checkout') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Envía X-Kuota-Agent-Key (kag_... o kbm_...) para abrir un checkout con estado.' } } };
    }
    const slug = String(args.slug || '').trim().toLowerCase();
    const items = Array.isArray(args.items) ? args.items : Array.isArray(args.productos) ? args.productos : [];
    const deliveryType = (['PICKUP', 'LOCAL', 'PROVINCE'].includes(String(args.delivery_type || '').toUpperCase())
      ? String(args.delivery_type).toUpperCase()
      : 'LOCAL') as DeliveryType;
    const district = typeof args.district === 'string' ? args.district.trim() : typeof args.distrito === 'string' ? args.distrito.trim() : undefined;
    const address = typeof args.delivery_address === 'string' ? args.delivery_address.trim().slice(0, 200) : null;

    const qRes = await quoteStoreCart({ slug, items, deliveryType, district, agentType: agent.type, agentId: agent.id });
    if (!qRes.ok) return { status: qRes.status, body: { error: { code: qRes.code, message: qRes.message } } };

    // Kuota v5.9 · Guardrail duro obligatorio: ningún agente de comprador puede abrir checkout sin límites o por encima de sus topes
    if (agent.buyerId) {
      const guard = await enforceBuyerOrderGuardrails({
        buyerId: agent.buyerId,
        merchantId: qRes.quote.merchant_id,
        amountCents: qRes.quote.total_cents
      });
      if (!guard.ok) return { status: guard.status, body: { error: { code: guard.code, message: guard.message } } };
    }

    const sessionId = randomId('cses', 10);
    const ts = nowIso();
    const expiresAt = addMinutes(new Date(ts), 30).toISOString();
    const buyerName = String(args.buyer_name || agent.buyerName || 'Cliente Agente IA').trim().slice(0, 80);
    const buyerPhone = typeof args.buyer_phone === 'string' && args.buyer_phone.trim()
      ? args.buyer_phone.replace(/\D/g, '').slice(-11)
      : agent.buyerPhone ?? null;
    const mandateId = typeof args.mandate_id === 'string' && args.mandate_id.trim() ? args.mandate_id.trim() : null;
    const ctx = args.context && typeof args.context === 'object' ? args.context : {};

    await db
      .prepare(
        `INSERT INTO agent_checkout_sessions (
           id, agent_id, buyer_id, merchant_id, store_slug, channel, status, items_json,
           delivery_type, delivery_district, delivery_address, buyer_name, buyer_phone,
           subtotal_cents, shipping_cents, total_cents, quote_id, mandate_id, context_json,
           expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'QUOTED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sessionId,
        agent.id,
        agent.buyerId ?? null,
        qRes.quote.merchant_id,
        qRes.quote.store_slug,
        agent.protocol,
        JSON.stringify(qRes.quote.items),
        deliveryType,
        district ?? null,
        address,
        buyerName,
        buyerPhone,
        qRes.quote.subtotal_cents,
        qRes.quote.shipping_cents,
        qRes.quote.total_cents,
        qRes.quote.quote_id,
        mandateId,
        JSON.stringify(ctx).slice(0, 2000),
        expiresAt,
        ts,
        ts
      );

    return {
      status: 201,
      body: {
        checkout_id: sessionId,
        status: 'QUOTED',
        store_slug: qRes.quote.store_slug,
        store_name: qRes.quote.store_name,
        buyer_linked: Boolean(agent.buyerId),
        items: qRes.quote.items,
        subtotal_cents: qRes.quote.subtotal_cents,
        shipping_cents: qRes.quote.shipping_cents,
        total_cents: qRes.quote.total_cents,
        delivery_type: deliveryType,
        delivery_district: district ?? null,
        delivery_eta: qRes.quote.eta_text,
        quote_id: qRes.quote.quote_id,
        mandate_id: mandateId,
        payment_rails: agent.buyerId ? ['PAY360_COUPON', 'AP2_PAY360_MANDATE', 'YAPE_PLIN'] : ['PAY360_COUPON', 'YAPE_PLIN'],
        expires_at: expiresAt
      }
    };
  }

  if (op === 'get_checkout') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Credencial requerida.' } } };
    }
    const checkoutId = String(args.checkout_id || args.id || '').trim();
    const sess = (await db.prepare('SELECT * FROM agent_checkout_sessions WHERE id = ?').get(checkoutId)) as Record<string, any> | undefined;
    if (!sess) return { status: 404, body: { error: { code: 'CHECKOUT_NOT_FOUND', message: 'Sesión de checkout no encontrada.' } } };
    const owns = String(sess.agent_id) === agent.id || (agent.buyerId && String(sess.buyer_id || '') === agent.buyerId);
    if (!owns) return { status: 403, body: { error: { code: 'CHECKOUT_FORBIDDEN', message: 'Esta sesión pertenece a otro agente.' } } };

    let orderSummary: Record<string, any> | null = null;
    if (sess.order_id) {
      const ord = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(sess.order_id)) as Record<string, any> | undefined;
      if (ord) orderSummary = sanitizeOrderForExternalAgent(formatOrderRow(ord));
    }
    return {
      status: 200,
      body: {
        checkout_id: sess.id,
        status: orderSummary ? (['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(String(orderSummary.status)) ? 'COMPLETED' : sess.status) : sess.status,
        store_slug: sess.store_slug,
        items: JSON.parse(String(sess.items_json || '[]')),
        delivery_type: sess.delivery_type,
        delivery_district: sess.delivery_district,
        delivery_address: sess.delivery_address,
        subtotal_cents: Number(sess.subtotal_cents),
        shipping_cents: Number(sess.shipping_cents),
        total_cents: Number(sess.total_cents),
        quote_id: sess.quote_id,
        order_id: sess.order_id,
        mandate_id: sess.mandate_id,
        payment_proof_ref: sess.payment_proof_ref,
        order: orderSummary,
        expires_at: sess.expires_at,
        updated_at: sess.updated_at
      }
    };
  }

  if (op === 'update_checkout') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Credencial requerida.' } } };
    }
    const checkoutId = String(args.checkout_id || args.id || '').trim();
    const sess = (await db.prepare('SELECT * FROM agent_checkout_sessions WHERE id = ?').get(checkoutId)) as Record<string, any> | undefined;
    if (!sess) return { status: 404, body: { error: { code: 'CHECKOUT_NOT_FOUND', message: 'Sesión de checkout no encontrada.' } } };
    const owns = String(sess.agent_id) === agent.id || (agent.buyerId && String(sess.buyer_id || '') === agent.buyerId);
    if (!owns) return { status: 403, body: { error: { code: 'CHECKOUT_FORBIDDEN', message: 'Esta sesión pertenece a otro agente.' } } };
    if (['COMPLETED', 'CANCELLED'].includes(String(sess.status))) {
      return { status: 409, body: { error: { code: 'CHECKOUT_FINALIZED', message: 'Esta sesión de checkout ya fue cerrada.' } } };
    }

    const nextItems = Array.isArray(args.items) ? args.items : JSON.parse(String(sess.items_json || '[]'));
    const nextDelivery = (['PICKUP', 'LOCAL', 'PROVINCE'].includes(String(args.delivery_type || '').toUpperCase())
      ? String(args.delivery_type).toUpperCase()
      : sess.delivery_type) as DeliveryType;
    const nextDistrict = args.delivery_district !== undefined || args.district !== undefined
      ? String(args.delivery_district ?? args.district ?? '').trim() || null
      : sess.delivery_district;
    const nextAddress = args.delivery_address !== undefined ? String(args.delivery_address || '').trim().slice(0, 200) || null : sess.delivery_address;
    const nextBuyerName = typeof args.buyer_name === 'string' && args.buyer_name.trim() ? args.buyer_name.trim().slice(0, 80) : sess.buyer_name;
    const nextBuyerPhone = typeof args.buyer_phone === 'string' && args.buyer_phone.trim() ? args.buyer_phone.replace(/\D/g, '').slice(-11) : sess.buyer_phone;
    const nextMandateId = args.mandate_id !== undefined ? (typeof args.mandate_id === 'string' && args.mandate_id.trim() ? args.mandate_id.trim() : null) : sess.mandate_id;
    const nextProof = typeof args.payment_proof_ref === 'string' && args.payment_proof_ref.trim() ? args.payment_proof_ref.trim().slice(0, 120) : sess.payment_proof_ref;

    const qRes = await quoteStoreCart({
      slug: String(sess.store_slug),
      items: nextItems,
      deliveryType: nextDelivery,
      district: nextDistrict ?? undefined,
      agentType: agent.type,
      agentId: agent.id
    });
    if (!qRes.ok) return { status: qRes.status, body: { error: { code: qRes.code, message: qRes.message } } };

    const ts = nowIso();
    await db
      .prepare(
        `UPDATE agent_checkout_sessions
         SET items_json = ?, delivery_type = ?, delivery_district = ?, delivery_address = ?,
             buyer_name = ?, buyer_phone = ?, subtotal_cents = ?, shipping_cents = ?, total_cents = ?,
             quote_id = ?, mandate_id = ?, payment_proof_ref = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(qRes.quote.items),
        nextDelivery,
        nextDistrict,
        nextAddress,
        nextBuyerName,
        nextBuyerPhone,
        qRes.quote.subtotal_cents,
        qRes.quote.shipping_cents,
        qRes.quote.total_cents,
        qRes.quote.quote_id,
        nextMandateId,
        nextProof,
        ts,
        sess.id
      );

    return {
      status: 200,
      body: {
        checkout_id: sess.id,
        status: sess.status,
        store_slug: qRes.quote.store_slug,
        items: qRes.quote.items,
        subtotal_cents: qRes.quote.subtotal_cents,
        shipping_cents: qRes.quote.shipping_cents,
        total_cents: qRes.quote.total_cents,
        delivery_type: nextDelivery,
        delivery_district: nextDistrict,
        quote_id: qRes.quote.quote_id,
        mandate_id: nextMandateId,
        payment_proof_ref: nextProof,
        updated_at: ts
      }
    };
  }

  if (op === 'complete_checkout') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Credencial requerida para confirmar el checkout.' } } };
    }
    const checkoutId = String(args.checkout_id || args.id || '').trim();
    const sess = (await db.prepare('SELECT * FROM agent_checkout_sessions WHERE id = ?').get(checkoutId)) as Record<string, any> | undefined;
    if (!sess) return { status: 404, body: { error: { code: 'CHECKOUT_NOT_FOUND', message: 'Sesión de checkout no encontrada.' } } };
    const owns = String(sess.agent_id) === agent.id || (agent.buyerId && String(sess.buyer_id || '') === agent.buyerId);
    if (!owns) return { status: 403, body: { error: { code: 'CHECKOUT_FORBIDDEN', message: 'Esta sesión pertenece a otro agente.' } } };
    if (sess.order_id) {
      const existingOrd = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(sess.order_id)) as Record<string, any> | undefined;
      return {
        status: 200,
        body: {
          checkout_id: sess.id,
          status: sess.status,
          already_completed: true,
          order: existingOrd ? sanitizeOrderForExternalAgent(formatOrderRow(existingOrd)) : null
        }
      };
    }

    const abuseErr = await checkAgentOpenOrdersLimit(agent.id);
    if (abuseErr && !agent.buyerId) return { status: 403, body: { error: { code: 'AGENT_SUSPENDED', message: abuseErr } } };

    const mandateId = typeof args.mandate_id === 'string' && args.mandate_id.trim()
      ? args.mandate_id.trim()
      : sess.mandate_id ? String(sess.mandate_id) : null;

    let autoPaidViaAp2 = false;
    let walletBalanceAfter: number | null = null;
    if (mandateId) {
      if (!agent.buyerId) {
        return { status: 401, body: { error: { code: 'BUYER_CONNECTOR_REQUIRED', message: 'Ejecutar un mandato AP2 requiere un conector personal de comprador (Bearer kbm_...).' } } };
      }
      const merchantRow = (await db.prepare('SELECT category FROM merchant_profiles WHERE id = ?').get(sess.merchant_id)) as { category?: string } | undefined;
      const ap2 = await validateAndDebitAp2Mandate({
        mandateId,
        buyerId: agent.buyerId,
        connectorId: agent.connectorId ?? null,
        storeSlug: String(sess.store_slug),
        merchantCategory: merchantRow?.category ?? null,
        amountCents: Number(sess.total_cents)
      });
      if (!ap2.ok) return { status: ap2.status, body: { error: { code: ap2.code, message: ap2.message } } };
      autoPaidViaAp2 = ap2.mandate.payment_rail === 'KUOTA_BALANCE';
      walletBalanceAfter = ap2.walletBalanceAfterCents;
    }

    const parsedItems = JSON.parse(String(sess.items_json || '[]'));
    let orderIntentHash: string | null = null;
    if (agent.buyerId) {
      // 1) Si NO usa mandato (o si el mandato es PAY360_COUPON), deduplicamos intentos repetidos en ventana de 5 min
      if (!autoPaidViaAp2) {
        orderIntentHash = computeOrderIntentHash({
          buyerId: agent.buyerId,
          storeSlug: String(sess.store_slug),
          items: parsedItems,
          deliveryType: String(sess.delivery_type || 'LOCAL'),
          deliveryDistrict: sess.delivery_district ?? null
        });
        const dup = await findRecentDuplicatePendingOrder(agent.buyerId, orderIntentHash);
        if (dup) {
          await db
            .prepare("UPDATE agent_checkout_sessions SET status = 'AWAITING_PAYMENT', order_id = ?, mandate_id = ?, updated_at = ? WHERE id = ?")
            .run(dup.order.id, mandateId, nowIso(), sess.id);
          return {
            status: 200,
            body: {
              checkout_id: sess.id,
              status: 'AWAITING_PAYMENT',
              idempotent_replayed: true,
              paid_via_ap2_mandate: false,
              mandate_id: mandateId,
              wallet_balance_cents: null,
              order: sanitizeOrderForExternalAgent(dup.order),
              payment: dup.payment,
              tracking_url: `${origin}/t/${sess.store_slug}?order=${dup.order.id}`
            }
          };
        }
      }
      // 2) Guardrail obligatorio de límites del comprador (tope/compra, mensual incluyendo pendientes, diario y máx. 3 pendientes)
      const guard = await enforceBuyerOrderGuardrails({
        buyerId: agent.buyerId,
        merchantId: String(sess.merchant_id),
        amountCents: Number(sess.total_cents),
        checkPendingCount: !autoPaidViaAp2
      });
      if (!guard.ok) return { status: guard.status, body: { error: { code: guard.code, message: guard.message } } };
    }

    const created = await createAgenticOrder({
      slug: String(sess.store_slug),
      items: parsedItems,
      buyerId: agent.buyerId ?? null,
      buyerName: String(args.buyer_name || sess.buyer_name || agent.buyerName || 'Cliente Agente IA'),
      buyerPhone: sess.buyer_phone ?? agent.buyerPhone ?? null,
      channel: agent.type === 'KUOTA' ? 'KUOTA_AGENT' : 'EXTERNAL_AGENT',
      paymentMethod: autoPaidViaAp2 ? 'KUOTA_BALANCE' : 'PAY360_COUPON',
      deliveryType: (sess.delivery_type || 'LOCAL') as DeliveryType,
      deliveryAddress: sess.delivery_address ?? null,
      deliveryDistrict: sess.delivery_district ?? null,
      agentId: agent.id,
      agentName: agent.name,
      quoteId: sess.quote_id ?? null,
      orderIntentHash,
      autoMarkPaid: autoPaidViaAp2
    });
    if (!created.ok) return { status: created.status, body: { error: { code: created.code, message: created.message } } };

    const nextStatus = autoPaidViaAp2 ? 'COMPLETED' : 'AWAITING_PAYMENT';
    await db
      .prepare('UPDATE agent_checkout_sessions SET status = ?, order_id = ?, mandate_id = ?, updated_at = ? WHERE id = ?')
      .run(nextStatus, created.order.id, mandateId, nowIso(), sess.id);

    return {
      status: 201,
      body: {
        checkout_id: sess.id,
        status: nextStatus,
        paid_via_ap2_mandate: autoPaidViaAp2,
        mandate_id: mandateId,
        wallet_balance_cents: walletBalanceAfter,
        order: sanitizeOrderForExternalAgent(created.order),
        payment: created.payment,
        tracking_url: `${origin}/t/${sess.store_slug}?order=${created.order.id}`
      }
    };
  }

  if (op === 'cancel_checkout') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Credencial requerida.' } } };
    }
    const checkoutId = String(args.checkout_id || args.id || '').trim();
    const sess = (await db.prepare('SELECT * FROM agent_checkout_sessions WHERE id = ?').get(checkoutId)) as Record<string, any> | undefined;
    if (!sess) return { status: 404, body: { error: { code: 'CHECKOUT_NOT_FOUND', message: 'Sesión de checkout no encontrada.' } } };
    const owns = String(sess.agent_id) === agent.id || (agent.buyerId && String(sess.buyer_id || '') === agent.buyerId);
    if (!owns) return { status: 403, body: { error: { code: 'CHECKOUT_FORBIDDEN', message: 'Esta sesión pertenece a otro agente.' } } };

    if (sess.order_id) {
      const cRes = await transitionAgenticOrder(String(sess.order_id), 'cancel', {
        reason: typeof args.reason === 'string' ? args.reason : 'Checkout cancelado por agente'
      });
      if (!cRes.ok) return { status: cRes.status, body: { error: { code: cRes.code, message: cRes.message } } };
    }
    await db.prepare("UPDATE agent_checkout_sessions SET status = 'CANCELLED', updated_at = ? WHERE id = ?").run(nowIso(), sess.id);
    return { status: 200, body: { checkout_id: sess.id, status: 'CANCELLED', cancelled: true } };
  }

  if (op === 'cart.quote') {
    const slug = String(args.slug || '').trim().toLowerCase();
    const items = Array.isArray(args.items) ? args.items : Array.isArray(args.productos) ? args.productos : [];
    const deliveryType = (args.delivery_type || 'LOCAL') as DeliveryType;
    const district = typeof args.distrito === 'string' ? args.distrito : typeof args.district === 'string' ? args.district : undefined;
    const res = await quoteStoreCart({
      slug,
      items,
      deliveryType,
      district,
      agentType: agent.type,
      agentId: agent.id
    });
    if (!res.ok) return { status: res.status, body: { error: { code: res.code, message: res.message } } };
    return { status: 200, body: res.quote };
  }

  if (op === 'order.create') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Envía tu credencial X-Kuota-Agent-Key para operar pedidos.' } } };
    }
    const abuseErr = await checkAgentOpenOrdersLimit(agent.id);
    if (abuseErr) return { status: 403, body: { error: { code: 'AGENT_SUSPENDED', message: abuseErr } } };

    let slug = String(args.slug || '').trim().toLowerCase();
    let items = Array.isArray(args.items) ? args.items : Array.isArray(args.productos) ? args.productos : [];
    let deliveryType = (args.delivery_type || 'LOCAL') as DeliveryType;
    let deliveryDistrict = typeof args.district === 'string' ? args.district : typeof args.distrito === 'string' ? args.distrito : null;
    const quoteId = typeof args.quote_id === 'string' ? args.quote_id.trim() : null;

    if (quoteId) {
      const qt = (await db.prepare('SELECT * FROM agent_quotes WHERE id = ?').get(quoteId)) as Record<string, any> | undefined;
      if (!qt) return { status: 404, body: { error: { code: 'QUOTE_NOT_FOUND', message: 'Cotización no encontrada.' } } };
      if (qt.used_order_id) return { status: 409, body: { error: { code: 'QUOTE_USED', message: 'Esta cotización ya fue usada.' } } };
      if (new Date(String(qt.expires_at)) < new Date()) return { status: 410, body: { error: { code: 'QUOTE_EXPIRED', message: 'La cotización venció. Solicita una nueva.' } } };
      slug = String(qt.store_slug);
      items = JSON.parse(String(qt.items_json || '[]'));
      deliveryType = (qt.delivery_type || 'LOCAL') as DeliveryType;
      deliveryDistrict = deliveryDistrict || qt.district || null;
    }

    const buyerName = String(args.buyer_name || args.comprador?.nombre || agent.buyerName || 'Cliente Agente IA').trim().slice(0, 80);
    const buyerPhone = typeof (args.buyer_phone || args.comprador?.celular) === 'string'
      ? String(args.buyer_phone || args.comprador?.celular).replace(/\D/g, '').slice(-11) || agent.buyerPhone || null
      : agent.buyerPhone ?? null;
    const deliveryAddress = typeof (args.delivery_address || args.entrega?.direccion) === 'string'
      ? String(args.delivery_address || args.entrega?.direccion).trim().slice(0, 200)
      : null;

    let orderIntentHash: string | null = null;
    if (agent.buyerId) {
      const preQuote = await quoteStoreCart({
        slug,
        items,
        deliveryType,
        district: deliveryDistrict || undefined,
        agentType: agent.type,
        agentId: agent.id
      });
      if (!preQuote.ok) return { status: preQuote.status, body: { error: { code: preQuote.code, message: preQuote.message } } };

      orderIntentHash = computeOrderIntentHash({
        buyerId: agent.buyerId,
        storeSlug: preQuote.quote.store_slug,
        items: preQuote.quote.items,
        deliveryType: preQuote.quote.delivery_type,
        deliveryDistrict
      });
      const dup = await findRecentDuplicatePendingOrder(agent.buyerId, orderIntentHash);
      if (dup) {
        return {
          status: 200,
          body: {
            idempotent_replayed: true,
            order: sanitizeOrderForExternalAgent(dup.order),
            payment: dup.payment,
            tracking_url: `${origin}/t/${preQuote.quote.store_slug}?order=${dup.order.id}`
          }
        };
      }

      const guard = await enforceBuyerOrderGuardrails({
        buyerId: agent.buyerId,
        merchantId: preQuote.quote.merchant_id,
        amountCents: preQuote.quote.total_cents
      });
      if (!guard.ok) return { status: guard.status, body: { error: { code: guard.code, message: guard.message } } };
    }

    const created = await createAgenticOrder({
      slug,
      items,
      buyerId: agent.buyerId ?? null,
      buyerName,
      buyerPhone,
      channel: agent.type === 'KUOTA' ? 'KUOTA_AGENT' : 'EXTERNAL_AGENT',
      paymentMethod: 'PAY360_COUPON',
      deliveryType,
      deliveryAddress,
      deliveryDistrict,
      agentId: agent.id,
      agentName: agent.name,
      quoteId,
      orderIntentHash,
      autoMarkPaid: false
    });
    if (!created.ok) return { status: created.status, body: { error: { code: created.code, message: created.message } } };
    return {
      status: 201,
      body: {
        order: sanitizeOrderForExternalAgent(created.order),
        payment: created.payment,
        tracking_url: `${origin}/t/${slug}?order=${created.order.id}`
      }
    };
  }

  if (op === 'order.payment') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Envía tu credencial X-Kuota-Agent-Key para consultar pagos.' } } };
    }
    const orderId = String(args.order_id || args.id || '').trim();
    if (!orderId) return { status: 422, body: { error: { code: 'ORDER_ID_REQUIRED', message: 'Indica el order_id.' } } };
    const ord = (await db
      .prepare(
        `SELECT o.id, o.store_slug, o.status, o.total_cents, o.agent_id, ms.title AS store_name
         FROM store_orders o
         LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
         WHERE o.id = ?`
      )
      .get(orderId)) as Record<string, any> | undefined;
    if (!ord) return { status: 404, body: { error: { code: 'PAYMENT_NOT_FOUND', message: 'Instrucciones de pago no encontradas.' } } };
    if (String(ord.agent_id || '') !== agent.id) {
      return { status: 403, body: { error: { code: 'ORDER_FORBIDDEN', message: 'Este pedido pertenece a otro agente.' } } };
    }
    const pay = (await db.prepare('SELECT * FROM order_payments WHERE order_id = ?').get(orderId)) as Record<string, any> | undefined;
    if (!pay) return { status: 404, body: { error: { code: 'PAYMENT_NOT_FOUND', message: 'Instrucciones de pago no encontradas.' } } };
    return {
      status: 200,
      body: {
        order_id: ord.id,
        order_status: ord.status,
        payment_status: pay.status,
        provider: pay.provider,
        payment_code: pay.payment_code,
        qr_payload: pay.qr_payload,
        payment_link: `${origin}/t/${ord.store_slug}?order=${ord.id}`,
        expires_at: pay.expires_at,
        paid_at: pay.paid_at ?? null,
        instructions: buildPay360Instructions(String(pay.payment_code), Number(pay.amount_cents), String(pay.expires_at), String(ord.store_name || 'Tienda Kuota'))
      }
    };
  }

  if (op === 'order.status') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Envía tu credencial X-Kuota-Agent-Key para consultar pedidos.' } } };
    }
    const orderId = String(args.order_id || args.id || '').trim();
    if (!orderId) return { status: 422, body: { error: { code: 'ORDER_ID_REQUIRED', message: 'Indica el order_id.' } } };
    const ord = (await db.prepare('SELECT * FROM store_orders WHERE id = ?').get(orderId)) as Record<string, any> | undefined;
    if (!ord) return { status: 404, body: { error: { code: 'ORDER_NOT_FOUND', message: 'Pedido no encontrado.' } } };
    if (String(ord.agent_id || '') !== agent.id) {
      return { status: 403, body: { error: { code: 'ORDER_FORBIDDEN', message: 'Este pedido pertenece a otro agente.' } } };
    }
    const pay = (await db.prepare('SELECT status, payment_code, expires_at, paid_at, settled_at FROM order_payments WHERE order_id = ?').get(orderId)) as Record<string, any> | undefined;
    return {
      status: 200,
      body: {
        order: sanitizeOrderForExternalAgent(formatOrderRow(ord)),
        payment: pay ?? null,
        tracking_url: `${origin}/t/${ord.store_slug}?order=${ord.id}`
      }
    };
  }

  if (op === 'order.cancel') {
    if (agent.id.startsWith('anon_')) {
      return { status: 401, body: { error: { code: 'AGENT_KEY_REQUIRED', message: 'Envía tu credencial X-Kuota-Agent-Key para cancelar pedidos.' } } };
    }
    const orderId = String(args.order_id || args.id || '').trim();
    if (!orderId) return { status: 422, body: { error: { code: 'ORDER_ID_REQUIRED', message: 'Indica el order_id.' } } };
    const ownerRow = (await db.prepare('SELECT agent_id FROM store_orders WHERE id = ?').get(orderId)) as { agent_id: string | null } | undefined;
    if (!ownerRow) return { status: 404, body: { error: { code: 'ORDER_NOT_FOUND', message: 'Pedido no encontrado.' } } };
    if (String(ownerRow.agent_id || '') !== agent.id) {
      return { status: 403, body: { error: { code: 'ORDER_FORBIDDEN', message: 'Este pedido pertenece a otro agente.' } } };
    }
    const res = await transitionAgenticOrder(orderId, 'cancel', { reason: typeof args.reason === 'string' ? args.reason : 'Cancelado por agente antes del pago' });
    if (!res.ok) return { status: res.status, body: { error: { code: res.code, message: res.message } } };
    return { status: 200, body: { cancelled: true, order: sanitizeOrderForExternalAgent(res.order) } };
  }

  // ── Kuota v5.1 / v5.3 · Herramientas de administración de tienda/catálogo vía MCP (módulo ./agent/merchantTools.ts) ──
  if (isMerchantAdminOperation(op)) {
    const merchantRes = await runMerchantAdminOperation(op, args, origin, agent);
    if (merchantRes) {
      if (agent.merchantId) {
        const b = merchantRes.body as Record<string, any>;
        const summary =
          op === 'merchant_create_product' && b.name
            ? `Creó "${b.name}" (S/ ${b.price_soles ?? ''})`
            : op === 'merchant_update_product' && b.name
              ? `Actualizó "${b.name}"`
              : op === 'merchant_delete_product' && b.product_id
                ? `Eliminó producto ${b.product_id}`
                : op === 'merchant_bulk_upsert_products'
                  ? `Carga masiva: ${b.created_count ?? 0} nuevos, ${b.updated_count ?? 0} actualizados`
                  : op === 'merchant_upload_product_photo'
                    ? `Subió foto (${Math.round(Number(b.bytes || 0) / 1024)} KB)${b.attached_product_id ? ` a ${b.attached_product_id}` : ''}`
                    : op === 'merchant_update_order_status' && b.order?.id
                      ? `Pedido ${b.order.id} → ${b.order.status}`
                      : op === 'merchant_import_bank_statement'
                        ? `Extracto bancario: ${b.imported ?? 0} abonos (${b.reconciliation?.auto_matched ?? 0} conciliados)`
                        : op === 'merchant_upsert_store' && b.slug
                          ? `Actualizó tienda /t/${b.slug}`
                          : `Ejecutó ${op}`;
        await recordMerchantMcpActivity({
          merchantId: agent.merchantId,
          connectorId: agent.connectorId,
          clientName: agent.name,
          toolName: op,
          summary,
          statusCode: merchantRes.status
        });
      }
      return merchantRes;
    }
  }

  return { status: 400, body: { error: { code: 'UNKNOWN_OPERATION', message: `Operación no soportada: ${op}` } } };
}

// ── /.well-known/ucp (Descubrimiento Universal Commerce Protocol) ────────────
wellKnownUcpRouter.get('/', (req, res) => {
  const origin = requestOrigin(req);
  res.json({
    protocol: 'ucp/2026-01',
    version: KUOTA_API_VERSION,
    platform: 'Kuota Agentic Commerce',
    country: 'PE',
    currency: 'PEN',
    payment_mode: 'MODE_A_360PAY_AND_AP2_MANDATES',
    custody: false,
    capabilities: {
      stateful_checkouts: true,
      byo_agent_mcp: true,
      merchant_admin_mcp: true,
      mcp_oauth21_login: true,
      mcp_bulk_catalog: true,
      mcp_media_upload: true,
      semantic_vector_search: true,
      realtime_bank_reconciliation: true,
      whatsapp_voucher_vision_ocr: true,
      mcp_idempotency: true,
      ap2_delegated_mandates: true,
      whatsapp_merchant_approval: true,
      durable_outbox_queue: true,
      auto_stock_reaper: true,
      auto_electronic_boleta_sunat: true
    },
    endpoints: {
      landing: `${origin}/agentic`,
      stores_directory: `${origin}/api/v1/ucp/stores`,
      merchants_search: `${origin}/api/v1/ucp/merchants/search`,
      catalog_global_search: `${origin}/api/v1/ucp/catalog/search`,
      store_describe: `${origin}/api/v1/ucp/stores/{slug}`,
      catalog_search: `${origin}/api/v1/ucp/stores/{slug}/catalog`,
      cart_quote: `${origin}/api/v1/ucp/stores/{slug}/quote`,
      checkout_create: `${origin}/api/v1/ucp/checkouts`,
      checkout_get: `${origin}/api/v1/ucp/checkouts/{id}`,
      checkout_update: `${origin}/api/v1/ucp/checkouts/{id}`,
      checkout_complete: `${origin}/api/v1/ucp/checkouts/{id}/complete`,
      checkout_cancel: `${origin}/api/v1/ucp/checkouts/{id}/cancel`,
      order_create: `${origin}/api/v1/ucp/orders`,
      order_payment: `${origin}/api/v1/ucp/orders/{id}/payment`,
      order_status: `${origin}/api/v1/ucp/orders/{id}`,
      order_cancel: `${origin}/api/v1/ucp/orders/{id}/cancel`,
      agent_register: `${origin}/api/v1/ucp/agents/register`,
      mcp_server: `${origin}/api/v1/mcp`,
      mcp_streamable_http: `${origin}/mcp`,
      mcp_store_oauth: `${origin}/mcp/store`,
      oauth_authorization_server: `${origin}/.well-known/oauth-authorization-server`
    },
    operations: UCP_OPERATIONS
  });
});

// ── UCP REST Routes (/api/v1/ucp) ────────────────────────────────────────────
ucpRouter.post('/agents/register', agentPublicLimiter, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) : '';
  const owner = typeof req.body?.owner === 'string' ? req.body.owner.trim().slice(0, 80) : 'external';
  const protocol = ['UCP', 'MCP', 'ACP'].includes(req.body?.protocol) ? req.body.protocol : 'UCP';
  if (name.length < 2) return fail(res, 422, 'AGENT_NAME_REQUIRED', 'Indica el nombre de tu agente de IA.');

  const agentId = randomId('agt', 8);
  const rawKey = `kag_${randomToken(24)}`;
  const hash = sha256Hex(rawKey);
  await db
    .prepare(
      `INSERT INTO external_agents (id, type, name, owner, protocol, credential_hash, rate_limit, status, created_at)
       VALUES (?, 'EXTERNAL', ?, ?, ?, ?, 60, 'ACTIVE', ?)`
    )
    .run(agentId, name, owner, protocol, hash, nowIso());

  res.status(201).json({
    agent_id: agentId,
    name,
    protocol,
    api_key: rawKey,
    header: 'X-Kuota-Agent-Key',
    note: 'Guarda esta credencial: no volverá a mostrarse.'
  });
});

ucpRouter.get('/stores', agentPublicLimiter, async (req, res) => {
  const origin = requestOrigin(req);
  const rows = (await db
    .prepare(
      `SELECT ms.slug, ms.title, ms.tagline, ms.theme_color, ms.agents_mode, mp.category, mp.zone, mp.district
       FROM merchant_stores ms
       JOIN merchant_profiles mp ON mp.id = ms.merchant_id
       WHERE (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))
         AND (ms.agents_mode = 'ALL' OR (ms.agents_mode IS NULL AND ms.accept_ai_agents = TRUE))
       ORDER BY ms.updated_at DESC LIMIT 50`
    )
    .all()) as Array<Record<string, any>>;
  res.json({
    protocol: 'ucp/2026-01',
    stores: rows.map((r) => ({
      ...r,
      url: `${origin}/t/${r.slug}`,
      describe_url: `${origin}/api/v1/ucp/stores/${r.slug}`,
      catalog_url: `${origin}/api/v1/ucp/stores/${r.slug}/catalog`
    }))
  });
});

ucpRouter.get('/stores/:slug', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('store.describe', { slug: req.params.slug }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.get('/stores/:slug/catalog', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation(
    'catalog.search',
    { slug: req.params.slug, q: req.query.q || req.query.texto, category: req.query.category || req.query.categoria },
    requestOrigin(req),
    resolved.agent
  );
  res.status(r.status).json(r.body);
});

ucpRouter.post('/stores/:slug/quote', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('cart.quote', { ...(req.body ?? {}), slug: req.params.slug }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.post('/orders', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('order.create', req.body ?? {}, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.get('/orders/:id/payment', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('order.payment', { order_id: req.params.id }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.get('/orders/:id', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('order.status', { order_id: req.params.id }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.get('/merchants/search', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation(
    'search_merchants',
    { q: req.query.q, category: req.query.category, district: req.query.district || req.query.zone },
    requestOrigin(req),
    resolved.agent
  );
  res.status(r.status).json(r.body);
});

ucpRouter.get('/catalog/search', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation(
    'search_catalog',
    {
      q: req.query.q || req.query.texto,
      category: req.query.category || req.query.categoria,
      district: req.query.district || req.query.zona,
      max_price_cents: req.query.max_price_cents,
      presupuesto_max_soles: req.query.presupuesto_max_soles,
      collection: req.query.collection
    },
    requestOrigin(req),
    resolved.agent
  );
  res.status(r.status).json(r.body);
});

ucpRouter.post('/checkouts', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('create_checkout', req.body ?? {}, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.get('/checkouts/:id', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('get_checkout', { checkout_id: req.params.id }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.patch('/checkouts/:id', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('update_checkout', { ...(req.body ?? {}), checkout_id: req.params.id }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.post('/checkouts/:id/complete', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('complete_checkout', { ...(req.body ?? {}), checkout_id: req.params.id }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.post('/checkouts/:id/cancel', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('cancel_checkout', { checkout_id: req.params.id, reason: req.body?.reason }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

ucpRouter.post('/orders/:id/cancel', agentPublicLimiter, async (req, res) => {
  const resolved = await resolveExternalAgent(req, 'UCP');
  if (!resolved.ok) return fail(res, resolved.status, resolved.code, resolved.message);
  const r = await runAgentOperation('order.cancel', { order_id: req.params.id, reason: req.body?.reason }, requestOrigin(req), resolved.agent);
  res.status(r.status).json(r.body);
});

// ── MCP JSON-RPC 2.0 Server (/api/v1/mcp, /mcp y /mcp/store) ─────────────────
// Definición declarativa de las 23 herramientas en ./agent/mcpTools.ts
const SUPPORTED_MCP_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

// CORS y cabeceras estándar MCP Streamable HTTP (Claude.ai, ChatGPT, Grok, MCP Inspector)
mcpRouter.use((req, res, next) => {
  const reqOrigin = headerString(req, 'origin');
  res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-Kuota-Agent-Key, X-Agent-Name, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Vary', 'Origin, Accept');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

mcpRouter.get('/', (req, res) => {
  const accept = (headerString(req, 'accept') || '').toLowerCase();
  const wantsSse = accept.includes('text/event-stream') && !accept.includes('text/html');
  if (wantsSse) {
    const incomingSid = headerString(req, 'mcp-session-id');
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('MCP-Protocol-Version', '2025-06-18');
    if (incomingSid) res.setHeader('Mcp-Session-Id', incomingSid);
    res.flushHeaders?.();
    res.write(': kuota-mcp-streamable-http-ready\n\n');

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 20_000);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubShut();
      if (!res.writableEnded) res.end();
    };
    const unsubShut = onStreamShutdown(cleanup);
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    return;
  }

  res.setHeader('MCP-Protocol-Version', '2025-06-18');
  res.json({
    server: 'kuota-agentic-commerce-mcp',
    version: KUOTA_API_VERSION,
    protocolVersion: '2025-06-18',
    transport: 'streamable-http',
    oauth21: true,
    endpoints: ['/api/v1/mcp', '/mcp', '/mcp/store', '/mcp/merchant'],
    tools: MCP_TOOLS.map((t) => t.name)
  });
});

mcpRouter.delete('/', (_req, res) => {
  res.status(204).end();
});

async function handleMcpRpcItem(
  msg: Record<string, any>,
  req: Request
): Promise<{ notification: true } | { notification: false; httpStatus?: number; sessionId?: string; protocolVersion?: string; payload: Record<string, unknown> }> {
  const hasId = msg && Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const rpcId = hasId ? msg.id : null;
  const method = typeof msg?.method === 'string' ? msg.method : '';

  // Notificaciones JSON-RPC 2.0 (ej. notifications/initialized, notifications/cancelled): 202 Accepted sin cuerpo
  if (!hasId || method.startsWith('notifications/')) {
    return { notification: true };
  }

  if (method === 'initialize') {
    const requestedVer = typeof msg?.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requestedVer) ? requestedVer : '2025-06-18';
    const sessionId = headerString(req, 'mcp-session-id') || `mcp_${randomToken(16)}`;
    return {
      notification: false,
      sessionId,
      protocolVersion,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false }
          },
          serverInfo: { name: 'kuota-agentic-commerce-mcp', version: KUOTA_API_VERSION },
          instructions:
            'Servidor MCP oficial de Kuota Agentic Commerce (Perú). Permite descubrir comercios verificados, buscar catálogos con stock real, cotizar envíos, completar checkouts (360 Pay o mandatos AP2) y, tras iniciar sesión con tu cuenta de comercio por OAuth 2.1 (/mcp/store), crear, editar o eliminar productos y gestionar pedidos de tu tienda directamente desde cualquier LLM.'
        }
      }
    };
  }

  if (method === 'ping') {
    return { notification: false, payload: { jsonrpc: '2.0', id: rpcId, result: {} } };
  }

  if (method === 'tools/list') {
    return { notification: false, payload: { jsonrpc: '2.0', id: rpcId, result: { tools: MCP_TOOLS } } };
  }

  if (method === 'resources/list') {
    return {
      notification: false,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          resources: [
            {
              uri: 'kuota://ucp',
              name: 'Kuota UCP Discovery',
              description: 'Manifiesto Universal Commerce Protocol v5.0 de Kuota Agentic Commerce Perú',
              mimeType: 'application/json'
            }
          ]
        }
      }
    };
  }

  if (method === 'resources/templates/list') {
    return { notification: false, payload: { jsonrpc: '2.0', id: rpcId, result: { resourceTemplates: [] } } };
  }

  if (method === 'resources/read') {
    const uri = String(msg?.params?.uri || '');
    if (uri === 'kuota://ucp') {
      const origin = requestOrigin(req);
      return {
        notification: false,
        payload: {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            contents: [
              {
                uri: 'kuota://ucp',
                mimeType: 'application/json',
                text: JSON.stringify({
                  protocol: 'ucp/2026-01',
                  version: KUOTA_API_VERSION,
                  platform: 'Kuota Agentic Commerce',
                  country: 'PE',
                  currency: 'PEN',
                  mcp_endpoints: [`${origin}/api/v1/mcp`, `${origin}/mcp`, `${origin}/mcp/store`],
                  oauth_authorization_server: `${origin}/.well-known/oauth-authorization-server`,
                  ucp_discovery: `${origin}/.well-known/ucp`,
                  tools: MCP_TOOLS.map((t) => t.name)
                })
              }
            ]
          }
        }
      };
    }
    return {
      notification: false,
      payload: { jsonrpc: '2.0', id: rpcId, error: { code: -32002, message: `Recurso no encontrado: ${uri}` } }
    };
  }

  if (method === 'prompts/list') {
    return {
      notification: false,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          prompts: [
            {
              name: 'comprar_en_kuota',
              description: 'Busca comercios y productos con stock real en Kuota Perú dentro de un presupuesto y crea un checkout.',
              arguments: [{ name: 'pedido', description: 'Qué busca el comprador, presupuesto y distrito', required: true }]
            }
          ]
        }
      }
    };
  }

  if (method === 'prompts/get') {
    const promptName = String(msg?.params?.name || '');
    if (promptName === 'comprar_en_kuota') {
      const pedido = String(msg?.params?.arguments?.pedido || 'productos disponibles');
      return {
        notification: false,
        payload: {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            description: 'Flujo guiado de compra agéntica en Kuota Perú',
            messages: [
              {
                role: 'user',
                content: {
                  type: 'text',
                  text: `Usa search_merchants y search_catalog para encontrar las mejores opciones verificadas en Kuota Perú para: "${pedido}". Luego cotiza con create_checkout antes de confirmar.`
                }
              }
            ]
          }
        }
      };
    }
    return {
      notification: false,
      payload: { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: `Prompt no encontrado: ${promptName}` } }
    };
  }

  if (method === 'logging/setLevel') {
    return { notification: false, payload: { jsonrpc: '2.0', id: rpcId, result: {} } };
  }

  if (method === 'tools/call') {
    const resolved = await resolveExternalAgent(req, 'MCP');
    if (!resolved.ok) {
      return {
        notification: false,
        httpStatus: resolved.status,
        payload: {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: resolved.message, data: { code: resolved.code } }
        }
      };
    }
    const toolName = String(msg?.params?.name || '');
    const toolArgs = (msg?.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) as Record<string, any>;
    const rawIdemKey =
      (typeof toolArgs.idempotency_key === 'string' && toolArgs.idempotency_key.trim()) ||
      (headerString(req, 'idempotency-key') || '').trim();
    const idemKey = rawIdemKey ? rawIdemKey.slice(0, 96) : '';
    const isMutatingTool = MUTATING_MCP_TOOLS.has(toolName);

    if (idemKey && isMutatingTool) {
      const cached = (await db
        .prepare(
          'SELECT response_status, response_json FROM mcp_tool_idempotency WHERE agent_id = ? AND tool_name = ? AND idempotency_key = ? AND expires_at > ?'
        )
        .get(resolved.agent.id, toolName, idemKey, nowIso())) as { response_status: number; response_json: string } | undefined;
      if (cached) {
        const body = { ...JSON.parse(cached.response_json), idempotent_replayed: true };
        return {
          notification: false,
          payload: {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              isError: cached.response_status >= 400,
              content: [{ type: 'text', text: JSON.stringify(body) }],
              structuredContent: body
            }
          }
        };
      }
    }

    const r = await runAgentOperation(toolName, toolArgs, requestOrigin(req), resolved.agent);
    if (idemKey && isMutatingTool && r.status < 500) {
      const ts = nowIso();
      const exp = addMinutes(new Date(ts), 24 * 60).toISOString();
      await db
        .prepare(
          `INSERT INTO mcp_tool_idempotency (agent_id, tool_name, idempotency_key, response_status, response_json, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (agent_id, tool_name, idempotency_key) DO NOTHING`
        )
        .run(resolved.agent.id, toolName, idemKey, r.status, JSON.stringify(r.body), ts, exp)
        .catch(() => {});
    }

    return {
      notification: false,
      payload: {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          isError: r.status >= 400,
          content: [{ type: 'text', text: JSON.stringify(r.body) }],
          structuredContent: r.body
        }
      }
    };
  }

  return {
    notification: false,
    payload: { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Método MCP no soportado: ${method}` } }
  };
}

mcpRouter.post('/', agentPublicLimiter, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Solicitud JSON-RPC 2.0 inválida.' } });
  }

  const incomingSid = headerString(req, 'mcp-session-id');
  const incomingVer = headerString(req, 'mcp-protocol-version') || '';
  if (incomingSid) res.setHeader('Mcp-Session-Id', incomingSid);
  res.setHeader('MCP-Protocol-Version', SUPPORTED_MCP_VERSIONS.has(incomingVer) ? incomingVer : '2025-06-18');

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Lote JSON-RPC vacío.' } });
    }
    const responses: Array<Record<string, unknown>> = [];
    for (const item of body) {
      const out = await handleMcpRpcItem(item, req);
      if (!out.notification) {
        if (out.sessionId) res.setHeader('Mcp-Session-Id', out.sessionId);
        if (out.protocolVersion) res.setHeader('MCP-Protocol-Version', out.protocolVersion);
        responses.push(out.payload);
      }
    }
    if (responses.length === 0) return res.status(202).end();
    return res.status(200).json(responses);
  }

  const out = await handleMcpRpcItem(body as Record<string, any>, req);
  if (out.notification) {
    return res.status(202).end();
  }
  if (out.sessionId) res.setHeader('Mcp-Session-Id', out.sessionId);
  if (out.protocolVersion) res.setHeader('MCP-Protocol-Version', out.protocolVersion);
  return res.status(out.httpStatus ?? 200).json(out.payload);
});

// ── /mcp/store (y /mcp/merchant) · Endpoint MCP con Login OAuth 2.1 obligatorio ──
// Al conectar esta URL en Claude.ai, ChatGPT o cualquier LLM, el reto HTTP 401 + WWW-Authenticate
// abre automáticamente la pantalla oficial de login Kuota (Celular + PIN) y vincula la tienda del comercio.
mcpStoreRouter.use((req, res, next) => {
  const reqOrigin = headerString(req, 'origin');
  res.setHeader('Access-Control-Allow-Origin', reqOrigin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-Kuota-Agent-Key, X-Agent-Name, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Idempotency-Key'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate');
  res.setHeader('Vary', 'Origin, Accept');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

mcpStoreRouter.use(async (req, res, next) => {
  const origin = requestOrigin(req);
  const basePath = req.baseUrl === '/mcp/merchant' ? '/mcp/merchant' : '/mcp/store';
  const resourceMetaUrl = `${origin}/.well-known/oauth-protected-resource${basePath}`;
  const challenge = `Bearer realm="Kuota Store MCP", resource_metadata="${resourceMetaUrl}", scope="store_read store_write catalog_write orders_manage"`;
  const resolved = await resolveExternalAgent(req, 'MCP');
  if (!resolved.ok || !resolved.agent.merchantId) {
    res.setHeader('WWW-Authenticate', challenge);
    return res.status(401).json({
      error: 'unauthorized',
      error_description: 'Inicia sesión con tu cuenta de comercio Kuota (OAuth 2.1) para gestionar tu tienda y agregar productos desde tu LLM.',
      resource_metadata: resourceMetaUrl,
      authorization_server: `${origin}/.well-known/oauth-authorization-server`
    });
  }
  next();
});

mcpStoreRouter.use('/', mcpRouter);
