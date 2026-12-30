import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { paymentsDb } from '../db/client.js';
import crypto from 'node:crypto';
import { config } from '../security/config.js';
import { sunatService } from '../services/sunat.service.js';
import { syncMerchantIdentityLevel2 } from '../services/identityLevel.service.js';
import { getEarlyAdopterPromo, isValidPlanId, PLANS, planOf, withIgv } from '../security/pricing.js';
import { RUC_IN_REVIEW, RUC_NOT_YOURS, rucOwnership } from '../security/rucOwnership.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { credentialFor } from '../security/auth.js';
import { audit } from '../security/audit.js';
import { computeScore } from '../services/scoring.service.js';
import { rateLimit } from '../security/guards.js';
import { clientIp } from '../security/http.js';
import { avatarUrl } from '../security/links.js';
import { limaDate, limaDayStart, parseTime, sqlTime } from '../security/time.js';
import { getNotificationState, markSeen, parsePreferences, savePreferences, unreadCount } from './notifications.js';
import { merchantV2Router } from './merchantV2.routes.js';
import {
  acquireSseSlot,
  emitMerchantSync,
  getMerchantSyncState,
  jitteredSseTiming,
  onStreamShutdown,
  subscribeMerchantSync
} from '../services/paymentEventsBus.js';
import { sendJsonWithEtag } from '../security/edgeCache.js';

export const merchantRouter = Router();


// Planes de suscripción (Freemium / Basic / Pro) + Promo Early Adopter (S/ 0 en diciembre).
const planView = (id: unknown) => {
  const current = planOf(id);
  const promo = getEarlyAdopterPromo();
  return {
    current: current.id,
    billing: promo.active ? 'EARLY_ADOPTER_FREE_DEC' : 'PENDIENTE_BANCO',
    early_adopter_promo: promo,
    plans: Object.values(PLANS).map((p) => ({
      ...p,
      price_with_igv_cents: withIgv(p.price_cents),
      effective_price_cents: promo.active ? 0 : p.price_cents,
      effective_price_with_igv_cents: promo.active ? 0 : withIgv(p.price_cents)
    }))
  };
};

merchantRouter.get('/plan', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const startSql = sqlTime(limaDayStart());
  const dailyRow = (await paymentsDb
    .prepare(
      `SELECT COUNT(*)::int AS c FROM payment_links
       WHERE merchant_id = ? AND status NOT IN ('CANCELLED', 'EXPIRED') AND created_at >= ?`
    )
    .get(merchant.id, startSql)) as { c?: number } | undefined;
  const plan = planOf(merchant.plan);
  res.json({
    ...planView(merchant.plan),
    daily_sales_used: Number(dailyRow?.c || 0),
    max_daily_sales: plan.max_daily_sales
  });
});

merchantRouter.post('/plan', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const wanted = req.body?.plan;
  if (!isValidPlanId(wanted)) {
    return res.status(422).json({ error: { code: 'PLAN_INVALID', message: 'Elige el plan Freemium, Basic o Pro.' } });
  }
  // CORE-03: En producción real, los planes de pago solo se activan tras cobro verificado en /v2/subscriptions.
  if (config.isProd && !config.sandboxEnabled && wanted !== 'FREEMIUM') {
    return res.status(402).json({
      error: {
        code: 'SUBSCRIPTION_PAYMENT_REQUIRED',
        message: 'Activa tu plan Basic o Pro desde Suscripciones con un medio de pago verificado.'
      }
    });
  }
  await db.prepare('UPDATE merchant_profiles SET plan = ?, plan_changed_at = ? WHERE id = ?').run(wanted, new Date().toISOString(), merchant.id);
  res.json(planView(wanted));
});

// ── Perfiles: RUC verificado, activación de Kuota Payments (paywall) y perfil Provider ────────────────────────
const maskRuc = (v: unknown) => (typeof v === 'string' && v.length > 3 ? '•'.repeat(v.length - 3) + v.slice(-3) : null);
const lastNine = (v: unknown) => (typeof v === 'string' ? v.replace(/[^0-9]/g, '').slice(-9) : '');

// Qué puede hacer este usuario: vender exige RUC verificado y Kuota Payments activo.
merchantRouter.get('/profile-access', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  const phone = lastNine(m.phone);
  const prov = phone.length === 9
    ? ((await db.prepare(
        "SELECT id, legal_name, kyc_status FROM provider_profiles WHERE right(regexp_replace(coalesce(whatsapp, ''), '[^0-9]', '', 'g'), 9) = ? ORDER BY created_at DESC LIMIT 1"
      ).get(phone)) as { id: string; legal_name: string | null; kyc_status: string | null } | undefined)
    : undefined;
  const rucVerified = m.ruc_verified === true;
  res.json({
    business_name: m.business_name ?? null,
    ruc_verified: rucVerified,
    ruc_masked: rucVerified ? maskRuc(m.ruc) : null,
    payments_active: m.payments_active !== false,
    can_sell: rucVerified && m.payments_active !== false,
    next_step: !rucVerified ? (m.ruc_review_status === 'PENDING' ? 'RUC_IN_REVIEW' : 'ADD_RUC') : m.payments_active === false ? 'PAYWALL' : 'SELL',
    can_have_provider: rucVerified,
    provider: prov ? { id: prov.id, business_name: prov.legal_name, kyc_status: prov.kyc_status } : null
  });
});

