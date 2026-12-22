// Usuario final · "Quiero comprar" (Kuota Agentic Commerce Fase 1 · 100 % órdenes de pago 360 Pay · Modo A cero custodia).
// Guardrails obligatorios de gasto + idempotencia anti-loop IA + Red de Comercios Kuota Commerce.
import { Router, type Request, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'node:crypto';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { hashPin, pinProblem, randomId, randomToken, sha256Hex, verifyPin } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import { rateLimit } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { addHours, addMinutes, formatSoles, nowIso } from '../security/time.js';
import { createStoreOrderAndReconcile, requestOrigin } from './store.routes.js';
import { parseAvatar } from './merchant.routes.js';
import { createSignedAp2Mandate } from '../services/ap2Mandate.service.js';
import { avatarUrl } from '../security/links.js';
import { mapWithConcurrency, sendJsonWithEtag, withRedisJsonCache } from '../security/edgeCache.js';
import {
  buildPay360Instructions,
  createAgenticOrder,
  ensureDefaultDeliveryMethods,
  formatOrderRow,
  getEnrichedStoreCatalog,
  quoteStoreCart,
  transitionAgenticOrder,
  type DeliveryType
} from '../services/agenticCommerce.service.js';
import { recordLegalConsent } from './legal.routes.js';
import {
  computeOrderIntentHash,
  enforceBuyerOrderGuardrails,
  findRecentDuplicatePendingOrder,
  getBuyerSpendState,
  requireBuyerLimitsConfigured,
  type LearnedPrefItem
} from '../services/buyerGuardrails.service.js';
import { hybridSemanticCatalogSearch } from '../services/semanticSearch.service.js';
import { runBuyerShoppingAgent, transcribeBuyerVoiceAudio } from '../services/buyerAiAgent.service.js';
import { credentialFor, isMerchantAccountClosed, merchantTokenRequired, verifyIdentityToken } from '../security/auth.js';
import { studioCookieValue } from '../security/studioCookies.js';

export const buyerRouter = Router();

const buyerLimiter = rateLimit({ name: 'buyer-auth', windowMs: 60_000, max: 20 });
const walletLimiter = rateLimit({ name: 'buyer-wallet', windowMs: 60_000, max: 30 });

const normalizePhone9 = (v: unknown) => {
  const d = String(v ?? '').replace(/\D/g, '');
  const n = d.length === 11 && d.startsWith('51') ? d.slice(2) : d;
  return /^9\d{8}$/.test(n) ? n : null;
};

interface BuyerRow {
  id: string;
  user_id: string | null;
  phone: string;
  full_name: string;
  email: string | null;
  whatsapp_authorized: boolean;
  preferences_json: string;
  status: string;
  pin_hash: string;
  pin_failed_attempts: number;
  pin_locked_until: string | null;
  access_token_hash: string | null;
  token_expires_at: string | null;
  created_at: string;
}

async function requireBuyer(req: Request, res: Response): Promise<BuyerRow | null> {
  const id = headerString(req, 'x-buyer-id');
  const token = headerString(req, 'x-buyer-token');
  if (!id || !token) {
    fail(res, 401, 'BUYER_AUTH_REQUIRED', 'Inicia sesión como comprador para continuar.');
    return null;
  }
  const row = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(id)) as BuyerRow | undefined;
  const hash = sha256Hex(token);
  const ok =
    !!row?.access_token_hash &&
    row.access_token_hash.length === hash.length &&
    crypto.timingSafeEqual(Buffer.from(row.access_token_hash), Buffer.from(hash));
  const fresh = !row?.token_expires_at || new Date(row.token_expires_at) > new Date();
  if (!ok || !fresh || row.status === 'CLOSED') {
    fail(res, 401, 'BUYER_AUTH_REQUIRED', 'Tu sesión de comprador venció. Vuelve a ingresar con tu PIN.');
    return null;
  }
  const devId = headerString(req, 'x-device-id');
  if (devId) {
    const dev = (await db
      .prepare('SELECT revoked_at FROM buyer_devices WHERE buyer_id = ? AND device_id = ? LIMIT 1')
      .get(row.id, devId)) as { revoked_at: string | null } | undefined;
    if (dev?.revoked_at) {
      fail(res, 401, 'BUYER_AUTH_REQUIRED', 'Este dispositivo fue desvinculado de tu cuenta de comprador.');
      return null;
    }
  }
  return row;
}