// Valida el RUC en SUNAT y devuelve la razón social para que el usuario confirme que es su negocio.
merchantRouter.get('/ruc/lookup/:ruc', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  const ruc = String(req.params.ruc || '').replace(/\D/g, '');
  if (ruc.length !== 11) return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'El RUC tiene 11 dígitos. Revísalo y vuelve a intentar.' } });
  const r = await sunatService.buscarPorRuc(ruc);
  if (!r.success || !r.data) {
    return res.status(404).json({ error: { code: 'RUC_NOT_FOUND', message: r.error || 'No pudimos validar ese RUC en SUNAT. Revisa que esté activo y sea el tuyo.' } });
  }
  const dup = await db.prepare('SELECT id FROM merchant_profiles WHERE ruc = ? AND ruc_verified = TRUE AND id <> ?').get(ruc, m.id);
  if (dup) {
    return res.status(409).json({ error: { code: 'RUC_ALREADY_REGISTERED', message: 'Este RUC ya está registrado con otro teléfono. Recupera el acceso a tu cuenta original.' } });
  }
  res.json({ ruc, razon_social: r.data.razon_social, direccion: (r.data as any).direccion_fiscal ?? null });
});

// Agrega el RUC al mismo usuario (mismo teléfono, clave e historial).
merchantRouter.post('/ruc', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  const ruc = String(req.body?.ruc || '').replace(/\D/g, '');
  if (ruc.length !== 11) return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'El RUC tiene 11 dígitos. Revísalo y vuelve a intentar.' } });
  const r = await sunatService.buscarPorRuc(ruc);
  if (!r.success || !r.data) {
    return res.status(404).json({ error: { code: 'RUC_NOT_FOUND', message: r.error || 'No pudimos validar ese RUC en SUNAT.' } });
  }
  const dup = await db.prepare('SELECT id FROM merchant_profiles WHERE ruc = ? AND ruc_verified = TRUE AND id <> ?').get(ruc, m.id);
  if (dup) {
    return res.status(409).json({ error: { code: 'RUC_ALREADY_REGISTERED', message: 'Este RUC ya está registrado con otro teléfono. Recupera el acceso a tu cuenta original.' } });
  }
  const ownership = rucOwnership(ruc, m.dni, m.doc_type ?? 'DNI');
  if (ownership === 'MISMATCH') {
    return res.status(403).json({ error: { code: 'RUC_NOT_YOURS', message: RUC_NOT_YOURS } });
  }
  if (ownership === 'NEEDS_REVIEW') {
    // Empresa: se guarda el RUC pero no se habilita vender hasta la revisión KYB (no se muestra su nombre en cobros).
    await db.prepare("UPDATE merchant_profiles SET ruc = ?, ruc_verified = FALSE, ruc_review_status = 'PENDING', ruc_review_at = ?, updated_at = utc_now_text() WHERE id = ?").run(ruc, new Date().toISOString(), m.id);
    return res.status(202).json({ ruc_verified: false, review: 'PENDING', ruc_masked: maskRuc(ruc), business_name: r.data.razon_social, message: RUC_IN_REVIEW });
  }
  await db.prepare("UPDATE merchant_profiles SET ruc = ?, ruc_verified = TRUE, ruc_review_status = 'APPROVED', business_name = ?, updated_at = utc_now_text() WHERE id = ?").run(ruc, r.data.razon_social, m.id);
  await syncMerchantIdentityLevel2(m.id);
  res.json({ ruc_verified: true, ruc_masked: maskRuc(ruc), business_name: r.data.razon_social });
});

// Paywall de Kuota Payments: en producción solo activa FREEMIUM gratis; planes pagos pasan por /v2/subscriptions.
merchantRouter.post('/sales/activate', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  if (m.ruc_verified !== true) {
    return res.status(409).json({ error: { code: 'RUC_REQUIRED', message: 'Agrega tu RUC para poder vender.' } });
  }
  const wanted = isValidPlanId(req.body?.plan) ? req.body.plan : 'BASIC';
  if (config.isProd && !config.sandboxEnabled && wanted !== 'FREEMIUM') {
    return res.status(402).json({
      error: {
        code: 'SUBSCRIPTION_PAYMENT_REQUIRED',
        message: 'Para activar un plan de pago usa Suscripciones (/v2/subscriptions) o inicia con el plan Freemium.'
      }
    });
  }
  await db.prepare('UPDATE merchant_profiles SET payments_active = TRUE, plan = ?, plan_changed_at = ? WHERE id = ?').run(wanted, new Date().toISOString(), m.id);
  res.json({ payments_active: true, ...planView(wanted) });
});