async function ensureBuyerWalletAndSettings(buyerId: string) {
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO buyer_wallets (buyer_id, balance_cents, total_recharged_cents, total_spent_cents, updated_at)
       VALUES (?, 0, 0, 0, ?) ON CONFLICT (buyer_id) DO NOTHING`
    )
    .run(buyerId, ts);
  await db
    .prepare(
      `INSERT INTO buyer_agent_settings (buyer_id, active, max_per_order_cents, require_confirmation_over_cents, allowed_categories_json, updated_at)
       VALUES (?, TRUE, 20000, 5000, '[]', ?) ON CONFLICT (buyer_id) DO NOTHING`
    )
    .run(buyerId, ts);

  const wallet = (await db.prepare('SELECT * FROM buyer_wallets WHERE buyer_id = ?').get(buyerId)) as {
    balance_cents: number;
    total_recharged_cents: number;
    total_spent_cents: number;
  };
  const settings = (await db.prepare('SELECT * FROM buyer_agent_settings WHERE buyer_id = ?').get(buyerId)) as {
    active: boolean;
    max_per_order_cents: number;
    require_confirmation_over_cents: number;
    allowed_categories_json: string;
  };
  let allowedCategories: string[] = [];
  try {
    allowedCategories = JSON.parse(settings?.allowed_categories_json || '[]');
  } catch {
    allowedCategories = [];
  }
  return {
    wallet: {
      balance_cents: Number(wallet?.balance_cents || 0),
      total_recharged_cents: Number(wallet?.total_recharged_cents || 0),
      total_spent_cents: Number(wallet?.total_spent_cents || 0),
      model: 'PREPAID_STORE_CREDIT_NO_WITHDRAWAL',
      withdrawable: false
    },
    agent_settings: {
      active: settings ? Boolean(settings.active) : true,
      max_per_order_cents: Number(settings?.max_per_order_cents || 20000),
      require_confirmation_over_cents: Number(settings?.require_confirmation_over_cents ?? 5000),
      allowed_categories: allowedCategories
    }
  };
}

async function getBuyerBudgetSummary(buyerId: string) {
  return getBuyerSpendState(buyerId);
}

async function buyerView(b: BuyerRow) {
  let preferences: Record<string, any> = {};
  try {
    preferences = JSON.parse(b.preferences_json || '{}');
  } catch {
    preferences = {};
  }
  const { wallet, agent_settings } = await ensureBuyerWalletAndSettings(b.id);
  const budget = await getBuyerBudgetSummary(b.id);
  const av = (await db.prepare('SELECT token FROM buyer_avatars WHERE buyer_id = ?').get(b.id)) as { token: string } | undefined;
  const effectiveStatus = b.status === 'WAITLIST' ? 'ACTIVE' : b.status;

  return {
    id: b.id,
    phone: b.phone,
    full_name: b.full_name,
    email: b.email,
    avatar_url: avatarUrl(av?.token),
    whatsapp_authorized: Boolean(b.whatsapp_authorized),
    status: effectiveStatus,
    preferences,
    wallet,
    budget,
    agent_settings,
    cards: {
      balance: {
        locked: false,
        active: true,
        balance_cents: wallet.balance_cents,
        remaining_budget_cents: budget.remaining_month_cents,
        monthly_budget_cents: budget.monthly_cents,
        label: 'Presupuesto autorizado · sin custodia de dinero (pagas cada compra en tu banco vía 360 Pay)',
        model: 'AUTHORIZED_BUDGET_MODE_A_360PAY'
      },
      shopping_agent: {
        locked: false,
        active: agent_settings.active,
        label: agent_settings.active
          ? `Agente activo · tope ${formatSoles(budget.per_order_max_cents)} por compra`
          : 'Agente en pausa · actívalo para buscar y cotizar por ti'
      },
      preferences: {
        locked: false,
        active: true
      }
    },
    created_at: b.created_at
  };
}

// U1–U5 · Registro completo del comprador (ahora entra con Fase 3 activa)
buyerRouter.post('/register', buyerLimiter, async (req, res) => {
  const b = (req.body ?? {}) as Record<string, any>;
  const p9 = normalizePhone9(b.phone);
  if (!p9) return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular peruano de 9 dígitos.');
  const phone = `+51${p9}`;

  const fullName = typeof b.full_name === 'string' ? b.full_name.trim().slice(0, 100) : '';
  if (fullName.length < 2) return fail(res, 422, 'NAME_REQUIRED', 'Ingresa tu nombre para continuar.');

  const email = typeof b.email === 'string' && b.email.trim() ? b.email.trim().toLowerCase().slice(0, 120) : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return fail(res, 422, 'EMAIL_INVALID', 'Ingresa un correo electrónico válido.');
  }

  const pin = typeof b.pin === 'string' ? b.pin : '';
  const pinErr = pinProblem(pin, { phone: p9 });
  if (pinErr) return fail(res, 422, 'PIN_WEAK', pinErr);

  const existing = (await db.prepare('SELECT id FROM buyer_profiles WHERE phone = ?').get(phone)) as { id: string } | undefined;
  if (existing) {
    return fail(res, 409, 'BUYER_ALREADY_REGISTERED', 'Este celular ya está registrado como comprador. Inicia sesión con tu PIN.');
  }

  const prefs = {
    categories: Array.isArray(b.preferences?.categories) ? b.preferences.categories.map((x: unknown) => String(x).slice(0, 40)).slice(0, 12) : [],
    brands_or_tastes: typeof b.preferences?.brands_or_tastes === 'string' ? b.preferences.brands_or_tastes.trim().slice(0, 300) : '',
    restrictions: typeof b.preferences?.restrictions === 'string' ? b.preferences.restrictions.trim().slice(0, 300) : '',
    frequency: typeof b.preferences?.frequency === 'string' ? b.preferences.frequency.trim().slice(0, 60) : 'SEMANAL'
  };

  const buyerId = 'buy_' + uuidv4().substring(0, 10);
  const token = randomToken(32);
  const expiresAt = addHours(new Date(), 90 * 24).toISOString();
  const ts = nowIso();

  const existingUser = (await db.prepare('SELECT id FROM users WHERE phone = ?').get(phone)) as { id: string } | undefined;
  let userId: string | null = null;
  if (!existingUser) {
    userId = 'usr_' + uuidv4().substring(0, 10);
    await db
      .prepare(
        `INSERT INTO users (id, phone, role, status, first_name, last_name, terms_accepted_at, privacy_accepted_at)
         VALUES (?, ?, 'BUYER', 'ACTIVE', ?, '', ?, ?)`
      )
      .run(userId, phone, fullName.split(' ')[0], ts, ts);
  }

  await db
    .prepare(
      `INSERT INTO buyer_profiles (id, user_id, phone, full_name, email, whatsapp_authorized, preferences_json, status, pin_hash, access_token_hash, token_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
    )
    .run(
      buyerId,
      userId,
      phone,
      fullName,
      email,
      b.whatsapp_authorized !== false,
      JSON.stringify(prefs),
      await hashPin(pin),
      sha256Hex(token),
      expiresAt,
      ts,
      ts
    );

  await audit({ actorType: 'MERCHANT', actorId: buyerId, action: 'BUYER_REGISTERED', result: 'OK', ip: clientIp(req) });
  await recordLegalConsent({
    actorType: 'BUYER',
    actorId: buyerId,
    phone: p9,
    crossBorderAccepted: true,
    marketingOptIn: Boolean(b.marketing_opt_in),
    source: 'BUYER_REGISTER',
    ip: clientIp(req)
  }).catch(() => {});
  const deviceId = typeof b.device_id === 'string' && b.device_id.trim() ? b.device_id.trim().slice(0, 64) : 'dev_buyer_default';
  const deviceLabel = typeof b.device_label === 'string' && b.device_label.trim() ? b.device_label.trim().slice(0, 60) : 'Este dispositivo';
  await db
    .prepare(
      `INSERT INTO buyer_devices (id, buyer_id, device_id, device_label, last_ip, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (buyer_id, device_id) DO UPDATE SET last_ip = excluded.last_ip, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
    )
    .run('bdev_' + uuidv4().substring(0, 10), buyerId, deviceId, deviceLabel, clientIp(req), ts);

  // Kuota v5.9 · Si el comprador definió límites obligatorios durante el onboarding, registrarlos de inmediato
  if (b.budget && typeof b.budget === 'object') {
    const rawMonthly = Number(b.budget.monthly_cents);
    const rawPerOrder = Number(b.budget.per_order_max_cents);
    if (Number.isFinite(rawMonthly) && rawMonthly >= 1000 && Number.isFinite(rawPerOrder) && rawPerOrder >= 1000) {
      const monthlyCents = Math.max(1000, Math.min(5_000_000, Math.round(rawMonthly)));
      const perOrderCents = Math.max(1000, Math.min(monthlyCents, Math.round(rawPerOrder)));
      const rawDaily = b.budget.daily_cents !== undefined && b.budget.daily_cents !== null ? Number(b.budget.daily_cents) : null;
      const dailyCents = rawDaily !== null && Number.isFinite(rawDaily) && rawDaily >= 1000
        ? Math.max(perOrderCents, Math.min(monthlyCents, Math.round(rawDaily)))
        : null;
      await db
        .prepare(
          `INSERT INTO buyer_budgets (buyer_id, monthly_cents, per_order_max_cents, daily_cents, limits_configured_at, category_caps_json, auto_approve, learned_preferences_json, updated_at)
           VALUES (?, ?, ?, ?, ?, '{}', FALSE, '[]', ?)
           ON CONFLICT (buyer_id) DO UPDATE
           SET monthly_cents = excluded.monthly_cents,
               per_order_max_cents = excluded.per_order_max_cents,
               daily_cents = excluded.daily_cents,
               limits_configured_at = excluded.limits_configured_at,
               updated_at = excluded.updated_at`
        )
        .run(buyerId, monthlyCents, perOrderCents, dailyCents, ts, ts);
      await db
        .prepare(
          `INSERT INTO buyer_agent_settings (buyer_id, active, max_per_order_cents, require_confirmation_over_cents, allowed_categories_json, updated_at)
           VALUES (?, TRUE, ?, ?, '[]', ?)
           ON CONFLICT (buyer_id) DO UPDATE SET max_per_order_cents = excluded.max_per_order_cents, updated_at = excluded.updated_at`
        )
        .run(buyerId, perOrderCents, perOrderCents, ts);
    }
  }

  const created = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(buyerId)) as BuyerRow;

  res.status(201).json({
    buyer_id: buyerId,
    buyer_token: token,
    buyer: await buyerView(created)
  });
});

// Kuota v5.9 · Activar o abrir perfil Comprador en 1 toque desde sesión Comercio activa (mismo celular + PIN, sin repetir OTP)
buyerRouter.post('/activate-from-merchant', buyerLimiter, async (req, res) => {
  const merchantId = headerString(req, 'x-merchant-id') || studioCookieValue(req, 'merchantId') || '';
  if (!merchantId) {
    return fail(res, 401, 'MERCHANT_AUTH_REQUIRED', 'Inicia sesión en tu comercio para activar tu perfil de comprador.');
  }
  const merchant = (await db.prepare('SELECT * FROM merchant_profiles WHERE id = ?').get(merchantId)) as Record<string, any> | undefined;
  if (!merchant?.id) {
    return fail(res, 404, 'MERCHANT_NOT_FOUND', 'Comercio no encontrado. Vuelve a iniciar sesión.');
  }
  const suppliedToken = Boolean(headerString(req, 'x-merchant-token') || studioCookieValue(req, 'identityToken'));
  if ((merchantTokenRequired() || suppliedToken) && !(await verifyIdentityToken(req, String(merchant.id)))) {
    return fail(res, 401, 'MERCHANT_AUTH_REQUIRED', 'Tu sesión de comercio venció. Vuelve a iniciar sesión.');
  }
  if (await isMerchantAccountClosed(String(merchant.id))) {
    return fail(res, 403, 'ACCOUNT_CLOSED', 'Esta cuenta fue cerrada o está en proceso de eliminación.');
  }
  const userRow = merchant.user_id
    ? ((await db.prepare('SELECT id, phone, first_name, last_name FROM users WHERE id = ?').get(merchant.user_id)) as Record<string, any> | undefined)
    : undefined;
  const p9 = normalizePhone9(merchant.phone || userRow?.phone);
  if (!p9) {
    return fail(res, 422, 'PHONE_REQUIRED', 'Tu comercio aún no tiene un celular peruano de 9 dígitos registrado.');
  }
  const phone = `+51${p9}`;
  const ts = nowIso();
  const token = randomToken(32);
  const expiresAt = addHours(new Date(), 90 * 24).toISOString();
  const deviceId = typeof req.body?.device_id === 'string' && req.body.device_id.trim() ? req.body.device_id.trim().slice(0, 64) : 'dev_buyer_default';
  const deviceLabel = typeof req.body?.device_label === 'string' && req.body.device_label.trim() ? req.body.device_label.trim().slice(0, 60) : 'App Kuota (Android)';

  const existing = (await db
    .prepare("SELECT * FROM buyer_profiles WHERE phone = ? AND status <> 'CLOSED' LIMIT 1")
    .get(phone)) as BuyerRow | undefined;

  if (existing) {
    await db
      .prepare('UPDATE buyer_profiles SET access_token_hash = ?, token_expires_at = ?, updated_at = ? WHERE id = ?')
      .run(sha256Hex(token), expiresAt, ts, existing.id);
    await db
      .prepare(
        `INSERT INTO buyer_devices (id, buyer_id, device_id, device_label, last_ip, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (buyer_id, device_id) DO UPDATE SET last_ip = excluded.last_ip, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
      )
      .run('bdev_' + uuidv4().substring(0, 10), existing.id, deviceId, deviceLabel, clientIp(req), ts);
    const refreshed = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(existing.id)) as BuyerRow;
    return res.json({
      created: false,
      buyer_id: existing.id,
      buyer_token: token,
      buyer: await buyerView(refreshed)
    });
  }

  const cred = await credentialFor(String(merchant.id));
  if (!cred?.pin_hash) {
    return fail(res, 409, 'PIN_NOT_CONFIGURED', 'Configura primero tu PIN de 6 dígitos en tu cuenta de comercio.');
  }
  const fullName =
    [userRow?.first_name, userRow?.last_name].filter(Boolean).join(' ').trim() ||
    String(merchant.business_name || 'Comprador Kuota').trim().slice(0, 100);
  const buyerId = 'buy_' + uuidv4().substring(0, 10);

  await db
    .prepare(
      `INSERT INTO buyer_profiles (id, user_id, phone, full_name, email, whatsapp_authorized, preferences_json, status, pin_hash, access_token_hash, token_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, TRUE, '{"categories":[],"brands_or_tastes":"","restrictions":"","frequency":"WEEKLY"}', 'ACTIVE', ?, ?, ?, ?, ?)`
    )
    .run(buyerId, merchant.user_id ?? null, phone, fullName, merchant.billing_email ?? null, cred.pin_hash, sha256Hex(token), expiresAt, ts, ts);

  await db
    .prepare(
      `INSERT INTO buyer_devices (id, buyer_id, device_id, device_label, last_ip, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (buyer_id, device_id) DO UPDATE SET last_ip = excluded.last_ip, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
    )
    .run('bdev_' + uuidv4().substring(0, 10), buyerId, deviceId, deviceLabel, clientIp(req), ts);

  await audit({ actorType: 'MERCHANT', actorId: String(merchant.id), action: 'BUYER_ACTIVATED_FROM_MERCHANT', target: buyerId, result: 'OK', ip: clientIp(req) });
  const created = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(buyerId)) as BuyerRow;
  res.status(201).json({
    created: true,
    buyer_id: buyerId,
    buyer_token: token,
    buyer: await buyerView(created)
  });
});

// Login directo de comprador
buyerRouter.post('/login', buyerLimiter, async (req, res) => {
  const p9 = normalizePhone9(req.body?.phone);
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  if (!p9) return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular de 9 dígitos.');

  const buyer = (await db.prepare('SELECT * FROM buyer_profiles WHERE phone = ?').get(`+51${p9}`)) as BuyerRow | undefined;
  if (!buyer || buyer.status === 'CLOSED') {
    return fail(res, 404, 'BUYER_NOT_FOUND', 'No encontramos una cuenta de comprador con ese número.');
  }

  const now = new Date();
  if (buyer.pin_locked_until && new Date(buyer.pin_locked_until) > now) {
    const minutes = Math.ceil((new Date(buyer.pin_locked_until).getTime() - now.getTime()) / 60_000);
    return fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por varios intentos fallidos. Inténtalo en ${minutes} min.`, { locked_until: buyer.pin_locked_until });
  }

  if (!/^\d{6}$/.test(pin) || !(await verifyPin(pin, buyer.pin_hash))) {
    const bumped = (await db
      .prepare('UPDATE buyer_profiles SET pin_failed_attempts = pin_failed_attempts + 1 WHERE id = ? RETURNING pin_failed_attempts')
      .get(buyer.id)) as { pin_failed_attempts: number } | undefined;
    const attempts = bumped?.pin_failed_attempts ?? (buyer.pin_failed_attempts || 0) + 1;
    if (attempts >= config.pinMaxAttempts) {
      const lockedUntil = addMinutes(now, config.pinLockMinutes).toISOString();
      await db.prepare('UPDATE buyer_profiles SET pin_failed_attempts = 0, pin_locked_until = ? WHERE id = ?').run(lockedUntil, buyer.id);
      return fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por ${config.pinLockMinutes} min por varios intentos fallidos.`, { locked_until: lockedUntil });
    }
    const left = config.pinMaxAttempts - attempts;
    return fail(res, 401, 'PIN_INVALID', `PIN incorrecto. Te queda${left === 1 ? '' : 'n'} ${left} intento${left === 1 ? '' : 's'}.`, { attempts_left: left });
  }

  const token = randomToken(32);
  const expiresAt = addHours(now, 90 * 24).toISOString();
  const deviceId = typeof req.body?.device_id === 'string' && req.body.device_id.trim() ? req.body.device_id.trim().slice(0, 64) : 'dev_buyer_default';
  const deviceLabel = typeof req.body?.device_label === 'string' && req.body.device_label.trim() ? req.body.device_label.trim().slice(0, 60) : 'Este dispositivo';
  const existingDev = (await db
    .prepare('SELECT revoked_at FROM buyer_devices WHERE buyer_id = ? AND device_id = ?')
    .get(buyer.id, deviceId)) as { revoked_at: string | null } | undefined;
  if (existingDev?.revoked_at) {
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta de comprador.');
  }
  await db
    .prepare('UPDATE buyer_profiles SET access_token_hash = ?, token_expires_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(sha256Hex(token), expiresAt, nowIso(), buyer.id);
  await db
    .prepare(
      `INSERT INTO buyer_devices (id, buyer_id, device_id, device_label, last_ip, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (buyer_id, device_id) DO UPDATE SET last_ip = excluded.last_ip, last_seen_at = excluded.last_seen_at`
    )
    .run('bdev_' + uuidv4().substring(0, 10), buyer.id, deviceId, deviceLabel, clientIp(req), nowIso());

  res.status(201).json({
    role: 'BUYER',
    buyer_id: buyer.id,
    buyer_token: token,
    buyer: await buyerView(buyer)
  });
});

// U6 · Inicio del comprador (Saldo + Agente activos)
buyerRouter.get('/me', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  res.json(await buyerView(buyer));
});

// ── FASE 3 · Saldo Prepagado Kuota (Circuito cerrado, sin retiro) ─────────────

buyerRouter.post('/wallet/topup', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  if (!config.sandboxEnabled) {
    return fail(
      res,
      403,
      'WALLET_TOPUP_DISABLED_PHASE1',
      'En Fase 1 no se recarga saldo en Kuota; compra directo con órdenes de pago 360 Pay (cero custodia).'
    );
  }

  const amountCents = Math.round(Number(req.body?.amount_cents));
  if (!Number.isFinite(amountCents) || amountCents < 1000 || amountCents > 200_000) {
    return fail(res, 422, 'AMOUNT_INVALID', 'Recarga un monto entre S/ 10.00 y S/ 2,000.00.');
  }
  const method = ['CARD', 'YAPE', 'PLIN'].includes(req.body?.method) ? String(req.body.method) : 'CARD';
  const ts = nowIso();
  const txnId = randomId('bwt', 8);

  const wallet = await db.tx(async () => {
    await ensureBuyerWalletAndSettings(buyer.id);
    const updated = (await db
      .prepare(
        `UPDATE buyer_wallets
         SET balance_cents = balance_cents + ?, total_recharged_cents = total_recharged_cents + ?, updated_at = ?
         WHERE buyer_id = ?
         RETURNING balance_cents, total_recharged_cents, total_spent_cents`
      )
      .get(amountCents, amountCents, ts, buyer.id)) as { balance_cents: number; total_recharged_cents: number; total_spent_cents: number };

    await db
      .prepare(
        `INSERT INTO buyer_wallet_txns (id, buyer_id, kind, amount_cents, balance_after_cents, reference_id, description, mode, created_at)
         VALUES (?, ?, 'TOPUP', ?, ?, ?, ?, 'SIMULATED_SANDBOX', ?)`
      )
      .run(
        txnId,
        buyer.id,
        amountCents,
        Number(updated.balance_cents),
        `TOPUP-${method}`,
        `Recarga de saldo Kuota con ${method === 'CARD' ? 'tarjeta' : method}`,
        ts
      );

    return updated;
  });

  res.status(201).json({
    txn_id: txnId,
    amount_cents: amountCents,
    method,
    balance_cents: Number(wallet.balance_cents),
    total_recharged_cents: Number(wallet.total_recharged_cents),
    model: 'PREPAID_STORE_CREDIT_NO_WITHDRAWAL',
    sandbox: true
  });
});

buyerRouter.get('/wallet/txns', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const { wallet } = await ensureBuyerWalletAndSettings(buyer.id);
  const txns = await db
    .prepare('SELECT * FROM buyer_wallet_txns WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(buyer.id);
  res.json({ wallet, items: txns });
});

// ── FASE 3 · Agente de Compras del Usuario Final ──────────────────────────────

buyerRouter.put('/agent/settings', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const current = (await ensureBuyerWalletAndSettings(buyer.id)).agent_settings;
  const b = (req.body ?? {}) as Record<string, any>;

  const active = typeof b.active === 'boolean' ? b.active : current.active;
  const maxPerOrder = Number.isFinite(Number(b.max_per_order_cents))
    ? Math.max(1000, Math.min(500_000, Math.round(Number(b.max_per_order_cents))))
    : current.max_per_order_cents;
  const confirmOver = Number.isFinite(Number(b.require_confirmation_over_cents))
    ? Math.max(0, Math.min(maxPerOrder, Math.round(Number(b.require_confirmation_over_cents))))
    : Math.min(current.require_confirmation_over_cents, maxPerOrder);
  const allowedCategories = Array.isArray(b.allowed_categories)
    ? b.allowed_categories.map((c: unknown) => String(c).trim().slice(0, 40)).filter(Boolean).slice(0, 12)
    : current.allowed_categories;

  await db
    .prepare(
      `UPDATE buyer_agent_settings
       SET active = ?, max_per_order_cents = ?, require_confirmation_over_cents = ?, allowed_categories_json = ?, updated_at = ?
       WHERE buyer_id = ?`
    )
    .run(active, maxPerOrder, confirmOver, JSON.stringify(allowedCategories), nowIso(), buyer.id);

  res.json({
    active,
    max_per_order_cents: maxPerOrder,
    require_confirmation_over_cents: confirmOver,
    allowed_categories: allowedCategories
  });
});

buyerRouter.get('/agent/orders', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const items = await db
    .prepare('SELECT * FROM buyer_agent_orders WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(buyer.id);
  res.json({ items });
});

buyerRouter.post('/agent/request', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;

  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, 280) : '';
  if (prompt.length < 3) {
    return fail(res, 422, 'PROMPT_REQUIRED', 'Cuéntale a tu agente qué producto o categoría buscas (mín. 3 caracteres).');
  }
  const autoBuy = req.body?.auto_buy === true;

  const { wallet, agent_settings: settings } = await ensureBuyerWalletAndSettings(buyer.id);
  if (!settings.active) {
    return fail(res, 409, 'AGENT_PAUSED', 'Tu agente de compras está pausado. Actívalo en su configuración para continuar.');
  }

  let prefs: Record<string, any> = {};
  try { prefs = JSON.parse(buyer.preferences_json || '{}'); } catch { prefs = {}; }

  // Buscar productos en tiendas Agentic Commerce activas que aceptan agentes IA
  interface AgentCandidate {
    product_id: string;
    product_name: string;
    price_cents: number;
    is_frequent: number;
    merchant_id: string;
    store_slug: string;
    store_title: string;
    tagline: string | null;
    business_name: string | null;
    category: string | null;
  }
  const candidates = (await db
    .prepare(
      `SELECT p.id AS product_id, p.name AS product_name, p.price_cents, p.is_frequent,
              ms.merchant_id, ms.slug AS store_slug, ms.title AS store_title, ms.tagline,
              mp.business_name, mp.category
       FROM products p
       JOIN merchant_stores ms ON ms.merchant_id = p.merchant_id
       JOIN merchant_profiles mp ON mp.id = p.merchant_id
       WHERE ms.active = TRUE AND ms.accept_ai_agents = TRUE AND p.deleted_at IS NULL
       ORDER BY p.is_frequent DESC, p.price_cents ASC
       LIMIT 150`
    )
    .all()) as AgentCandidate[];

  if (!candidates.length) {
    return fail(res, 404, 'NO_AGENTIC_STORES', 'Aún no hay tiendas Agentic Commerce con catálogo disponible para tu búsqueda.');
  }

  const tokens = prompt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t: string) => t.length >= 2);
  const prefTokens = `${(prefs.categories || []).join(' ')} ${prefs.brands_or_tastes || ''}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t: string) => t.length >= 3);

  const scored = candidates.map((c) => {
    const hay = `${c.product_name} ${c.store_title} ${c.tagline || ''} ${c.category || ''}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 10;
    }
    for (const pt of prefTokens) {
      if (hay.includes(pt)) score += 2;
    }
    if (c.is_frequent) score += 1;
    const withinBudget = Number(c.price_cents) <= settings.max_per_order_cents;
    return { ...c, price_cents: Number(c.price_cents), score, withinBudget };
  });

  const withinBudgetMatches = scored.filter((s) => s.withinBudget).sort((a, b) => b.score - a.score || a.price_cents - b.price_cents);
  const best = withinBudgetMatches[0];

  if (!best) {
    return fail(
      res,
      422,
      'OVER_BUDGET',
      `Todos los productos disponibles superan tu límite por pedido de ${formatSoles(settings.max_per_order_cents)}. Ajusta tu tope en la configuración del agente.`
    );
  }

  const orderId = 'bao_' + uuidv4().substring(0, 10);
  const ts = nowIso();
  const hasBalance = wallet.balance_cents >= best.price_cents;
  const canAutoExecute =
    autoBuy && hasBalance && best.price_cents <= settings.require_confirmation_over_cents;

  const reasoning = [
    `Encontré "${best.product_name}" en ${best.store_title} por ${formatSoles(best.price_cents)}.`,
    `Respeta tu tope de ${formatSoles(settings.max_per_order_cents)} por pedido`,
    prefs.restrictions ? `y tus restricciones (${String(prefs.restrictions).slice(0, 60)}).` : 'y tus preferencias guardadas.',
    hasBalance
      ? canAutoExecute
        ? 'Como el monto está dentro de tu umbral de compra automática, completé el pago con tu saldo Kuota.'
        : 'Tienes saldo suficiente; confirma en 1 toque para completar la compra.'
      : `Tu saldo actual es ${formatSoles(wallet.balance_cents)}; recarga al menos ${formatSoles(best.price_cents - wallet.balance_cents)} para confirmar.`
  ].join(' ');

  if (canAutoExecute) {
    const result = await db.tx(async () => {
      const deb = (await db
        .prepare(
          `UPDATE buyer_wallets
           SET balance_cents = balance_cents - ?, total_spent_cents = total_spent_cents + ?, updated_at = ?
           WHERE buyer_id = ? AND balance_cents >= ?
           RETURNING balance_cents`
        )
        .get(best.price_cents, best.price_cents, ts, buyer.id, best.price_cents)) as { balance_cents: number } | undefined;

      if (!deb) return null;

      const storeOrder = await createStoreOrderAndReconcile({
        storeSlug: best.store_slug,
        merchantId: best.merchant_id,
        buyerId: buyer.id,
        buyerName: buyer.full_name,
        buyerPhone: buyer.phone,
        channel: 'BUYER_AGENT',
        paymentMethod: 'KUOTA_BALANCE',
        items: [{ product_id: best.product_id, name: best.product_name, price_cents: best.price_cents, qty: 1 }],
        autoMarkPaid: true
      });

      await db
        .prepare(
          `INSERT INTO buyer_wallet_txns (id, buyer_id, kind, amount_cents, balance_after_cents, reference_id, description, mode, created_at)
           VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, 'KUOTA_BALANCE', ?)`
        )
        .run(
          randomId('bwt', 8),
          buyer.id,
          best.price_cents,
          Number(deb.balance_cents),
          storeOrder.id,
          `Compra automática Agente · ${best.product_name} (${best.store_title})`,
          ts
        );

      await db
        .prepare(
          `INSERT INTO buyer_agent_orders
           (id, buyer_id, prompt, matched_merchant_id, matched_merchant_name, matched_store_slug, matched_product_id, matched_product_name, matched_price_cents, status, store_order_id, agent_reasoning, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAID', ?, ?, ?, ?)`
        )
        .run(
          orderId,
          buyer.id,
          prompt,
          best.merchant_id,
          best.store_title,
          best.store_slug,
          best.product_id,
          best.product_name,
          best.price_cents,
          storeOrder.id,
          reasoning,
          ts,
          ts
        );

      return { storeOrder, balanceAfter: Number(deb.balance_cents) };
    });

    if (result) {
      const saved = await db.prepare('SELECT * FROM buyer_agent_orders WHERE id = ?').get(orderId);
      return res.status(201).json({
        order: saved,
        auto_executed: true,
        store_order: result.storeOrder,
        wallet_balance_cents: result.balanceAfter
      });
    }
  }

  await db
    .prepare(
      `INSERT INTO buyer_agent_orders
       (id, buyer_id, prompt, matched_merchant_id, matched_merchant_name, matched_store_slug, matched_product_id, matched_product_name, matched_price_cents, status, agent_reasoning, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_CONFIRMATION', ?, ?)`
    )
    .run(
      orderId,
      buyer.id,
      prompt,
      best.merchant_id,
      best.store_title,
      best.store_slug,
      best.product_id,
      best.product_name,
      best.price_cents,
      reasoning,
      ts
    );

  const saved = await db.prepare('SELECT * FROM buyer_agent_orders WHERE id = ?').get(orderId);
  res.status(201).json({
    order: saved,
    auto_executed: false,
    has_enough_balance: hasBalance,
    wallet_balance_cents: wallet.balance_cents
  });
});