// Crea el perfil Provider reutilizando el RUC verificado, el teléfono y la clave de este usuario.
merchantRouter.post('/provider-profile', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  if (m.ruc_verified !== true) {
    return res.status(409).json({ error: { code: 'RUC_REQUIRED', message: 'Agrega tu RUC para abrir tu perfil Proveedor.' } });
  }
  const phone = lastNine(m.phone);
  const cred = await credentialFor(m.id);
  if (!cred?.pin_hash) return res.status(409).json({ error: { code: 'PIN_NOT_CONFIGURED', message: 'Primero crea tu PIN.' } });
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const existing = (await db.prepare('SELECT id FROM provider_profiles WHERE ruc = ?').get(m.ruc)) as { id: string } | undefined;
  let providerId: string;
  if (existing) {
    // Un perfil Proveedor ya existe con este RUC: el comercio no puede vincularlo ni modificarlo.
    // Para acceder a ese perfil, el proveedor debe iniciar sesión directamente con su PIN.
    return res.status(409).json({ error: { code: 'PROVIDER_ALREADY_EXISTS', message: 'Este RUC ya tiene un perfil Proveedor. Inicia sesión como Proveedor para acceder a él.' } });
  } else {
    providerId = 'prov_' + uuidv4().substring(0, 10);
    const tokenExpiresAt = new Date(Date.now() + 90 * 24 * 3600_000).toISOString();
    await db.prepare(
      "INSERT INTO provider_profiles (id, user_id, ruc, legal_name, whatsapp, category, seniority_range, kyc_status, fee_bps, pin_hash, access_token_hash, provider_token_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'IN_REVIEW', ?, ?, ?, ?)"
    ).run(providerId, m.user_id ?? null, m.ruc, m.business_name ?? 'Mi empresa', phone, m.category ?? 'OTHER', m.seniority_range ?? '1Y_3Y', config.feeBps, cred.pin_hash, tokenHash, tokenExpiresAt);
  }
  res.status(201).json({ provider_id: providerId, provider_token: token, business_name: m.business_name ?? null });
});

// PRD 05: Inicio (Home agregado p95 < 400ms)
merchantRouter.get('/home', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  if (!merchant) {
    return res.status(404).json({ error: { code: 'MERCHANT_NOT_FOUND', message: 'Comercio no encontrado.' } });
  }

  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(merchant.user_id) as any;
  const line = await db.prepare('SELECT * FROM credit_lines WHERE merchant_id = ?').get(merchant.id) as any;
  const level = await db.prepare('SELECT * FROM credit_levels WHERE level = ?').get(line?.level || 1) as any;

  const totalLimit = line?.total_limit_cents ?? 0;
  const used = line?.used_cents || 0;
  const available = Math.max(0, totalLimit - used);
  const downPaymentPct = level?.down_payment_pct || 50;
  const purchasingPower = downPaymentPct > 0 ? Math.round((available * 100) / downPaymentPct) : available;

  // Next pending installment
  const nextInstallment = await db.prepare(`
    SELECT i.*, p.plan_code, p.provider_id, prov.legal_name as provider_name,
           (SELECT COUNT(*) FROM installments x WHERE x.purchase_id = i.purchase_id) AS total_count
    FROM installments i
    JOIN credit_purchases p ON i.purchase_id = p.id
    JOIN provider_profiles prov ON p.provider_id = prov.id
    WHERE p.merchant_id = ? AND i.status = 'PENDING'
    ORDER BY i.due_date ASC
    LIMIT 1
  `).get(merchant.id) as any;

  // Active Promotions
  const promotions = await db.prepare(`
    SELECT * FROM promotions WHERE active = 1 ORDER BY ends_in_days ASC LIMIT 3
  `).all();

  // Saludo según la hora de Lima (el servidor corre en UTC)
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Lima' }).format(new Date())) % 24;
  const nextLevelRow = (await db.prepare('SELECT down_payment_pct FROM credit_levels WHERE level = ?').get((line?.level || 1) + 1)) as { down_payment_pct: number } | undefined;
  const greeting = hour < 12 ? 'Buenos días' : hour < 19 ? 'Buenas tardes' : 'Buenas noches';

  res.json({
    greeting_name: user?.first_name || String(merchant.full_name || '').split(' ')[0] || '',
    greeting_prefix: greeting,
    credit: {
      total_limit_cents: totalLimit,
      used_cents: used,
      available_cents: available,
      purchasing_power_cents: purchasingPower,
      level: line?.level || 1,
      level_name: level?.name || 'Brote',
      down_payment_pct: downPaymentPct,
      revolving: true,
      status: line?.status || 'ACTIVE'
    },
    next_installment: nextInstallment ? {
      installment_id: nextInstallment.id,
      merchant_name: nextInstallment.provider_name || 'Proveedor Kuota',
      number: nextInstallment.number,
      total: Number(nextInstallment.total_count) || 1,
      due_date: nextInstallment.due_date,
      amount_cents: nextInstallment.amount_cents
    } : null,
    level_progress: {
      consecutive_on_time: line?.consecutive_on_time || 0,
      target: 3,
      next_level: (line?.level || 1) < 6 ? (line?.level || 1) + 1 : null,
      next_down_payment_pct: nextLevelRow?.down_payment_pct ?? null
    },
    promotions,
    unread_notifications: await unreadCount(merchant.id)
  });
});

// Notificaciones (campana del Home)
merchantRouter.get('/notifications/preferences', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  res.json(await getNotificationState(merchant.id));
});

merchantRouter.put('/notifications/preferences', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const input = parsePreferences(req.body);
  if (typeof input === 'string') {
    return res.status(400).json({ error: { code: 'INVALID_PREFERENCES', message: input } });
  }
  res.json(await savePreferences(merchant.id, input));
});