buyerRouter.post('/agent/orders/:id/confirm', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;

  const order = (await db
    .prepare('SELECT * FROM buyer_agent_orders WHERE id = ? AND buyer_id = ?')
    .get(req.params.id, buyer.id)) as Record<string, any> | undefined;
  if (!order) return fail(res, 404, 'AGENT_ORDER_NOT_FOUND', 'Cotización no encontrada.');
  if (order.status !== 'AWAITING_CONFIRMATION') {
    return fail(res, 409, 'ORDER_NOT_PENDING', 'Este pedido ya fue procesado o cancelado.');
  }

  const priceCents = Number(order.matched_price_cents || 0);
  const ts = nowIso();

  const out = await db.tx(async () => {
    // SEC-07: lock transaccional + relectura y transición atómica AWAITING_CONFIRMATION -> PAID (evita doble gasto concurrente).
    await db.lock(`buyer_agent_order:${order.id}`);
    const freshOrder = (await db
      .prepare('SELECT status FROM buyer_agent_orders WHERE id = ? AND buyer_id = ?')
      .get(order.id, buyer.id)) as { status: string } | undefined;
    if (!freshOrder || freshOrder.status !== 'AWAITING_CONFIRMATION') {
      return { alreadyProcessed: true as const };
    }

    await ensureBuyerWalletAndSettings(buyer.id);
    const deb = (await db
      .prepare(
        `UPDATE buyer_wallets
         SET balance_cents = balance_cents - ?, total_spent_cents = total_spent_cents + ?, updated_at = ?
         WHERE buyer_id = ? AND balance_cents >= ?
         RETURNING balance_cents`
      )
      .get(priceCents, priceCents, ts, buyer.id, priceCents)) as { balance_cents: number } | undefined;

    if (!deb) {
      return { insufficient: true as const };
    }

    const storeOrder = await createStoreOrderAndReconcile({
      storeSlug: String(order.matched_store_slug),
      merchantId: String(order.matched_merchant_id),
      buyerId: buyer.id,
      buyerName: buyer.full_name,
      buyerPhone: buyer.phone,
      channel: 'BUYER_AGENT',
      paymentMethod: 'KUOTA_BALANCE',
      items: [
        {
          product_id: String(order.matched_product_id),
          name: String(order.matched_product_name),
          price_cents: priceCents,
          qty: 1
        }
      ],
      autoMarkPaid: true
    });

    await db
      .prepare(
        `INSERT INTO buyer_wallet_txns (id, buyer_id, kind, amount_cents, balance_after_cents, reference_id, description, mode, created_at)
         VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, 'KUOTA_BALANCE', ?)`
      )
      .run(
        randomId('bwt', 8),
        buyer.id,
        priceCents,
        Number(deb.balance_cents),
        storeOrder.id,
        `Compra confirmada · ${order.matched_product_name} (${order.matched_merchant_name})`,
        ts
      );

    const upd = await db
      .prepare("UPDATE buyer_agent_orders SET status = 'PAID', store_order_id = ?, resolved_at = ? WHERE id = ? AND buyer_id = ? AND status = 'AWAITING_CONFIRMATION'")
      .run(storeOrder.id, ts, order.id, buyer.id);
    if (upd.changes !== 1) {
      throw new Error('CONCURRENT_ORDER_CONFIRM');
    }

    return { insufficient: false as const, storeOrder, balanceAfter: Number(deb.balance_cents) };
  });

  if ('alreadyProcessed' in out && out.alreadyProcessed) {
    return fail(res, 409, 'ORDER_NOT_PENDING', 'Este pedido ya fue procesado o cancelado.');
  }
  if (out.insufficient) {
    return fail(res, 409, 'INSUFFICIENT_BALANCE', `Saldo insuficiente para pagar ${formatSoles(priceCents)}. Recarga tu saldo Kuota primero.`);
  }

  const updated = await db.prepare('SELECT * FROM buyer_agent_orders WHERE id = ?').get(order.id);
  res.json({
    order: updated,
    store_order: out.storeOrder,
    boleta_number: out.storeOrder.boleta_number,
    wallet_balance_cents: out.balanceAfter
  });
});

buyerRouter.post('/agent/orders/:id/cancel', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const upd = await db
    .prepare("UPDATE buyer_agent_orders SET status = 'CANCELLED', resolved_at = ? WHERE id = ? AND buyer_id = ? AND status = 'AWAITING_CONFIRMATION'")
    .run(nowIso(), req.params.id, buyer.id);
  if (upd.changes === 0) return fail(res, 404, 'AGENT_ORDER_NOT_FOUND', 'Pedido no encontrado o ya resuelto.');
  res.json({ id: req.params.id, status: 'CANCELLED' });
});

// U7 · Mis preferencias (editables)
buyerRouter.put('/preferences', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const b = (req.body ?? {}) as Record<string, any>;
  const prefs = {
    categories: Array.isArray(b.categories) ? b.categories.map((x: unknown) => String(x).slice(0, 40)).slice(0, 12) : [],
    brands_or_tastes: typeof b.brands_or_tastes === 'string' ? b.brands_or_tastes.trim().slice(0, 300) : '',
    restrictions: typeof b.restrictions === 'string' ? b.restrictions.trim().slice(0, 300) : '',
    frequency: typeof b.frequency === 'string' ? b.frequency.trim().slice(0, 60) : 'SEMANAL'
  };
  await db
    .prepare('UPDATE buyer_profiles SET preferences_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(prefs), nowIso(), buyer.id);
  const updated = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(buyer.id)) as BuyerRow;
  res.json(await buyerView(updated));
});

// U8 · Actualizar datos básicos y WhatsApp
buyerRouter.put('/profile', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const b = (req.body ?? {}) as Record<string, any>;
  const fullName = typeof b.full_name === 'string' && b.full_name.trim().length >= 2 ? b.full_name.trim().slice(0, 100) : buyer.full_name;
  const email = typeof b.email === 'string' ? (b.email.trim().toLowerCase().slice(0, 120) || null) : buyer.email;
  const whatsappAuth = typeof b.whatsapp_authorized === 'boolean' ? b.whatsapp_authorized : buyer.whatsapp_authorized;
  await db
    .prepare('UPDATE buyer_profiles SET full_name = ?, email = ?, whatsapp_authorized = ?, updated_at = ? WHERE id = ?')
    .run(fullName, email, whatsappAuth, nowIso(), buyer.id);
  const updated = (await db.prepare('SELECT * FROM buyer_profiles WHERE id = ?').get(buyer.id)) as BuyerRow;
  res.json(await buyerView(updated));
});

// U8 · Cambiar PIN del comprador
buyerRouter.post('/pin/change', buyerLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const now = new Date();
  if (buyer.pin_locked_until && new Date(buyer.pin_locked_until) > now) {
    const minutes = Math.ceil((new Date(buyer.pin_locked_until).getTime() - now.getTime()) / 60_000);
    return fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por varios intentos fallidos. Inténtalo en ${minutes} min.`, { locked_until: buyer.pin_locked_until });
  }
  const currentPin = typeof req.body?.current_pin === 'string' ? req.body.current_pin : '';
  const newPin = typeof req.body?.new_pin === 'string' ? req.body.new_pin : '';
  if (!/^\d{6}$/.test(currentPin) || !(await verifyPin(currentPin, buyer.pin_hash))) {
    const bumped = (await db
      .prepare('UPDATE buyer_profiles SET pin_failed_attempts = pin_failed_attempts + 1 WHERE id = ? RETURNING pin_failed_attempts')
      .get(buyer.id)) as { pin_failed_attempts: number } | undefined;
    const attempts = bumped?.pin_failed_attempts ?? (buyer.pin_failed_attempts || 0) + 1;
    if (attempts >= config.pinMaxAttempts) {
      const lockedUntil = addMinutes(now, config.pinLockMinutes).toISOString();
      await db.prepare('UPDATE buyer_profiles SET pin_failed_attempts = 0, pin_locked_until = ? WHERE id = ?').run(lockedUntil, buyer.id);
      return fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por ${config.pinLockMinutes} min por varios intentos fallidos.`, { locked_until: lockedUntil });
    }
    return fail(res, 401, 'PIN_INVALID', 'Tu PIN actual no es correcto.');
  }
  const prob = pinProblem(newPin, { phone: buyer.phone.slice(-9) });
  if (prob) return fail(res, 422, 'PIN_WEAK', prob);
  if (currentPin === newPin) return fail(res, 422, 'PIN_SAME', 'El nuevo PIN debe ser distinto al actual.');

  const nextToken = randomToken(32);
  await db
    .prepare('UPDATE buyer_profiles SET pin_hash = ?, access_token_hash = ?, token_expires_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(await hashPin(newPin), sha256Hex(nextToken), addHours(now, 90 * 24).toISOString(), nowIso(), buyer.id);
  await audit({ actorType: 'MERCHANT', actorId: buyer.id, action: 'BUYER_PIN_CHANGED', result: 'OK', ip: clientIp(req) });
  res.json({ changed: true, buyer_token: nextToken });
});

// U8 · Listar y desvincular dispositivos del comprador
buyerRouter.get('/devices', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const rows = await db
    .prepare('SELECT id, device_id, device_label, last_ip, last_seen_at, revoked_at FROM buyer_devices WHERE buyer_id = ? ORDER BY last_seen_at DESC')
    .all(buyer.id);
  res.json({ data: rows });
});

buyerRouter.post('/devices/:id/revoke', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  await db
    .prepare('UPDATE buyer_devices SET revoked_at = ? WHERE id = ? AND buyer_id = ?')
    .run(nowIso(), req.params.id, buyer.id);
  res.json({ revoked: true });
});