// Abrir el sheet marca las notificaciones como vistas (apaga el punto rojo).
merchantRouter.post('/notifications/seen', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  await markSeen(merchant.id);
  res.json({ unread_count: 0 });
});

// PRD 07: Modal Kuotear
merchantRouter.get('/kuotear', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const line = await db.prepare('SELECT * FROM credit_lines WHERE merchant_id = ?').get(merchant.id) as any;
  const level = await db.prepare('SELECT * FROM credit_levels WHERE level = ?').get(line?.level || 1) as any;
  const scoreNow = await computeScore(merchant.id);

  // Active purchase verification for Rule 3.2
  const activePurchase = await db.prepare(`
    SELECT id FROM credit_purchases
    WHERE merchant_id = ? AND status IN ('ACTIVE_ON_TIME', 'ACTIVE_OVERDUE')
  `).get(merchant.id);

  const nextInstallment = await db.prepare(`
    SELECT i.*, prov.legal_name as provider_name
    FROM installments i
    JOIN credit_purchases p ON i.purchase_id = p.id
    JOIN provider_profiles prov ON p.provider_id = prov.id
    WHERE p.merchant_id = ? AND i.status = 'PENDING'
    ORDER BY i.due_date ASC
    LIMIT 1
  `).get(merchant.id) as any;

  res.json({
    credit: {
      available_cents: Math.max(0, (line?.total_limit_cents ?? 0) - (line?.used_cents || 0)),
      level: line?.level || 1,
      level_name: level?.name || 'Brote'
    },
    next_installment: nextInstallment ? {
      due_date: nextInstallment.due_date,
      amount_cents: nextInstallment.amount_cents
    } : null,
    // Mismo score que el Home (calculado, no el contador antiguo).
    score: { value: scoreNow.total, label: scoreNow.label },
    actions: {
      buy_on_credit: {
        enabled: !activePurchase && line?.status === 'ACTIVE',
        reason: activePurchase ? 'Ya tienes una compra a crédito activa (Regla 3.2).' : null
      },
      collect: {
        enabled: true,
        fee_pct: config.feeBps / 100
      },
      simulate: {
        enabled: true
      }
    }
  });
});

// PRD 04: Welcome Summary
merchantRouter.get('/welcome-summary', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const line = await db.prepare('SELECT * FROM credit_lines WHERE merchant_id = ?').get(merchant.id) as any;
  const level = await db.prepare('SELECT * FROM credit_levels WHERE level = ?').get(line?.level || 1) as any;
  const avatar = (await db.prepare('SELECT token FROM merchant_avatars WHERE merchant_id = ?').get(merchant.id)) as { token: string } | undefined;

  res.json({
    business: {
      avatar_url: avatarUrl(avatar?.token),
      name: merchant.business_name,
      ruc: merchant.ruc,
      city: merchant.city || 'Lima',
      category: merchant.category || null,
      district: merchant.district || null,
      status: 'ACTIVE'
    },
    credit_line: {
      total_limit_cents: line?.total_limit_cents || 140000,
      level: line?.level || 1,
      level_name: level?.name || 'Brote',
      down_payment_pct: level?.down_payment_pct || 50
    },
    next_level: {
      level: 2,
      limit_cents: 350000,
      hint: 'en 60 días con pagos puntuales'
    }
  });
});

// PRD 03: CRUD de Productos
merchantRouter.get('/products', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const products = await db.prepare(`
    SELECT * FROM products
    WHERE merchant_id = ? AND deleted_at IS NULL
    ORDER BY sort_order ASC
  `).all(merchant.id);
  res.json(products);
});

merchantRouter.post('/products', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { name, price_cents, is_frequent } = req.body;
  const barcode =
    typeof req.body?.barcode === 'string' && req.body.barcode.trim().length > 0
      ? req.body.barcode.trim().slice(0, 48)
      : null;
  const stock =
    req.body?.stock !== undefined && req.body.stock !== null && req.body.stock !== ''
      ? Math.max(0, Math.min(999_999, Math.floor(Number(req.body.stock) || 0)))
      : null;

  if (!name || name.trim().length < 2) {
    return res.status(422).json({ error: { code: 'PRODUCT_NAME_REQUIRED', message: 'Escribe el nombre del producto.' } });
  }
  if (!Number.isFinite(Number(price_cents)) || Number(price_cents) <= 0 || Number(price_cents) > 100_000_000) {
    return res.status(422).json({ error: { code: 'PRODUCT_PRICE_INVALID', message: 'Ingresa un precio válido entre S/ 0.01 y S/ 1,000,000.' } });
  }

  // APK-058: límite de 50 productos activos en Mi catálogo (V5).
  const currentCount = (await db
    .prepare('SELECT count(*) AS n FROM products WHERE merchant_id = ? AND deleted_at IS NULL')
    .get(merchant.id)) as { n: number };
  if (Number(currentCount?.n || 0) >= 50) {
    return res.status(422).json({ error: { code: 'PRODUCT_LIMIT_REACHED', message: 'Tu catálogo permite hasta 50 productos activos.' } });
  }

  const id = 'prod_' + uuidv4().substring(0, 10);
  await db.prepare(`
    INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, barcode, stock, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT coalesce(max(sort_order), 0) + 1 FROM products WHERE merchant_id = ?))
  `).run(id, merchant.id, name.trim(), Math.round(price_cents), is_frequent ? 1 : 0, barcode, stock, merchant.id);

  const src = req.headers['x-kuota-client'] === 'studio' ? 'studio' : 'app';
  emitMerchantSync(String(merchant.id), 'catalog', 'product.created', id, src);
  res.status(201).json({ id, name: name.trim(), price_cents: Math.round(price_cents), is_frequent, barcode, stock });
});

// Kuota v4.9 · Sincronización en tiempo real Store Studio ↔ App móvil (SSE autenticado + versión ligera)
merchantRouter.get('/sync/version', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const state = getMerchantSyncState(String(merchant.id));
  res.json({ ...state, ts: new Date().toISOString() });
});

const syncAuthFailures = new Map<string, { count: number; blockedUntil: number; lastSeen: number }>();

function syncAuthKey(req: any): string {
  const ip = clientIp(req);
  const dev = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'].slice(0, 64) : '';
  return `${ip}:${dev}`;
}

merchantRouter.get(
  '/sync/stream',
  rateLimit({ name: 'merchant-sync-stream', windowMs: 60_000, max: 60 }),
  async (req, res) => {
    const key = syncAuthKey(req);
    const now = Date.now();
    const failRec = syncAuthFailures.get(key);
    if (failRec && failRec.blockedUntil > now) {
      const retrySec = Math.max(10, Math.ceil((failRec.blockedUntil - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: {
          code: 'SYNC_AUTH_BACKOFF',
          message: 'Demasiados intentos de sincronización con sesión expirada. Vuelve a iniciar sesión.'
        }
      });
    }

    let merchant: Record<string, any>;
    try {
      merchant = (await getMerchantProfile(req)) as Record<string, any>;
      if (failRec) syncAuthFailures.delete(key);
    } catch (err: any) {
      if (err?.status === 401) {
        if (syncAuthFailures.size > 1000) {
          for (const [k, v] of syncAuthFailures) {
            if (now - v.lastSeen > 300_000) syncAuthFailures.delete(k);
          }
        }
        const prev = syncAuthFailures.get(key);
        const count = prev && now - prev.lastSeen < 120_000 ? prev.count + 1 : 1;
        const blockedUntil = count >= 5 ? now + 120_000 : 0;
        syncAuthFailures.set(key, { count, blockedUntil, lastSeen: now });
        if (blockedUntil > 0) res.setHeader('Retry-After', '120');
      }
      throw err;
    }

    const merchantId = String(merchant.id);
    const initial = getMerchantSyncState(merchantId);

    const releaseSse = acquireSseSlot();
    if (!releaseSse) {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({
        error: {
          code: 'SSE_CAPACITY_POLL_FALLBACK',
          message: 'Usa sincronización ligera condicional (/sync/state) temporalmente.',
          poll_interval_ms: 5000,
          version: initial.version
        }
      });
    }

    const timing = jitteredSseTiming();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    if (!res.writableEnded) res.write(`retry: ${timing.retryMs}\n\n`);

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('connected', {
      merchant_id: merchantId,
      version: initial.version,
      last_event: initial.last_event,
      ts: new Date().toISOString()
    });

    const unsubSync = subscribeMerchantSync(merchantId, (ev) => {
      writeEvent('sync', ev);
    });
    const unsubShut = onStreamShutdown(() => cleanup());
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref?.();
    // En Vercel serverless cerramos suavemente con jitter (42–52 s < maxDuration 60 s) para evitar tormentas de reconexión.
    const serverlessRecycle = process.env.VERCEL
      ? setTimeout(() => {
          if (!res.writableEnded) res.write(': reconnect\n\n');
          cleanup();
        }, timing.recycleMs)
      : null;
    serverlessRecycle?.unref?.();

    let closed = false;
    function cleanup() {
      if (closed) return;
      closed = true;
      releaseSse?.();
      clearInterval(heartbeat);
      if (serverlessRecycle) clearTimeout(serverlessRecycle);
      unsubSync();
      unsubShut();
      if (!res.writableEnded) res.end();
    }

    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }
);

// Kuota v5.23 · Polling condicional ligero (ETag / 304 Not Modified) como respaldo escalable para 10,000+ clientes.
merchantRouter.get('/sync/state', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const state = getMerchantSyncState(String(merchant.id));
  sendJsonWithEtag(req, res, { merchant_id: String(merchant.id), ...state }, { isPrivate: true });
});