// U8 · Cerrar sesión comprador
buyerRouter.post('/logout', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  await db.prepare('UPDATE buyer_profiles SET access_token_hash = NULL, token_expires_at = NULL WHERE id = ?').run(buyer.id);
  res.status(204).end();
});

// U8 / APK-062 · Solicitud de eliminación de cuenta comprador (Ley 29733)
buyerRouter.post('/account/delete', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const id = 'del_' + uuidv4().substring(0, 10);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : 'USER_REQUESTED';
  await db.tx(async () => {
    const ts = nowIso();
    await db
      .prepare('INSERT INTO account_deletion_requests (id, actor_type, actor_id, reason, status, requested_at) VALUES (?, \'BUYER\', ?, ?, \'REQUESTED\', ?)')
      .run(id, buyer.id, reason, ts);
    await db
      .prepare("UPDATE buyer_profiles SET status = 'CLOSED', access_token_hash = NULL, token_expires_at = NULL, updated_at = ? WHERE id = ?")
      .run(ts, buyer.id);
    // SEC-05: revocar conectores MCP, mandatos AP2 y refresh tokens OAuth del comprador al eliminar cuenta.
    await db.prepare("UPDATE buyer_mcp_connectors SET status = 'REVOKED', revoked_at = ? WHERE buyer_id = ? AND status = 'ACTIVE'").run(ts, buyer.id);
    await db.prepare("UPDATE buyer_payment_mandates SET status = 'REVOKED', revoked_at = ? WHERE buyer_id = ? AND status = 'ACTIVE'").run(ts, buyer.id);
    await db.prepare("UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE buyer_id = ? AND revoked_at IS NULL").run(ts, buyer.id).catch(() => {});
  });
  res.status(201).json({ request_id: id, status: 'REQUESTED', message: 'Tu cuenta de comprador fue cerrada y tu solicitud ARCO quedó registrada.' });
});

// ══════════════════════════════════════════════════════════════════════════════
// ACTPRD Fase 3b · Presupuesto autorizado (B1/B7), Chat + 1–3 Propuestas (B2/B3),
// Pago 360 Pay Modo A (B4), Pedidos + Valoración + Devoluciones (B5/B6),
// Aprendizaje borrable Ley 29733 (B8)
// ══════════════════════════════════════════════════════════════════════════════

// B1 / B7 · Consultar presupuesto autorizado del mes (sin custodia de dinero)
buyerRouter.get('/budget', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  res.json(await getBuyerBudgetSummary(buyer.id));
});

// B7 · Actualizar presupuesto mensual, tope por compra y topes por categoría (EXIGE PIN · ACTPRD §5)
buyerRouter.put('/budget', buyerLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const b = (req.body ?? {}) as Record<string, any>;
  const pin = typeof b.pin === 'string' ? b.pin : '';
  if (!/^\d{6}$/.test(pin) || !(await verifyPin(pin, buyer.pin_hash))) {
    return fail(res, 401, 'PIN_INVALID', 'Ingresa tu PIN de 6 dígitos para modificar tu presupuesto autorizado.');
  }

  const current = await getBuyerBudgetSummary(buyer.id);
  const monthlyCents =
    b.monthly_cents !== undefined && Number.isFinite(Number(b.monthly_cents))
      ? Math.max(1000, Math.min(5_000_000, Math.round(Number(b.monthly_cents))))
      : current.monthly_cents;
  const perOrderMaxCents =
    b.per_order_max_cents !== undefined && Number.isFinite(Number(b.per_order_max_cents))
      ? Math.max(1000, Math.min(monthlyCents, Math.round(Number(b.per_order_max_cents))))
      : Math.min(current.per_order_max_cents, monthlyCents);
  let dailyCents: number | null = current.daily_cents;
  if (b.daily_cents === null || b.daily_cents === '' || b.daily_cents === 0) {
    dailyCents = null;
  } else if (b.daily_cents !== undefined && Number.isFinite(Number(b.daily_cents))) {
    dailyCents = Math.max(perOrderMaxCents, Math.min(monthlyCents, Math.round(Number(b.daily_cents))));
  } else if (dailyCents !== null && dailyCents > monthlyCents) {
    dailyCents = monthlyCents;
  }
  const categoryCaps =
    b.category_caps && typeof b.category_caps === 'object' && !Array.isArray(b.category_caps)
      ? b.category_caps
      : current.category_caps;

  const ts = nowIso();
  await db
    .prepare(
      `UPDATE buyer_budgets
       SET monthly_cents = ?, per_order_max_cents = ?, daily_cents = ?, limits_configured_at = COALESCE(limits_configured_at, ?), category_caps_json = ?, updated_at = ?
       WHERE buyer_id = ?`
    )
    .run(monthlyCents, perOrderMaxCents, dailyCents, ts, JSON.stringify(categoryCaps), ts, buyer.id);
  await db
    .prepare('UPDATE buyer_agent_settings SET max_per_order_cents = ?, updated_at = ? WHERE buyer_id = ?')
    .run(perOrderMaxCents, ts, buyer.id);

  await audit({
    actorType: 'MERCHANT',
    actorId: buyer.id,
    action: 'BUYER_BUDGET_UPDATED',
    result: 'OK',
    ip: clientIp(req),
    details: { monthly_cents: monthlyCents, per_order_max_cents: perOrderMaxCents, daily_cents: dailyCents }
  });
  res.json(await getBuyerBudgetSummary(buyer.id));
});

// Kuota v5.9 / v5.23 · Red de Comercios Kuota Commerce (concurrencia acotada anti-N+1 + caché Edge/Redis 30s + ETag 304)
buyerRouter.get('/network/stores', async (req, res) => {
  const origin = requestOrigin(req);
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
  const district = typeof req.query.district === 'string' ? req.query.district.trim().toLowerCase() : '';
  const onlyPay360 = req.query.only_pay360 === '1' || req.query.only_pay360 === 'true';

  const cacheKey = `kuota:pub:net:${sha256Hex(`${origin}|${q}|${category}|${district}|${onlyPay360}`).slice(0, 16)}`;
  const { data: payload } = await withRedisJsonCache(cacheKey, 30, async () => {
    const rows = (await db
      .prepare(
        `SELECT ms.merchant_id, ms.slug, ms.title, ms.tagline, ms.logo_url, ms.theme_color,
                ms.schedule_text, ms.agents_mode, ms.agent_max_order_cents,
                mp.category, mp.zone, mp.district, mp.ruc_verified, mp.pay360_business_id
         FROM merchant_stores ms
         JOIN merchant_profiles mp ON mp.id = ms.merchant_id
         WHERE (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))
           AND COALESCE(ms.agents_mode, CASE WHEN ms.accept_ai_agents THEN 'ALL' ELSE 'NONE' END) IN ('ALL', 'KUOTA_ONLY')
         ORDER BY mp.ruc_verified DESC, ms.updated_at DESC
         LIMIT 80`
      )
      .all()) as Array<Record<string, any>>;

    const categoriesSet = new Set<string>();
    const districtsSet = new Set<string>();
    for (const r of rows) {
      if (r.category) categoriesSet.add(String(r.category));
      if (r.district) districtsSet.add(String(r.district));
      else if (r.zone) districtsSet.add(String(r.zone));
    }

    const preFiltered = rows.filter((r) => {
      if (onlyPay360 && r.ruc_verified !== true) return false;
      if (category && !String(r.category || '').toLowerCase().includes(category)) return false;
      if (district && !`${r.zone || ''} ${r.district || ''}`.toLowerCase().includes(district)) return false;
      return true;
    });

    const qTokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const hydrated = await mapWithConcurrency(preFiltered.slice(0, 50), 8, async (st) => {
      const [catalog, allMethods] = await Promise.all([
        getEnrichedStoreCatalog(String(st.merchant_id), { onlyVisible: true, forAgent: true }),
        ensureDefaultDeliveryMethods(String(st.merchant_id))
      ]);
      const inStock = catalog.filter((p) => p.available_stock === null || p.available_stock > 0);

      let matchedProducts = inStock;
      if (qTokens.length > 0) {
        const storeHay = `${st.title || ''} ${st.tagline || ''} ${st.category || ''} ${st.zone || ''} ${st.district || ''}`.toLowerCase();
        const storeMatches = qTokens.every((tok) => storeHay.includes(tok));
        const prodMatches = inStock.filter((p) => {
          const pHay = `${p.name} ${p.description || ''} ${p.category || ''} ${(p.tags || []).join(' ')}`.toLowerCase();
          return qTokens.every((tok) => pHay.includes(tok));
        });
        if (!storeMatches && prodMatches.length === 0) return null;
        if (prodMatches.length > 0) {
          const matchedIds = new Set(prodMatches.map((p) => p.product_id));
          matchedProducts = [...prodMatches, ...inStock.filter((p) => !matchedIds.has(p.product_id))];
        }
      }

      const methods = allMethods.filter((m) => m.active);
      const minPriceCents = inStock.length ? Math.min(...inStock.map((p) => p.price_cents)) : null;
      return {
        merchant_id: String(st.merchant_id),
        slug: String(st.slug),
        title: String(st.title),
        tagline: st.tagline ? String(st.tagline) : '',
        logo_url: st.logo_url ? String(st.logo_url) : null,
        theme_color: st.theme_color ? String(st.theme_color) : '#1A3BB0',
        category: st.category ? String(st.category) : 'General',
        zone: st.zone ? String(st.zone) : null,
        district: st.district ? String(st.district) : null,
        schedule_text: st.schedule_text ? String(st.schedule_text) : null,
        ruc_verified: Boolean(st.ruc_verified),
        pay360_ready: Boolean(st.ruc_verified),
        is_demo: String(st.slug || '').toLowerCase().startsWith('demo-') || /\bdemo\b/i.test(String(st.title || '')),
        agents_mode: String(st.agents_mode || 'ALL'),
        agent_max_order_cents: Number(st.agent_max_order_cents || 200000),
        product_count: inStock.length,
        min_price_cents: minPriceCents,
        delivery_types: methods.map((m) => ({
          type: m.type,
          label: m.label,
          fee_cents: m.fee_cents,
          eta_text: m.eta_text
        })),
        featured_products: matchedProducts.slice(0, 6).map((p) => ({
          product_id: p.product_id,
          name: p.name,
          price_cents: p.price_cents,
          photo_url: p.photos[0] ?? null,
          description: p.description ?? '',
          available_stock: p.available_stock,
          category: p.category
        })),
        storefront_url: `${origin}/t/${st.slug}`,
        ucp_url: `${origin}/api/v1/ucp/stores/${st.slug}`
      };
    });

    const enriched = hydrated
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .slice(0, 40)
      .sort((a, b) => {
        if (Boolean(a.is_demo) !== Boolean(b.is_demo)) return a.is_demo ? 1 : -1;
        if (Boolean(a.ruc_verified) !== Boolean(b.ruc_verified)) return a.ruc_verified ? -1 : 1;
        return 0;
      });

    return {
      payment_rail: 'PAY360_COUPON',
      total: enriched.length,
      categories: Array.from(categoriesSet).sort(),
      districts: Array.from(districtsSet).sort(),
      stores: enriched
    };
  });

  sendJsonWithEtag(req, res, payload, { maxAgeSec: 15, sMaxAgeSec: 30, swrSec: 120 });
});