// PRD 06 / v2 V1: Ventas de mi negocio (soporta period=today|week|month y desglose por canal/estado)
merchantRouter.get('/sales/summary', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const period = typeof req.query.period === 'string' ? req.query.period.toLowerCase() : 'all';
  const rows = (await db
    .prepare("SELECT source, amount_cents, verified, coalesce(status, 'VALIDATED') AS status, channel_type, occurred_at FROM sales WHERE merchant_id = ? AND coalesce(status, 'VALIDATED') NOT IN ('CANCELLED', 'VOIDED')")
    .all(merchant.id)) as Array<{ source: string; amount_cents: number; verified: number; status: string; channel_type: string; occurred_at: string }>;

  const nowMs = Date.now();
  const dayStartMs = limaDayStart().getTime();
  const dayEndMs = dayStartMs + 86_400_000;
  const limaYm = limaDate().slice(0, 7);
  const filtered = rows.filter((r) => {
    const t = parseTime(r.occurred_at)?.getTime() ?? nowMs;
    if (period === 'today') return t >= dayStartMs && t < dayEndMs;
    if (period === 'week') return nowMs - t <= 7 * 86_400_000;
    if (period === 'month') return limaDate(new Date(t)).startsWith(limaYm);
    return true;
  });

  let verifiedCount = 0;
  let verifiedCents = 0;
  let declaredCount = 0;
  let declaredCents = 0;
  let pendingCount = 0;
  let pendingCents = 0;
  const byChannel = { yape_cents: 0, plin_cents: 0, kuota_payments_cents: 0, agent_cents: 0, other_cents: 0 };

  for (const r of filtered) {
    const amt = Number(r.amount_cents || 0);
    if (r.status === 'PENDING') {
      pendingCount += 1;
      pendingCents += amt;
    } else if (r.verified === 1) {
      verifiedCount += 1;
      verifiedCents += amt;
    } else {
      declaredCount += 1;
      declaredCents += amt;
    }
    if (r.status !== 'PENDING') {
      if (r.source === 'YAPE') byChannel.yape_cents += amt;
      else if (r.source === 'PLIN' || r.source === 'BANK') byChannel.plin_cents += amt;
      else if (r.source === 'PAYMENT_LINK') byChannel.kuota_payments_cents += amt;
      else if (r.source === 'AGENT_QR' || r.source === 'AGENT_POS') byChannel.agent_cents += amt;
      else byChannel.other_cents += amt;
    }
  }

  const totalCents = verifiedCents + declaredCents;

  res.json({
    period,
    total_revenue_cents: totalCents,
    verified: {
      count: verifiedCount,
      total_cents: verifiedCents,
      label: 'Validadas (Yape / Plin / Kuota Payments)'
    },
    declared: {
      count: declaredCount,
      total_cents: declaredCents,
      label: 'Declaradas'
    },
    pending: {
      count: pendingCount,
      total_cents: pendingCents,
      label: 'Pendientes de confirmación'
    },
    by_channel: byChannel
  });
});

merchantRouter.get('/sales', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { source, channel, status, channel_type, q, period } = req.query;

  let query = "SELECT * FROM sales WHERE merchant_id = ? AND coalesce(status, 'VALIDATED') <> 'CANCELLED'";
  const params: any[] = [merchant.id];

  // Sincronización de periodo con GET /sales/summary (hora Lima UTC-5)
  if (typeof period === 'string' && ['today', 'week', 'month'].includes(period.toLowerCase())) {
    const p = period.toLowerCase();
    const nowLima = new Date(Date.now() - 5 * 3600_000);
    let startUtc: Date;
    if (p === 'today') {
      startUtc = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth(), nowLima.getUTCDate(), 5, 0, 0));
    } else if (p === 'week') {
      const dow = (nowLima.getUTCDay() + 6) % 7;
      startUtc = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth(), nowLima.getUTCDate() - dow, 5, 0, 0));
    } else {
      startUtc = new Date(Date.UTC(nowLima.getUTCFullYear(), nowLima.getUTCMonth(), 1, 5, 0, 0));
    }
    query += ' AND occurred_at >= ?';
    params.push(startUtc.toISOString());
  }

  if (source === 'VERIFIED') {
    query += ' AND verified = 1';
  } else if (source === 'DECLARED') {
    query += ' AND verified = 0';
  }

  if (typeof channel === 'string' && ['YAPE', 'PLIN', 'PAYMENT_LINK', 'AGENT_QR', 'AGENT_POS', 'BANK'].includes(channel.toUpperCase())) {
    query += ' AND source = ?';
    params.push(channel.toUpperCase());
  } else if (channel === 'AGENT') {
    query += " AND source IN ('AGENT_QR', 'AGENT_POS')";
  }

  if (typeof status === 'string' && ['VALIDATED', 'PENDING'].includes(status.toUpperCase())) {
    if (status.toUpperCase() === 'VALIDATED') query += " AND (verified = 1 OR status = 'VALIDATED')";
    else query += " AND status = 'PENDING'";
  }

  if (typeof channel_type === 'string' && ['PHYSICAL', 'ONLINE'].includes(channel_type.toUpperCase())) {
    query += ' AND channel_type = ?';
    params.push(channel_type.toUpperCase());
  }

  if (typeof q === 'string' && q.trim()) {
    // Sin NUL (Postgres lo rechaza) y con %, _ y ! literales: el texto buscado no actúa como comodín.
    const needle = q.split(String.fromCharCode(0)).join('').slice(0, 80).replace(/[!%_]/g, (c) => '!' + c);
    query += " AND (concept ILIKE ? ESCAPE '!' OR operation_ref ILIKE ? ESCAPE '!' OR coalesce(payer_name, '') ILIKE ? ESCAPE '!')";
    params.push(`%${needle}%`, `%${needle}%`, `%${needle}%`);
  }

  query += ' ORDER BY occurred_at DESC LIMIT 80';

  const sales = await db.prepare(query).all(...params);
  res.json(sales);
});

merchantRouter.post('/sales', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { amount_cents, concept } = req.body ?? {};
  // Una venta escrita a mano siempre es declarada: solo el webhook de pago marca ventas verificadas.
  const source = 'MANUAL';

  if (!Number.isFinite(amount_cents) || amount_cents <= 0 || amount_cents > 100_000_000) {
    return res.status(422).json({ error: { code: 'SALE_AMOUNT_INVALID', message: 'Ingresa un monto válido.' } });
  }

  const id = 'sale_' + uuidv4().substring(0, 10);
  const verified = 0;

  await db.prepare(`
    INSERT INTO sales (id, merchant_id, source, amount_cents, concept, verified, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, utc_now_text())
  `).run(id, merchant.id, source, Math.round(amount_cents), (typeof concept === 'string' && concept.trim() ? concept.trim().slice(0, 200) : 'Venta manual'), verified);

  // Increase score points (+2 for declared, +5 for verified)
  const points = verified ? 5 : 2;
  await db.prepare(`
    INSERT INTO score_events (id, merchant_id, type, points, ref_id)
    VALUES (?, ?, ?, ?, ?)
  `).run('sev_' + uuidv4().substring(0, 10), merchant.id, verified ? 'VERIFIED_SALE' : 'DECLARED_SALE', points, id);

  await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(points, merchant.id);

  res.status(201).json({ id, amount_cents, verified, points_earned: points });
});

// PRD 06: OCR Comprobante Processing & Verification
merchantRouter.post('/sales/ocr', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  // Nunca se inventa un monto: sin lectura real del comprobante (o del aviso de Yape/Plin) no hay venta.
  const rawAmount = Number(req.body?.amount_cents);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 100_000_000) {
    return res.status(422).json({ error: { code: 'AMOUNT_REQUIRED', message: 'Indica el monto del comprobante.' } });
  }
  const amountCents = Math.round(rawAmount);

  const source = req.body?.source && ['YAPE', 'PLIN', 'MANUAL', 'OCR', 'PAYMENT_LINK'].includes(req.body.source)
    ? req.body.source
    : 'OCR';

  const concept = req.body?.concept || (source === 'YAPE' ? 'Comprobante Yape verificado' : source === 'PLIN' ? 'Comprobante Plin verificado' : 'Comprobante OCR verificado');
  const opRef = typeof req.body?.operation_ref === 'string' && req.body.operation_ref.trim() ? req.body.operation_ref.trim().slice(0, 40) : null;

  const id = 'sale_' + uuidv4().substring(0, 10);
  await db.prepare(`
    INSERT INTO sales (id, merchant_id, source, amount_cents, concept, operation_ref, verified, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, utc_now_text())
  `).run(id, merchant.id, source, amountCents, String(concept).slice(0, 200), opRef);

  // No hay lectura real del comprobante: queda como venta declarada (+2), nunca verificada.
  await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + 2) WHERE merchant_id = ?').run(merchant.id);
  const updatedScore = await computeScore(merchant.id);

  res.json({
    id,
    operation_ref: opRef,
    amount_cents: amountCents,
    concept,
    source,
    verified: false,
    confidence: 0,
    points_earned: 2,
    new_score: updatedScore.total,
    message: 'Venta registrada. Queda como declarada hasta que se pueda verificar el comprobante.'
  });
});

merchantRouter.get('/score', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const b = await computeScore(merchant.id);
  res.json({ score: b.total, level: b.level, label: b.label, last_validated_at: new Date().toISOString() });
});

// ── Contactos: ¿este celular ya tiene cuenta Kuota? ─────────────────────────────────────────────
// Sirve para cobrar sin pedir datos bancarios. También podría usarse para averiguar quién usa Kuota, así que:
// exige sesión del dispositivo, se limita por minuto y por hora, se anota en la bitácora (sin el número) y solo
// devuelve lo que ya es público en una página de cobro (nombre del negocio) o nombre con apellidos abreviados.
const lookupKey = (req: any) => `${clientIp(req)}:${req.headers['x-merchant-id'] ?? ''}`;
const lookupPerMinute = rateLimit({ name: 'contact-lookup-min', windowMs: 60_000, max: 15, key: lookupKey });
const lookupPerHour = rateLimit({ name: 'contact-lookup-hour', windowMs: 3_600_000, max: 120, key: lookupKey });

/** Celular peruano de 9 dígitos (acepta +51 / 51 y separadores) o null. */
export function phone9(v: unknown): string | null {
  const d = typeof v === 'string' ? v.replace(/\D/g, '') : '';
  const n = d.length === 11 && d.startsWith('51') ? d.slice(2) : d;
  return /^9\d{8}$/.test(n) ? n : null;
}

/** "HUAMANI LOVATON JOSUE" -> "Huamani L*** J***". */
export function maskedName(full: string | null | undefined): string | null {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 3);
  if (!parts.length) return null;
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  return [cap(parts[0]), ...parts.slice(1).map((w) => w.charAt(0).toUpperCase() + '***')].join(' ');
}