// Kuota v5.16 / v5.23 · Catálogo completo in-app de un comercio (caché Edge/Redis 30s + ETag 304)
buyerRouter.get('/network/stores/:slug', async (req, res) => {
  const origin = requestOrigin(req);
  const slug = String(req.params.slug || '').trim().toLowerCase();
  if (!slug) return fail(res, 404, 'STORE_NOT_FOUND', 'Comercio no encontrado.');

  const { data: payload } = await withRedisJsonCache(
    `kuota:pub:netstore:${slug}:${sha256Hex(origin).slice(0, 8)}`,
    30,
    async () => {
      const st = (await db
        .prepare(
          `SELECT ms.merchant_id, ms.slug, ms.title, ms.tagline, ms.logo_url, ms.theme_color,
                  ms.schedule_text, ms.return_policy_text, ms.return_window_days,
                  ms.agents_mode, ms.agent_max_order_cents,
                  mp.category, mp.zone, mp.district, mp.ruc_verified
           FROM merchant_stores ms
           JOIN merchant_profiles mp ON mp.id = ms.merchant_id
           WHERE lower(ms.slug) = ?
             AND (ms.status = 'LIVE' OR (ms.active = TRUE AND ms.status <> 'PAUSED'))
           LIMIT 1`
        )
        .get(slug)) as Record<string, any> | undefined;

      if (!st) return null;

      const [catalog, allMethods] = await Promise.all([
        getEnrichedStoreCatalog(String(st.merchant_id), { onlyVisible: true, forAgent: true }),
        ensureDefaultDeliveryMethods(String(st.merchant_id))
      ]);
      const inStock = catalog.filter((p) => p.available_stock === null || p.available_stock > 0);
      const methods = allMethods.filter((m) => m.active);
      const prodCategories = Array.from(new Set(inStock.map((p) => p.category).filter(Boolean)));
      const minPriceCents = inStock.length ? Math.min(...inStock.map((p) => p.price_cents)) : null;

      return {
        store: {
          merchant_id: String(st.merchant_id),
          slug: String(st.slug),
          title: String(st.title),
          tagline: st.tagline ? String(st.tagline) : '',
          logo_url: st.logo_url ? String(st.logo_url) : null,
          theme_color: st.theme_color ? String(st.theme_color) : '#1A3BB0',
          category: st.category ? String(st.category) : 'General',
          zone: st.zone ? String(st.zone) : null,
          district: st.district ? String(st.district) : null,
          schedule_text: st.schedule_text ? String(st.schedule_text) : null,
          return_policy_text: st.return_policy_text ? String(st.return_policy_text) : null,
          return_window_days: Number(st.return_window_days || 7),
          ruc_verified: Boolean(st.ruc_verified),
          pay360_ready: Boolean(st.ruc_verified),
          is_demo: String(st.slug || '').toLowerCase().startsWith('demo-') || /\bdemo\b/i.test(String(st.title || '')),
          agents_mode: String(st.agents_mode || 'ALL'),
          agent_max_order_cents: Number(st.agent_max_order_cents || 200000),
          product_count: inStock.length,
          min_price_cents: minPriceCents,
          delivery_types: methods.map((m) => ({
            type: m.type,
            label: m.label,
            fee_cents: m.fee_cents,
            eta_text: m.eta_text
          })),
          featured_products: inStock.slice(0, 6).map((p) => ({
            product_id: p.product_id,
            name: p.name,
            price_cents: p.price_cents,
            photo_url: p.photos[0] ?? null,
            available_stock: p.available_stock,
            category: p.category
          })),
          storefront_url: `${origin}/t/${st.slug}`,
          ucp_url: `${origin}/api/v1/ucp/stores/${st.slug}`
        },
        categories: prodCategories,
        products: inStock.map((p) => ({
          product_id: p.product_id,
          name: p.name,
          price_cents: p.price_cents,
          compare_at_price_cents: p.compare_at_price_cents ?? null,
          description: p.description || '',
          category: p.category || 'General',
          photo_url: p.photos[0] ?? null,
          photos: p.photos || [],
          available_stock: p.available_stock,
          tags: p.tags || []
        }))
      };
    }
  );

  if (!payload) return fail(res, 404, 'STORE_NOT_FOUND', 'Este comercio no está disponible en este momento.');
  sendJsonWithEtag(req, res, payload, { maxAgeSec: 15, sMaxAgeSec: 30, swrSec: 120 });
});

// B2 · Historial de chat + propuestas recientes con el Agente de compras
buyerRouter.get('/agent/messages', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const messages = (await db
    .prepare('SELECT * FROM buyer_agent_messages WHERE buyer_id = ? ORDER BY created_at ASC LIMIT 80')
    .all(buyer.id)) as Array<Record<string, any>>;
  const proposals = (await db
    .prepare('SELECT * FROM buyer_agent_proposals WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 30')
    .all(buyer.id)) as Array<Record<string, any>>;

  res.json({
    messages,
    proposals: proposals.map((p) => ({
      ...p,
      items: (() => {
        try { return JSON.parse(String(p.items_json || '[]')); } catch { return []; }
      })()
    }))
  });
});

// B2 + B3 · Enviar pedido o mensaje conversacional al Agente IA de compras (texto o voz) -> razonamiento LLM multi-turno + propuestas verificadas 360 Pay
buyerRouter.post('/agent/messages', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;

  const gate = await requireBuyerLimitsConfigured(buyer.id);
  if (!gate.ok) return fail(res, gate.status, gate.code, gate.message);

  const text =
    typeof req.body?.body === 'string'
      ? req.body.body.trim().slice(0, 400)
      : typeof req.body?.prompt === 'string'
        ? req.body.prompt.trim().slice(0, 400)
        : '';
  const channel: 'APP' | 'VOICE' | 'WHATSAPP' = ['APP', 'VOICE', 'WHATSAPP'].includes(req.body?.channel)
    ? req.body.channel
    : 'APP';
  const district = typeof req.body?.district === 'string' ? req.body.district.trim().slice(0, 80) : '';
  const preferredStoreSlug =
    typeof req.body?.store_slug === 'string' ? req.body.store_slug.trim().toLowerCase() : '';
  if (text.length < 2) return fail(res, 422, 'MESSAGE_REQUIRED', 'Cuéntame qué necesitas comprar.');

  const result = await runBuyerShoppingAgent({
    buyer,
    budget: gate.state,
    text,
    channel,
    district,
    preferredStoreSlug
  });

  res.status(201).json(result);
});

// Kuota v5.17 · Nota de voz en vivo o subida de archivo de audio para el Agente IA de compras (transcripción multimodal + ejecución conversacional)
buyerRouter.post('/agent/voice', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;

  const gate = await requireBuyerLimitsConfigured(buyer.id);
  if (!gate.ok) return fail(res, gate.status, gate.code, gate.message);

  const transcribed = await transcribeBuyerVoiceAudio({
    audioBase64: req.body?.audio_base64,
    declaredMime: req.body?.mime_type,
    testTranscriptHint: req.body?.transcript_hint
  });
  if (!transcribed.ok) {
    return fail(res, transcribed.status, transcribed.code, transcribed.message);
  }

  const district = typeof req.body?.district === 'string' ? req.body.district.trim().slice(0, 80) : '';
  const preferredStoreSlug =
    typeof req.body?.store_slug === 'string' ? req.body.store_slug.trim().toLowerCase() : '';

  const agentResult = await runBuyerShoppingAgent({
    buyer,
    budget: gate.state,
    text: transcribed.transcript,
    channel: 'VOICE',
    district,
    preferredStoreSlug
  });

  res.status(201).json({
    ...agentResult,
    transcript: transcribed.transcript,
    transcription_provider: transcribed.provider,
    audio_mime_type: transcribed.mime_type,
    audio_bytes: transcribed.bytes
  });
});

// B3 -> B4 · El comprador elige una propuesta -> crea pedido real y cupón 360 Pay (Modo A: «Apruébalo en tu banco»)
buyerRouter.post('/proposals/:id/choose', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;

  const prop = (await db
    .prepare('SELECT * FROM buyer_agent_proposals WHERE id = ? AND buyer_id = ?')
    .get(req.params.id, buyer.id)) as Record<string, any> | undefined;
  if (!prop) return fail(res, 404, 'PROPOSAL_NOT_FOUND', 'Propuesta no encontrada.');
  if (prop.status !== 'PROPOSED') return fail(res, 409, 'PROPOSAL_ALREADY_RESOLVED', 'Esta propuesta ya fue procesada.');
  if (new Date(String(prop.expires_at)) < new Date()) {
    await db.prepare("UPDATE buyer_agent_proposals SET status = 'EXPIRED' WHERE id = ?").run(prop.id);
    return fail(res, 410, 'PROPOSAL_EXPIRED', 'Esta propuesta venció. Pide al agente una nueva cotización.');
  }

  const deliveryAddress = typeof req.body?.delivery_address === 'string' ? req.body.delivery_address.trim().slice(0, 200) : null;
  const deliveryDistrict = typeof req.body?.delivery_district === 'string' ? req.body.delivery_district.trim().slice(0, 80) : null;
  const items = JSON.parse(String(prop.items_json || '[]'));

  // Idempotencia automática (5 min) + Guardrail obligatorio de límites (incluye órdenes PENDING_PAYMENT abiertas)
  const orderIntentHash = computeOrderIntentHash({
    buyerId: buyer.id,
    storeSlug: String(prop.store_slug),
    items,
    deliveryType: String(prop.delivery_type || 'LOCAL'),
    deliveryDistrict
  });
  const dup = await findRecentDuplicatePendingOrder(buyer.id, orderIntentHash);
  if (dup) {
    await db.prepare("UPDATE buyer_agent_proposals SET status = 'CHOSEN', order_id = ? WHERE id = ?").run(dup.order.id, prop.id);
    return res.status(200).json({
      idempotent_replayed: true,
      order: dup.order,
      payment: dup.payment,
      mode: 'MODE_A_APPROVE_IN_BANK',
      sandbox: config.sandboxEnabled
    });
  }

  const guard = await enforceBuyerOrderGuardrails({
    buyerId: buyer.id,
    merchantId: String(prop.merchant_id),
    amountCents: Number(prop.total_cents)
  });
  if (!guard.ok) return fail(res, guard.status, guard.code, guard.message);

  const created = await createAgenticOrder({
    slug: String(prop.store_slug),
    items,
    buyerId: buyer.id,
    buyerName: buyer.full_name,
    buyerPhone: buyer.phone,
    channel: 'KUOTA_AGENT',
    paymentMethod: 'PAY360_COUPON',
    deliveryType: (prop.delivery_type || 'LOCAL') as DeliveryType,
    deliveryAddress,
    deliveryDistrict,
    agentId: 'kuota_shopping_agent',
    agentName: 'Agente de Compras Kuota',
    orderIntentHash,
    autoMarkPaid: false
  });
  if (!created.ok) return fail(res, created.status, created.code, created.message);

  await db.prepare("UPDATE buyer_agent_proposals SET status = 'CHOSEN', order_id = ? WHERE id = ?").run(created.order.id, prop.id);
  await db
    .prepare("UPDATE buyer_agent_proposals SET status = 'DISMISSED' WHERE group_id = ? AND id <> ? AND status = 'PROPOSED'")
    .run(prop.group_id, prop.id);

  await db
    .prepare('INSERT INTO buyer_agent_messages (id, buyer_id, sender, channel, body, proposal_group_id, created_at) VALUES (?, ?, \'AGENT\', \'APP\', ?, ?, ?)')
    .run(
      randomId('bm', 8),
      buyer.id,
      `¡Pedido ${created.order.id} creado en ${prop.store_name}! Código 360 Pay: ${created.payment?.payment_code} por ${formatSoles(created.order.total_cents)}. Págalo en tu banco o Yape antes del vencimiento.`,
      prop.group_id,
      nowIso()
    );

  res.status(201).json({
    order: created.order,
    payment: created.payment,
    mode: 'MODE_A_APPROVE_IN_BANK',
    sandbox: config.sandboxEnabled
  });
});

// B3.5 · Pedido directo en 1 toque desde el catálogo de la Red de Comercios (sin salir al chat) con cupón 360 Pay y guardrails duros
buyerRouter.post('/orders/direct', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const gate = await requireBuyerLimitsConfigured(buyer.id);
  if (!gate.ok) return fail(res, gate.status, gate.code, gate.message);

  const b = (req.body ?? {}) as Record<string, any>;
  const storeSlug = typeof b.store_slug === 'string' ? b.store_slug.trim().toLowerCase() : '';
  if (!storeSlug) return fail(res, 422, 'STORE_SLUG_REQUIRED', 'Selecciona un comercio válido.');
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (rawItems.length === 0) return fail(res, 422, 'ITEMS_REQUIRED', 'Selecciona al menos un producto para continuar.');

  const deliveryType = (['PICKUP', 'LOCAL', 'PROVINCE'].includes(String(b.delivery_type || '').toUpperCase())
    ? String(b.delivery_type).toUpperCase()
    : undefined) as DeliveryType | undefined;
  const deliveryAddress = typeof b.delivery_address === 'string' && b.delivery_address.trim() ? b.delivery_address.trim().slice(0, 180) : null;
  const deliveryDistrict = typeof b.delivery_district === 'string' && b.delivery_district.trim() ? b.delivery_district.trim().slice(0, 80) : null;

  const q = await quoteStoreCart({
    slug: storeSlug,
    items: rawItems.map((it: any) => ({
      product_id: String(it?.product_id || ''),
      qty: Math.max(1, Math.min(20, Math.round(Number(it?.qty || 1)))),
      ...(typeof it?.variant === 'string' && it.variant.trim() ? { variant: it.variant.trim().slice(0, 60) } : {})
    })),
    deliveryType,
    district: deliveryDistrict || undefined,
    agentType: 'KUOTA',
    agentId: 'kuota_buyer_app'
  });
  if (!q.ok) return fail(res, q.status, q.code, q.message);

  const origin = requestOrigin(req);
  const orderIntentHash = computeOrderIntentHash({
    buyerId: buyer.id,
    storeSlug: q.quote.store_slug,
    items: q.quote.items,
    deliveryType: q.quote.delivery_type,
    deliveryDistrict
  });

  const existingDup = await findRecentDuplicatePendingOrder(buyer.id, orderIntentHash);
  if (existingDup) {
    return res.status(200).json({
      order: existingDup.order,
      payment: existingDup.payment,
      checkout_url: `${origin}/pay/order/${existingDup.order.id}`,
      deduplicated: true,
      idempotent_replayed: true,
      mode: 'MODE_A_APPROVE_IN_BANK',
      sandbox: config.sandboxEnabled
    });
  }

  const guard = await enforceBuyerOrderGuardrails({
    buyerId: buyer.id,
    merchantId: String(q.quote.merchant_id),
    amountCents: Number(q.quote.total_cents)
  });
  if (!guard.ok) return fail(res, guard.status, guard.code, guard.message);

  const created = await createAgenticOrder({
    slug: q.quote.store_slug,
    items: q.quote.items,
    buyerId: buyer.id,
    buyerName: buyer.full_name,
    buyerPhone: buyer.phone,
    channel: 'KUOTA_AGENT',
    paymentMethod: 'PAY360_COUPON',
    deliveryType: q.quote.delivery_type,
    deliveryAddress,
    deliveryDistrict,
    agentId: 'kuota_buyer_app',
    agentName: 'App Kuota Comprador',
    quoteId: q.quote.quote_id,
    orderIntentHash,
    autoMarkPaid: false
  });
  if (!created.ok) return fail(res, created.status, created.code, created.message);

  res.status(201).json({
    order: created.order,
    payment: created.payment,
    checkout_url: `${origin}/pay/order/${created.order.id}`,
    mode: 'MODE_A_APPROVE_IN_BANK',
    sandbox: config.sandboxEnabled
  });
});

// B5 / B6 · Pedidos del comprador con estado en vivo, cupón 360 Pay, código de entrega y boleta
buyerRouter.get('/orders', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const rows = (await db
    .prepare(
      `SELECT o.*, ms.title AS store_name, ms.return_window_days,
              op.payment_code, op.qr_payload, op.status AS payment_status, op.expires_at AS payment_expires_at, op.paid_at AS payment_paid_at, op.mode AS payment_mode
       FROM store_orders o
       LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
       LEFT JOIN order_payments op ON op.order_id = o.id
       WHERE o.buyer_id = ?
       ORDER BY o.created_at DESC LIMIT 50`
    )
    .all(buyer.id)) as Array<Record<string, any>>;

  const refunds = (await db.prepare('SELECT * FROM order_refunds WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 40').all(buyer.id)) as Array<Record<string, any>>;
  const refByOrder = new Map(refunds.map((r) => [String(r.order_id), r]));

  res.json({
    items: rows.map((r) => {
      const formatted = formatOrderRow(r);
      const isPaid = ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED', 'REFUNDED'].includes(String(r.status));
      return {
        ...formatted,
        store_name: r.store_name || r.store_slug,
        return_window_days: Number(r.return_window_days || 7),
        delivery_code: isPaid ? formatted.delivery_code : null,
        payment: r.payment_code
          ? {
              payment_code: r.payment_code,
              qr_payload: r.qr_payload,
              status: r.payment_status,
              expires_at: r.payment_expires_at,
              paid_at: r.payment_paid_at,
              mode: r.payment_mode,
              instructions: buildPay360Instructions(String(r.payment_code), Number(r.total_cents), String(r.payment_expires_at), String(r.store_name || r.store_slug))
            }
          : null,
        refund: refByOrder.get(String(r.id)) ?? null
      };
    })
  });
});

buyerRouter.post('/orders/:id/confirm-delivery', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const r = await transitionAgenticOrder(req.params.id, 'deliver', { buyerId: buyer.id, byBuyer: true });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

buyerRouter.post('/orders/:id/cancel', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const r = await transitionAgenticOrder(req.params.id, 'cancel', { buyerId: buyer.id, reason: 'Cancelado por comprador antes del pago' });
  if (!r.ok) return fail(res, r.status, r.code, r.message);
  res.json(r.order);
});

// B6 -> B8 · Valorar un pedido entregado: el agente guarda lo aprendido en learned_preferences_json
buyerRouter.post('/orders/:id/rate', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const rating = Math.round(Number(req.body?.rating || 0));
  const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 240) : '';
  if (rating < 1 || rating > 5) return fail(res, 422, 'RATING_INVALID', 'Califica del 1 al 5.');

  const ord = (await db
    .prepare(
      `SELECT o.*, ms.title AS store_name
       FROM store_orders o
       LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
       WHERE o.id = ? AND o.buyer_id = ?`
    )
    .get(req.params.id, buyer.id)) as Record<string, any> | undefined;
  if (!ord) return fail(res, 404, 'ORDER_NOT_FOUND', 'Pedido no encontrado.');

  const ts = nowIso();
  await db
    .prepare('UPDATE store_orders SET rating = ?, rating_comment = ?, rated_at = ? WHERE id = ?')
    .run(rating, comment || null, ts, ord.id);

  // Actualizar aprendizaje del agente (editable y borrable en B8 · Ley 29733)
  const budget = await getBuyerBudgetSummary(buyer.id);
  const storeName = String(ord.store_name || ord.store_slug);
  const learned: LearnedPrefItem[] = budget.learned_preferences.filter((lp) => lp.merchant_id !== ord.merchant_id);
  const newItem: LearnedPrefItem = {
    id: randomId('lp', 6),
    kind: rating >= 4 ? 'FAVORITE_STORE' : rating <= 2 ? 'VETOED_STORE' : 'PREFERENCE',
    label:
      rating >= 4
        ? `Comercio recomendado: ${storeName} (${rating}★${comment ? ` · ${comment}` : ''})`
        : rating <= 2
          ? `Evitar comercio: ${storeName} (${rating}★${comment ? ` · ${comment}` : ''})`
          : `Experiencia regular en ${storeName} (${rating}★)`,
    merchant_id: String(ord.merchant_id),
    rating,
    created_at: ts
  };
  learned.unshift(newItem);
  await db
    .prepare('UPDATE buyer_budgets SET learned_preferences_json = ?, updated_at = ? WHERE buyer_id = ?')
    .run(JSON.stringify(learned.slice(0, 40)), ts, buyer.id);

  res.json({ rated: true, rating, learned_item: newItem, learned_preferences: learned.slice(0, 40) });
});