merchantRouter.post('/contacts/lookup', lookupPerMinute, lookupPerHour, async (req, res) => {
  const me = await getMerchantProfile(req);
  const phone = phone9(req.body?.phone);
  if (!phone) {
    return res.status(422).json({ error: { code: 'PHONE_INVALID', message: 'Ingresa un celular peruano de 9 dígitos (empieza con 9).' } });
  }
  const digits = (col: string) => `right(regexp_replace(coalesce(${col}, ''), '[^0-9]', '', 'g'), 9)`;
  const m = (await db
    .prepare(`SELECT id, user_id, business_name, full_name, ruc_verified FROM merchant_profiles WHERE ${digits('phone')} = ? ORDER BY updated_at DESC LIMIT 1`)
    .get(phone)) as { id: string; user_id: string | null; business_name: string | null; full_name: string | null; ruc_verified: number | boolean | null } | undefined;
  const p = m
    ? undefined
    : ((await db
        .prepare(`SELECT id, user_id, legal_name FROM provider_profiles WHERE ${digits('whatsapp')} = ? ORDER BY created_at DESC LIMIT 1`)
        .get(phone)) as { id: string; user_id: string | null; legal_name: string | null } | undefined);
  const avatar = m ? ((await db.prepare('SELECT token FROM merchant_avatars WHERE merchant_id = ?').get(m.id)) as { token: string } | undefined) : undefined;
  const found = !!(m || p);
  const isSelf = (!!m && m.id === me.id) || (!!p && !!p.user_id && p.user_id === me.user_id);
  await audit({ actorType: 'MERCHANT', actorId: me.id, action: 'CONTACT_LOOKUP', result: 'OK', ip: clientIp(req), details: { found } });
  res.json({
    phone_masked: `+51 ••• ••• ${phone.slice(-3)}`,
    registered: found,
    is_self: isSelf,
    kind: m ? 'EMPRENDEDOR' : p ? 'PROVEEDOR' : null,
    display_name: m ? m.business_name?.trim() || maskedName(m.full_name) : p ? p.legal_name?.trim() || null : null,
    verified: !!m?.ruc_verified,
    avatar_url: avatarUrl(avatar?.token)
  });
});

// ── Foto de perfil ──────────────────────────────────────────────────────────────────────────────
// La app recorta circularmente (estilo Telegram, hasta 512×512 sin EXIF/GPS) antes de enviarla;
// aquí se valida formato real (magic bytes), peso (500 B – 300 KB) y ausencia de EXIF.
const AVATAR_MAX_BYTES = 300_000;

export function parseAvatar(input: unknown): { ok: true; b64: string; mime: 'image/jpeg' | 'image/png' | 'image/webp' } | { ok: false; message: string } {
  const m = typeof input === 'string' ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(input) : null;
  if (!m) return { ok: false, message: 'Envía tu foto en formato JPG, PNG o WebP.' };
  const mime = m[1] as 'image/jpeg' | 'image/png' | 'image/webp';
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 500 || buf.length > AVATAR_MAX_BYTES) {
    return { ok: false, message: 'La imagen debe pesar entre 1 KB y 300 KB tras el recorte. Ajusta el encuadre o elige otra.' };
  }
  const validMagic =
    (mime === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
    (mime === 'image/png' && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
    (mime === 'image/webp' && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP');
  if (!validMagic) {
    return { ok: false, message: 'El archivo no corresponde a una imagen válida.' };
  }
  if (buf.indexOf('Exif\0\0') >= 0) {
    return { ok: false, message: 'La foto incluye metadatos de ubicación. Recórtala desde Kuota para proteger tu privacidad.' };
  }
  return { ok: true, b64: m[2], mime };
}

const avatarLimiter = rateLimit({ name: 'avatar-update', windowMs: 3_600_000, max: 20, key: lookupKey });

merchantRouter.put('/avatar', avatarLimiter, async (req, res) => {
  const me = await getMerchantProfile(req);
  const parsed = parseAvatar(req.body?.image);
  if (!parsed.ok) return res.status(422).json({ error: { code: 'AVATAR_INVALID', message: parsed.message } });
  const token = crypto.randomBytes(16).toString('hex');
  await db
    .prepare(`INSERT INTO merchant_avatars (merchant_id, token, image_b64, mime_type, updated_at) VALUES (?, ?, ?, ?, utc_now_text())
              ON CONFLICT(merchant_id) DO UPDATE SET token = excluded.token, image_b64 = excluded.image_b64, mime_type = excluded.mime_type, updated_at = excluded.updated_at`)
    .run(me.id, token, parsed.b64, parsed.mime);
  await db.prepare('DELETE FROM provider_avatars WHERE provider_id IN (SELECT id FROM provider_profiles WHERE user_id = ?)').run(me.user_id ?? '');
  await audit({ actorType: 'MERCHANT', actorId: me.id, action: 'AVATAR_UPDATE', result: 'OK', ip: clientIp(req) });
  res.json({ avatar_url: avatarUrl(token) });
});

merchantRouter.delete('/avatar', async (req, res) => {
  const me = await getMerchantProfile(req);
  await db.prepare('DELETE FROM merchant_avatars WHERE merchant_id = ?').run(me.id);
  await db.prepare('DELETE FROM provider_avatars WHERE provider_id IN (SELECT id FROM provider_profiles WHERE user_id = ?)').run(me.user_id ?? '');
  await audit({ actorType: 'MERCHANT', actorId: me.id, action: 'AVATAR_REMOVE', result: 'OK', ip: clientIp(req) });
  res.json({ avatar_url: null });
});

// Rutas Kuota App v2 (montadas al final para que /sales/summary resuelva antes que /sales/:id).
merchantRouter.use(merchantV2Router);