// B6 · Solicitar devolución con motivo y foto (dentro del plazo de la política del comercio)
buyerRouter.post('/orders/:id/refunds', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const ord = (await db
    .prepare(
      `SELECT o.*, ms.return_window_days
       FROM store_orders o
       LEFT JOIN merchant_stores ms ON ms.merchant_id = o.merchant_id
       WHERE o.id = ? AND o.buyer_id = ?`
    )
    .get(req.params.id, buyer.id)) as Record<string, any> | undefined;
  if (!ord) return fail(res, 404, 'ORDER_NOT_FOUND', 'Pedido no encontrado.');
  if (!['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'FULFILLED'].includes(String(ord.status))) {
    return fail(res, 409, 'ORDER_NOT_PAID', 'Un pedido sin pagar se cancela directamente sin necesidad de devolución.');
  }

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
  const evidencePhotoUrl = typeof req.body?.evidence_photo_url === 'string' ? req.body.evidence_photo_url.trim().slice(0, 400) || null : null;
  if (reason.length < 4) return fail(res, 422, 'REASON_REQUIRED', 'Describe el motivo de tu devolución.');

  const refId = randomId('ref', 8);
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO order_refunds (id, order_id, merchant_id, buyer_id, amount_cents, reason, evidence_photo_url, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'REQUESTED', ?)`
    )
    .run(refId, ord.id, ord.merchant_id, buyer.id, Number(ord.total_cents), reason, evidencePhotoUrl, ts);

  await db
    .prepare(
      `INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at)
       VALUES (?, ?, 'STORE_REFUND', ?, ?, ?, ?)`
    )
    .run(randomId('ntf', 8), ord.merchant_id, `Solicitud de devolución · ${formatSoles(Number(ord.total_cents))}`, `Pedido ${ord.id}: ${reason}`, ord.id, ts);

  res.status(201).json({
    id: refId,
    order_id: ord.id,
    amount_cents: Number(ord.total_cents),
    reason,
    evidence_photo_url: evidencePhotoUrl,
    status: 'REQUESTED',
    created_at: ts
  });
});

// B8 · Ver y borrar lo que el agente aprendió (Ley 29733)
buyerRouter.get('/learned-preferences', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const budget = await getBuyerBudgetSummary(buyer.id);
  res.json({ items: budget.learned_preferences });
});

buyerRouter.delete('/learned-preferences/:itemId', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const budget = await getBuyerBudgetSummary(buyer.id);
  const next = budget.learned_preferences.filter((i) => i.id !== req.params.itemId);
  await db
    .prepare('UPDATE buyer_budgets SET learned_preferences_json = ?, updated_at = ? WHERE buyer_id = ?')
    .run(JSON.stringify(next), nowIso(), buyer.id);
  res.json({ deleted: true, items: next });
});

buyerRouter.delete('/learned-preferences', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  await db
    .prepare("UPDATE buyer_budgets SET learned_preferences_json = '[]', updated_at = ? WHERE buyer_id = ?")
    .run(nowIso(), buyer.id);
  res.json({ cleared: true, items: [] });
});

// Foto de perfil del Comprador (recorte circular estilo Telegram · JPG/PNG/WebP hasta 300 KB)
const buyerAvatarLimiter = rateLimit({ name: 'buyer-avatar', windowMs: 3_600_000, max: 20 });

buyerRouter.put('/avatar', buyerAvatarLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const parsed = parseAvatar(req.body?.image);
  if (!parsed.ok) return fail(res, 422, 'AVATAR_INVALID', parsed.message);
  const token = crypto.randomBytes(16).toString('hex');
  await db
    .prepare(
      `INSERT INTO buyer_avatars (buyer_id, token, image_b64, mime_type, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (buyer_id) DO UPDATE
       SET token = EXCLUDED.token, image_b64 = EXCLUDED.image_b64, mime_type = EXCLUDED.mime_type, updated_at = EXCLUDED.updated_at`
    )
    .run(buyer.id, token, parsed.b64, parsed.mime, nowIso());
  res.json({ avatar_url: avatarUrl(token) });
});

buyerRouter.delete('/avatar', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  await db.prepare('DELETE FROM buyer_avatars WHERE buyer_id = ?').run(buyer.id);
  res.json({ avatar_url: null });
});

// ── Kuota v5.0 · Conector BYO-Agent MCP (Claude / ChatGPT / Grok) ────────────
buyerRouter.get('/mcp-connectors', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const rows = (await db
    .prepare(
      `SELECT id, client_name, token_prefix, scopes_json, status, last_used_at, created_at, revoked_at
       FROM buyer_mcp_connectors
       WHERE buyer_id = ?
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(buyer.id)) as Array<Record<string, any>>;

  const origin = requestOrigin(req);
  const mcpUrl = `${origin}/api/v1/mcp`;
  const mcpBuyerOauthUrl = `${origin}/mcp/buyer`;
  res.json({
    mcp_server_url: mcpUrl,
    mcp_buyer_oauth_url: mcpBuyerOauthUrl,
    ucp_manifest_url: `${origin}/.well-known/ucp`,
    setup_guides: {
      claude: `Personalizar → Conectores → Añadir conector personalizado → pega ${mcpBuyerOauthUrl} (inicia sesión con tu PIN) o tu enlace directo /mcp/c/<token>`,
      chatgpt: `Configuración → Aplicaciones y conectores (MCP) → Nuevo servidor remoto HTTP → URL: ${mcpBuyerOauthUrl}`,
      grok: `Herramientas MCP remotas → pega tu enlace directo ${origin}/mcp/c/<tu_token_kbm>`
    },
    connectors: rows.map((r) => ({
      id: r.id,
      client_name: r.client_name,
      token_prefix: r.token_prefix,
      scopes: JSON.parse(String(r.scopes_json || '[]')),
      status: r.status,
      last_used_at: r.last_used_at ?? null,
      created_at: r.created_at,
      revoked_at: r.revoked_at ?? null
    }))
  });
});

buyerRouter.post('/mcp-connectors', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const gate = await requireBuyerLimitsConfigured(buyer.id);
  if (!gate.ok) return fail(res, gate.status, gate.code, gate.message);
  const pin = String(req.body?.pin || '').trim();
  if (!/^\d{6}$/.test(pin) || !(await verifyPin(pin, buyer.pin_hash))) {
    return fail(res, 401, 'PIN_INVALID', 'Ingresa tu PIN de comprador para emitir un conector MCP.');
  }
  const clientName = typeof req.body?.client_name === 'string' && req.body.client_name.trim().length >= 2
    ? req.body.client_name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40)
    : 'Claude / ChatGPT MCP';

  const id = randomId('bmcp', 8);
  const rawToken = `kbm_${randomToken(24)}`;
  const hash = sha256Hex(rawToken);
  const prefix = `${rawToken.slice(0, 10)}...`;
  const ts = nowIso();
  const scopes = ['discover', 'quote', 'checkout', 'mandate_pay'];

  await db
    .prepare(
      `INSERT INTO buyer_mcp_connectors (id, buyer_id, client_name, token_hash, token_prefix, scopes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`
    )
    .run(id, buyer.id, clientName, hash, prefix, JSON.stringify(scopes), ts);

  await audit({
    actorType: 'PAYER',
    actorId: buyer.id,
    action: 'BUYER_MCP_CONNECTOR_CREATED',
    target: id,
    result: 'OK',
    ip: clientIp(req),
    details: { client_name: clientName }
  });

  const origin = requestOrigin(req);
  const directConnectorUrl = `${origin}/mcp/c/${rawToken}`;
  res.status(201).json({
    connector: { id, client_name: clientName, token_prefix: prefix, scopes, status: 'ACTIVE', created_at: ts },
    token: rawToken,
    mcp_server_url: `${origin}/api/v1/mcp`,
    mcp_buyer_oauth_url: `${origin}/mcp/buyer`,
    mcp_direct_url: directConnectorUrl,
    header: 'Authorization: Bearer ' + rawToken,
    note: 'Pega mcp_direct_url directamente en Claude.ai o ChatGPT (sin cabeceras), o usa mcp_buyer_oauth_url con login OAuth 2.1.'
  });
});

buyerRouter.delete('/mcp-connectors/:id', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const ts = nowIso();
  const upd = await db
    .prepare("UPDATE buyer_mcp_connectors SET status = 'REVOKED', revoked_at = ? WHERE id = ? AND buyer_id = ? AND status = 'ACTIVE'")
    .run(ts, req.params.id, buyer.id);
  if (upd.changes === 0) return fail(res, 404, 'CONNECTOR_NOT_FOUND', 'Conector MCP no encontrado o ya revocado.');
  await db
    .prepare('UPDATE mcp_oauth_refresh_tokens SET revoked_at = ? WHERE buyer_connector_id = ? AND revoked_at IS NULL')
    .run(ts, req.params.id);
  await audit({
    actorType: 'PAYER',
    actorId: buyer.id,
    action: 'BUYER_MCP_CONNECTOR_REVOKED',
    target: String(req.params.id),
    result: 'OK',
    ip: clientIp(req)
  });
  res.json({ id: req.params.id, status: 'REVOKED', revoked_at: ts });
});

// ── Kuota v5.0 · Mandatos Delegados AP2 firmados criptográficamente ─────────
buyerRouter.get('/mandates', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const rows = (await db
    .prepare('SELECT * FROM buyer_payment_mandates WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 30')
    .all(buyer.id)) as Array<Record<string, any>>;

  res.json({
    protocol: 'ap2/2026-01',
    items: rows.map((r) => ({
      id: r.id,
      label: r.label,
      connector_id: r.connector_id ?? null,
      max_per_order_cents: Number(r.max_per_order_cents),
      monthly_limit_cents: Number(r.monthly_limit_cents),
      spent_this_month_cents: Number(r.spent_this_month_cents || 0),
      remaining_monthly_cents: Math.max(0, Number(r.monthly_limit_cents) - Number(r.spent_this_month_cents || 0)),
      allowed_categories: JSON.parse(String(r.allowed_categories_json || '[]')),
      allowed_merchants: JSON.parse(String(r.allowed_merchants_json || '[]')),
      payment_rail: r.payment_rail,
      signature_fingerprint: String(r.signature_hmac || '').slice(0, 16),
      status: r.status,
      expires_at: r.expires_at,
      last_used_at: r.last_used_at ?? null,
      created_at: r.created_at,
      revoked_at: r.revoked_at ?? null
    }))
  });
});

buyerRouter.post('/mandates', walletLimiter, async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const gate = await requireBuyerLimitsConfigured(buyer.id);
  if (!gate.ok) return fail(res, gate.status, gate.code, gate.message);
  const pin = String(req.body?.pin || '').trim();
  if (!/^\d{6}$/.test(pin) || !(await verifyPin(pin, buyer.pin_hash))) {
    return fail(res, 401, 'PIN_INVALID', 'Confirma con tu PIN de comprador para firmar un mandato delegado AP2.');
  }
  const b = (req.body ?? {}) as Record<string, any>;
  const label = typeof b.label === 'string' && b.label.trim().length >= 2 ? b.label.trim() : 'Compras diarias con mi Agente IA';
  const maxPerOrderCents = Number(b.max_per_order_cents || 15000);
  const monthlyLimitCents = Number(b.monthly_limit_cents || 60000);
  const connectorId = typeof b.connector_id === 'string' && b.connector_id.trim() ? b.connector_id.trim() : null;
  if (connectorId) {
    const conn = await db
      .prepare("SELECT id FROM buyer_mcp_connectors WHERE id = ? AND buyer_id = ? AND status = 'ACTIVE'")
      .get(connectorId, buyer.id);
    if (!conn) return fail(res, 404, 'CONNECTOR_NOT_FOUND', 'Conector MCP no encontrado o revocado.');
  }

  const mandate = await createSignedAp2Mandate({
    buyerId: buyer.id,
    connectorId,
    label,
    maxPerOrderCents,
    monthlyLimitCents,
    allowedCategories: Array.isArray(b.allowed_categories) ? b.allowed_categories : [],
    allowedMerchants: Array.isArray(b.allowed_merchants) ? b.allowed_merchants : [],
    paymentRail: b.payment_rail === 'KUOTA_BALANCE' && config.sandboxEnabled ? 'KUOTA_BALANCE' : 'PAY360_COUPON',
    validDays: Number(b.valid_days || 90)
  });

  await audit({
    actorType: 'PAYER',
    actorId: buyer.id,
    action: 'AP2_MANDATE_CREATED',
    target: mandate.id,
    result: 'OK',
    ip: clientIp(req),
    details: { max_per_order_cents: mandate.max_per_order_cents, monthly_limit_cents: mandate.monthly_limit_cents }
  });

  res.status(201).json({ mandate });
});

buyerRouter.post('/mandates/:id/revoke', async (req, res) => {
  const buyer = await requireBuyer(req, res);
  if (!buyer) return;
  const ts = nowIso();
  const upd = await db
    .prepare("UPDATE buyer_payment_mandates SET status = 'REVOKED', revoked_at = ? WHERE id = ? AND buyer_id = ? AND status = 'ACTIVE'")
    .run(ts, req.params.id, buyer.id);
  if (upd.changes === 0) return fail(res, 404, 'MANDATE_NOT_FOUND', 'Mandato AP2 no encontrado o ya revocado.');
  await audit({
    actorType: 'PAYER',
    actorId: buyer.id,
    action: 'AP2_MANDATE_REVOKED',
    target: String(req.params.id),
    result: 'OK',
    ip: clientIp(req)
  });
  res.json({ id: req.params.id, status: 'REVOKED', revoked_at: ts });
});
