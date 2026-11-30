import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import crypto from 'node:crypto';
import { config } from '../security/config.js';
import { sunatService } from '../services/sunat.service.js';
import { PLANS, planOf, withIgv } from '../security/pricing.js';
import { RUC_IN_REVIEW, RUC_NOT_YOURS, rucOwnership } from '../security/rucOwnership.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { audit } from '../security/audit.js';
import { EXPENSE_CATEGORIES, parseExpense } from '../services/cashbook.js';
import { isRucChecksumValid } from '../services/ruc.js';
import { limaRangeToUtc } from '../services/salesReport.js';
import { MAX_NAME_LENGTH, MAX_PRICE_CENTS, MAX_PRODUCTS, MAX_CSV_CHARS, parseCatalogCsv } from '../services/productCatalog.js';
import { computeScore } from '../services/scoring.service.js';
import { rateLimit } from '../security/guards.js';
import { clientIp } from '../security/http.js';
import { avatarUrl } from '../security/links.js';
import { getNotificationState, notificationFeed, markSeen, parsePreferences, savePreferences, unreadCount } from './notifications.js';

export const merchantRouter = Router();


// Planes de suscripción (Basic / Pro). El cobro de la suscripción se activa cuando haya banco real.
const planView = (id: unknown) => {
  const current = planOf(id);
  return {
    current: current.id,
    billing: 'PENDIENTE_BANCO',
    plans: Object.values(PLANS).map((p) => ({ ...p, price_with_igv_cents: withIgv(p.price_cents) }))
  };
};

merchantRouter.get('/plan', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  res.json(planView(merchant.plan));
});

merchantRouter.post('/plan', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const wanted = req.body?.plan;
  if (wanted !== 'BASIC' && wanted !== 'PRO') {
    return res.status(422).json({ error: { code: 'PLAN_INVALID', message: 'Elige el plan Basic o Pro.' } });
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
  if (!isRucChecksumValid(ruc)) return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'Este RUC no es válido. Revisa que lo hayas escrito bien.' } });
  const r = await sunatService.buscarPorRuc(ruc);
  if (!r.success || !r.data) {
    return res.status(404).json({ error: { code: 'RUC_NOT_FOUND', message: r.error || 'No pudimos validar ese RUC en SUNAT. Revisa que esté activo y sea el tuyo.' } });
  }
  if (r.data.estado_contribuyente !== 'ACTIVO') {
    return res.status(422).json({ error: { code: 'RUC_NOT_ACTIVE', message: 'Este RUC no figura como ACTIVO en SUNAT. Regulariza tu situación y vuelve a intentar.' } });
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
  if (!isRucChecksumValid(ruc)) return res.status(422).json({ error: { code: 'RUC_INVALID', message: 'Este RUC no es válido. Revisa que lo hayas escrito bien.' } });
  const r = await sunatService.buscarPorRuc(ruc);
  if (!r.success || !r.data) {
    return res.status(404).json({ error: { code: 'RUC_NOT_FOUND', message: r.error || 'No pudimos validar ese RUC en SUNAT.' } });
  }
  if (r.data.estado_contribuyente !== 'ACTIVO') {
    return res.status(422).json({ error: { code: 'RUC_NOT_ACTIVE', message: 'Este RUC no figura como ACTIVO en SUNAT. Regulariza tu situación y vuelve a intentar.' } });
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
  res.json({ ruc_verified: true, ruc_masked: maskRuc(ruc), business_name: r.data.razon_social });
});

// Paywall de Kuota Payments: aceptar activa vender. En pruebas no se cobra la suscripción (ver /plan).
merchantRouter.post('/sales/activate', async (req, res) => {
  const m = (await getMerchantProfile(req)) as Record<string, any>;
  if (m.ruc_verified !== true) {
    return res.status(409).json({ error: { code: 'RUC_REQUIRED', message: 'Agrega tu RUC para poder vender.' } });
  }
  const wanted = req.body?.plan === 'PRO' ? 'PRO' : 'BASIC';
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
  const cred = (await db.prepare('SELECT pin_hash FROM merchant_credentials WHERE merchant_id = ?').get(m.id)) as { pin_hash: string } | undefined;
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
    await db.prepare(
      "INSERT INTO provider_profiles (id, ruc, legal_name, whatsapp, category, seniority_range, kyc_status, fee_bps, pin_hash, access_token_hash) VALUES (?, ?, ?, ?, ?, ?, 'IN_REVIEW', ?, ?, ?)"
    ).run(providerId, m.ruc, m.business_name ?? 'Mi empresa', phone, m.category ?? 'OTHER', m.seniority_range ?? '1Y_3Y', config.feeBps, cred.pin_hash, tokenHash);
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
      target: Number(level?.promote_after_on_time ?? 3) || 3,
      down_payment_pct: downPaymentPct,
      next_level: nextLevelRow ? (line?.level || 1) + 1 : null,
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

merchantRouter.get('/notifications/feed', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  res.json({ items: await notificationFeed(merchant.id) });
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
  const nextLevel = (await db.prepare('SELECT * FROM credit_levels WHERE level = ?').get((line?.level || 1) + 1)) as any;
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
    next_level: nextLevel
      ? {
          level: nextLevel.level,
          name: nextLevel.name,
          limit_cents: nextLevel.max_line_cents,
          promote_after_on_time: Number(level?.promote_after_on_time ?? 0) || null
        }
      : null
  });
});

// PRD 03: CRUD de Productos
const productCount = async (merchantId: string) =>
  Number(((await db.prepare('SELECT count(*) AS n FROM products WHERE merchant_id = ? AND deleted_at IS NULL').get(merchantId)) as any).n);
const limitError = (res: any) =>
  res.status(409).json({ error: { code: 'PRODUCT_LIMIT_REACHED', message: `Tu catálogo admite hasta ${MAX_PRODUCTS} productos.` } });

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
  const { name, price_cents, is_frequent } = req.body ?? {};

  if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > MAX_NAME_LENGTH) {
    return res.status(422).json({ error: { code: 'PRODUCT_NAME_REQUIRED', message: 'Escribe el nombre del producto.' } });
  }
  if (!Number.isInteger(price_cents) || price_cents <= 0 || price_cents > MAX_PRICE_CENTS) {
    return res.status(422).json({ error: { code: 'PRODUCT_PRICE_INVALID', message: 'Ingresa un precio mayor a S/ 0.' } });
  }
  if ((await productCount(merchant.id)) >= MAX_PRODUCTS) return limitError(res);

  const id = 'prod_' + uuidv4().substring(0, 10);
  await db.prepare(`
    INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, sort_order)
    VALUES (?, ?, ?, ?, ?, (SELECT coalesce(max(sort_order), 0) + 1 FROM products WHERE merchant_id = ?))
  `).run(id, merchant.id, name.trim(), price_cents, is_frequent ? 1 : 0, merchant.id);

  res.status(201).json({ id, name: name.trim(), price_cents, is_frequent: !!is_frequent });
});

// Editar: solo cambia lo que se envía; el servidor valida igual que en el alta.
merchantRouter.patch('/products/:id', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { name, price_cents, is_frequent } = req.body ?? {};
  const sets: string[] = [];
  const params: any[] = [];
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > MAX_NAME_LENGTH) {
      return res.status(422).json({ error: { code: 'PRODUCT_NAME_REQUIRED', message: 'Escribe el nombre del producto.' } });
    }
    sets.push('name = ?');
    params.push(name.trim());
  }
  if (price_cents !== undefined) {
    if (!Number.isInteger(price_cents) || price_cents <= 0 || price_cents > MAX_PRICE_CENTS) {
      return res.status(422).json({ error: { code: 'PRODUCT_PRICE_INVALID', message: 'Ingresa un precio mayor a S/ 0.' } });
    }
    sets.push('price_cents = ?');
    params.push(price_cents);
  }
  if (is_frequent !== undefined) {
    sets.push('is_frequent = ?');
    params.push(is_frequent ? 1 : 0);
  }
  if (!sets.length) return res.status(422).json({ error: { code: 'NOTHING_TO_UPDATE', message: 'No hay cambios que guardar.' } });
  const done = await db.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL`).run(...params, req.params.id, merchant.id);
  if (!done.changes) return res.status(404).json({ error: { code: 'PRODUCT_NOT_FOUND', message: 'No encontramos ese producto.' } });
  res.json(await db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id));
});

merchantRouter.delete('/products/:id', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const done = await db.prepare('UPDATE products SET deleted_at = utc_now_text() WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL').run(req.params.id, merchant.id);
  if (!done.changes) return res.status(404).json({ error: { code: 'PRODUCT_NOT_FOUND', message: 'No encontramos ese producto.' } });
  res.status(204).end();
});

// Importación masiva: el cliente solo manda el texto; el servidor valida y decide qué entra.
merchantRouter.post('/products/import', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const csv = req.body?.csv;
  if (typeof csv !== 'string' || !csv.trim()) {
    return res.status(422).json({ error: { code: 'CSV_REQUIRED', message: 'Elige un archivo con tus productos.' } });
  }
  if (csv.length > MAX_CSV_CHARS) {
    return res.status(413).json({ error: { code: 'CSV_TOO_LARGE', message: 'El archivo es demasiado grande. Divídelo en partes.' } });
  }
  const parsed = parseCatalogCsv(csv);
  const rows = (await db.prepare('SELECT name FROM products WHERE merchant_id = ? AND deleted_at IS NULL').all(merchant.id)) as any[];
  const existing = new Set(rows.map((r) => String(r.name).trim().toLowerCase()));
  const room = Math.max(0, MAX_PRODUCTS - rows.length);
  const toInsert: typeof parsed.products = [];
  const skipped = [...parsed.skipped];
  for (const p of parsed.products) {
    if (existing.has(p.name.toLowerCase())) skipped.push({ line: 0, reason: `«${p.name}» ya está en tu catálogo.` });
    else if (toInsert.length >= room) skipped.push({ line: 0, reason: `«${p.name}»: tu catálogo admite hasta ${MAX_PRODUCTS} productos.` });
    else toInsert.push(p);
  }
  await db.transaction(async () => {
    for (const p of toInsert) {
      await db.prepare(`
        INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, sort_order)
        VALUES (?, ?, ?, ?, 0, (SELECT coalesce(max(sort_order), 0) + 1 FROM products WHERE merchant_id = ?))
      `).run('prod_' + uuidv4().substring(0, 10), merchant.id, p.name, p.price_cents, merchant.id);
    }
  })();
  res.status(toInsert.length ? 201 : 200).json({ imported: toInsert.length, skipped, total: rows.length + toInsert.length, limit: MAX_PRODUCTS });
});

// PRD 06: Ventas de mi negocio
merchantRouter.get('/sales/summary', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const verified = await db.prepare(`
    SELECT count(*) as count, coalesce(sum(amount_cents), 0) as total_cents
    FROM sales WHERE merchant_id = ? AND verified = 1
  `).get(merchant.id) as any;

  const declared = await db.prepare(`
    SELECT count(*) as count, coalesce(sum(amount_cents), 0) as total_cents
    FROM sales WHERE merchant_id = ? AND verified = 0
  `).get(merchant.id) as any;

  const totalCents = (verified.total_cents || 0) + (declared.total_cents || 0);

  // Salud del listener: en los últimos 7 días, ¿llegaron avisos del celular (client_id lo pone solo la ingesta)
  // o solo ventas anotadas a mano? Si hay ventas a mano y ningún aviso, es probable que Android haya apagado el servicio.
  const since = new Date(Date.now() - 7 * 24 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  const recent = await db.prepare(`
    SELECT
      count(*) FILTER (WHERE client_id IS NOT NULL) AS listener_count,
      count(*) FILTER (WHERE client_id IS NULL AND source = 'MANUAL') AS manual_count,
      max(created_at) FILTER (WHERE client_id IS NOT NULL) AS last_listener_at
    FROM sales WHERE merchant_id = ? AND created_at >= ?
  `).get(merchant.id, since) as any;
  const lastListener = recent?.last_listener_at ? new Date(String(recent.last_listener_at).replace(' ', 'T') + 'Z').toISOString() : null;

  res.json({
    total_revenue_cents: totalCents,
    verified: {
      count: verified.count || 0,
      total_cents: verified.total_cents || 0,
      label: 'Comprobadas (cobros por link)'
    },
    declared: {
      count: declared.count || 0,
      total_cents: declared.total_cents || 0,
      label: 'Declaradas (manual y avisos del celular)'
    },
    recent: {
      window_days: 7,
      listener_count: Number(recent?.listener_count ?? 0),
      manual_count: Number(recent?.manual_count ?? 0),
      last_listener_at: lastListener
    }
  });
});


/** Inicio del mes calendario en Lima (UTC-5, sin horario de verano) expresado en el texto UTC de la base. */
function limaMonthStartUtc(now = new Date()): { start: string; label: string } {
  const lima = new Date(now.getTime() - 5 * 3_600_000);
  const y = lima.getUTCFullYear();
  const m = lima.getUTCMonth();
  const startUtc = new Date(Date.UTC(y, m, 1, 5, 0, 0));
  return { start: startUtc.toISOString().slice(0, 19).replace('T', ' '), label: `${y}-${String(m + 1).padStart(2, '0')}` };
}

/** Balance del mes (hora de Lima) por canal. Solo suma lo registrado: nada estimado. */
merchantRouter.get('/sales/monthly', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { start, label } = limaMonthStartUtc();
  const rows = (await db
    .prepare(
      `SELECT source, verified, count(*) AS n, coalesce(sum(amount_cents), 0) AS total
       FROM sales WHERE merchant_id = ? AND occurred_at >= ? GROUP BY source, verified`
    )
    .all(merchant.id, start)) as Array<{ source: string; verified: number; n: number | string; total: number | string }>;
  const channel = (sources: string[]) => {
    const mine = rows.filter((r) => sources.includes(r.source));
    const sum = (v: number) => mine.filter((r) => Number(r.verified) === v).reduce((a, r) => ({ count: a.count + Number(r.n), total_cents: a.total_cents + Number(r.total) }), { count: 0, total_cents: 0 });
    return { verified: sum(1), declared: sum(0) };
  };
  res.json({
    month: label,
    payment_link: channel(['PAYMENT_LINK']),
    wallet: channel(['YAPE', 'PLIN']),
    manual: channel(['MANUAL', 'OCR'])
  });
});

/** Reporte por rango (días de Lima): totales, ticket promedio, comprobado vs declarado y detalle por día. */
merchantRouter.get('/sales/report', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const range = limaRangeToUtc(req.query.from, req.query.to);
  if ('error' in range) return res.status(422).json({ error: { code: 'REPORT_RANGE_INVALID', message: range.error } });
  const rows = (await db
    .prepare(
      `SELECT to_char(occurred_at::timestamp - interval '5 hours', 'YYYY-MM-DD') AS day, verified, count(*) AS n, coalesce(sum(amount_cents), 0) AS total
       FROM sales WHERE merchant_id = ? AND occurred_at >= ? AND occurred_at < ?
       GROUP BY 1, verified ORDER BY 1`
    )
    .all(merchant.id, range.start, range.end)) as Array<{ day: string; verified: number; n: number | string; total: number | string }>;
  const empty = () => ({ count: 0, total_cents: 0 });
  const verified = empty();
  const declared = empty();
  const byDay = new Map<string, { day: string; count: number; total_cents: number }>();
  for (const r of rows) {
    const bucket = Number(r.verified) === 1 ? verified : declared;
    bucket.count += Number(r.n);
    bucket.total_cents += Number(r.total);
    const d = byDay.get(r.day) ?? { day: r.day, count: 0, total_cents: 0 };
    d.count += Number(r.n);
    d.total_cents += Number(r.total);
    byDay.set(r.day, d);
  }
  const count = verified.count + declared.count;
  const total = verified.total_cents + declared.total_cents;
  res.json({
    from: range.from,
    to: range.to,
    count,
    total_cents: total,
    avg_ticket_cents: count ? Math.round(total / count) : 0,
    verified,
    declared,
    by_day: [...byDay.values()]
  });
});

// ── Cuaderno digital: egresos declarados. Solo para el balance del comerciante; no entran al score. ──
merchantRouter.post('/expenses', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const parsed = parseExpense(req.body);
  if (!parsed.ok) return res.status(422).json({ error: { code: parsed.code, message: parsed.message } });
  const v = parsed.value;
  const id = 'exp_' + uuidv4().substring(0, 10);
  await db.prepare(`
    INSERT INTO expenses (id, merchant_id, amount_cents, category, concept, occurred_at)
    VALUES (?, ?, ?, ?, ?, coalesce(?, utc_now_text()))
  `).run(id, merchant.id, v.amount_cents, v.category, v.concept, v.occurred_at);
  res.status(201).json({ id, amount_cents: v.amount_cents, category: v.category, concept: v.concept });
});

merchantRouter.delete('/expenses/:id', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const done = await db.prepare('UPDATE expenses SET deleted_at = utc_now_text() WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL').run(req.params.id, merchant.id);
  if (!done.changes) return res.status(404).json({ error: { code: 'EXPENSE_NOT_FOUND', message: 'No encontramos ese gasto.' } });
  res.status(204).end();
});

/** Balance del cuaderno por rango (días de Lima): ingresos − egresos, por categoría y por día. Vale para el cierre del día (from = to = hoy) y el resumen semanal. */
merchantRouter.get('/cashbook', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const range = limaRangeToUtc(req.query.from, req.query.to);
  if ('error' in range) return res.status(422).json({ error: { code: 'REPORT_RANGE_INVALID', message: range.error } });
  const DAY = "to_char(occurred_at::timestamp - interval '5 hours', 'YYYY-MM-DD')";
  const [incomeRows, expenseRows, list] = await Promise.all([
    db.prepare(`SELECT ${DAY} AS day, verified, count(*) AS n, coalesce(sum(amount_cents), 0) AS total FROM sales WHERE merchant_id = ? AND occurred_at >= ? AND occurred_at < ? GROUP BY 1, verified`).all(merchant.id, range.start, range.end),
    db.prepare(`SELECT ${DAY} AS day, category, count(*) AS n, coalesce(sum(amount_cents), 0) AS total FROM expenses WHERE merchant_id = ? AND deleted_at IS NULL AND occurred_at >= ? AND occurred_at < ? GROUP BY 1, category`).all(merchant.id, range.start, range.end),
    db.prepare(`SELECT id, amount_cents, category, concept, occurred_at FROM expenses WHERE merchant_id = ? AND deleted_at IS NULL AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at DESC LIMIT 50`).all(merchant.id, range.start, range.end)
  ]) as [any[], any[], any[]];

  const days = new Map<string, { day: string; income_cents: number; expenses_cents: number }>();
  const day = (d: string) => days.get(d) ?? days.set(d, { day: d, income_cents: 0, expenses_cents: 0 }).get(d)!;
  let incomeVerified = 0;
  let incomeDeclared = 0;
  for (const r of incomeRows) {
    const t = Number(r.total);
    if (Number(r.verified) === 1) incomeVerified += t; else incomeDeclared += t;
    day(r.day).income_cents += t;
  }
  const byCategory = new Map<string, { category: string; label: string; total_cents: number; count: number }>();
  let expensesTotal = 0;
  for (const r of expenseRows) {
    const t = Number(r.total);
    expensesTotal += t;
    day(r.day).expenses_cents += t;
    const c = byCategory.get(r.category) ?? { category: r.category, label: (EXPENSE_CATEGORIES as Record<string, string>)[r.category] ?? r.category, total_cents: 0, count: 0 };
    c.total_cents += t;
    c.count += Number(r.n);
    byCategory.set(r.category, c);
  }
  const income = incomeVerified + incomeDeclared;
  res.json({
    from: range.from,
    to: range.to,
    income_cents: income,
    income_verified_cents: incomeVerified,
    income_declared_cents: incomeDeclared,
    expenses_cents: expensesTotal,
    net_cents: income - expensesTotal,
    by_category: [...byCategory.values()].sort((a, b) => b.total_cents - a.total_cents),
    by_day: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    expenses: list.map((e) => ({ id: e.id, amount_cents: Number(e.amount_cents), category: e.category, concept: e.concept, occurred_at: e.occurred_at })),
    categories: Object.entries(EXPENSE_CATEGORIES).map(([key, label]) => ({ key, label }))
  });
});

/** Las ventas declaradas suman poco y con tope: 20 avisos por día. Evita inflar el score con avisos repetidos. */
const DECLARED_POINTS = 2;
const DECLARED_DAILY_CAP = 20;
async function declaredPointsFor(merchantId: string): Promise<number> {
  const row = (await db
    .prepare("SELECT COUNT(*) AS n FROM score_events WHERE merchant_id = ? AND type = 'DECLARED_SALE' AND created_at >= to_char((now() AT TIME ZONE 'UTC') - interval '24 hours', 'YYYY-MM-DD HH24:MI:SS')")
    .get(merchantId)) as { n: number | string } | undefined;
  return Number(row?.n ?? 0) >= DECLARED_DAILY_CAP ? 0 : DECLARED_POINTS;
}

merchantRouter.get('/sales', async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const { source, q } = req.query;

  let query = 'SELECT * FROM sales WHERE merchant_id = ?';
  const params: any[] = [merchant.id];

  if (source === 'VERIFIED') {
    query += ' AND verified = 1';
  } else if (source === 'DECLARED') {
    query += ' AND verified = 0';
  }

  if (typeof q === 'string' && q.trim()) {
    // Sin NUL (Postgres lo rechaza) y con %, _ y ! literales: el texto buscado no actúa como comodín.
    const needle = q.split(String.fromCharCode(0)).join("").slice(0, 80).replace(/[!%_]/g, (c) => "!" + c);
    query += " AND (concept ILIKE ? ESCAPE '!' OR operation_ref ILIKE ? ESCAPE '!')";
    params.push(`%${needle}%`, `%${needle}%`);
  }

  query += ' ORDER BY occurred_at DESC LIMIT 50';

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

  // Una venta escrita a mano es declarada: suma poco y con tope diario.
  const points = verified ? 5 : await declaredPointsFor(merchant.id);
  if (points > 0) {
    await db.prepare(`
      INSERT INTO score_events (id, merchant_id, type, points, ref_id)
      VALUES (?, ?, ?, ?, ?)
    `).run('sev_' + uuidv4().substring(0, 10), merchant.id, verified ? 'VERIFIED_SALE' : 'DECLARED_SALE', points, id);
    await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(points, merchant.id);
  }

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
// La app la recorta y la reduce (JPEG 256×256, sin los datos de ubicación de la cámara) antes de enviarla; aquí se
// vuelve a comprobar todo porque el servidor no puede fiarse del cliente.
const AVATAR_MAX_BYTES = 120_000;

export function parseAvatar(input: unknown): { ok: true; b64: string } | { ok: false; message: string } {
  const m = typeof input === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(input) : null;
  if (!m) return { ok: false, message: 'Envía la foto como imagen JPEG.' };
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 500 || buf.length > AVATAR_MAX_BYTES) return { ok: false, message: 'La foto es muy grande o muy pequeña. Elige otra.' };
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    return { ok: false, message: 'El archivo no es una foto JPEG válida.' };
  }
  if (buf.indexOf('Exif\0\0') >= 0) return { ok: false, message: 'La foto trae datos de ubicación de la cámara. Elígela de nuevo desde la app para quitarlos.' };
  return { ok: true, b64: m[1] };
}

const avatarLimiter = rateLimit({ name: 'avatar-update', windowMs: 3_600_000, max: 10, key: lookupKey });

merchantRouter.put('/avatar', avatarLimiter, async (req, res) => {
  const me = await getMerchantProfile(req);
  const parsed = parseAvatar(req.body?.image);
  if (!parsed.ok) return res.status(422).json({ error: { code: 'AVATAR_INVALID', message: parsed.message } });
  const token = crypto.randomBytes(16).toString('hex');
  await db
    .prepare(`INSERT INTO merchant_avatars (merchant_id, token, image_b64, updated_at) VALUES (?, ?, ?, utc_now_text())
              ON CONFLICT(merchant_id) DO UPDATE SET token = excluded.token, image_b64 = excluded.image_b64, updated_at = excluded.updated_at`)
    .run(me.id, token, parsed.b64);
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

// ── Ingesta del listener de Yape/Plin ───────────────────────────────────────────────────────────
// El teléfono manda lotes de avisos ya leídos. Cada aviso trae un client_id estable: reenviarlo (reintento, cola
// offline, Android repitiendo la notificación) no duplica la venta. Son ventas DECLARADAS: una notificación la puede
// fabricar cualquier app, así que nunca se marca como verificada; solo el webhook de pago verifica.
const ingestLimiter = rateLimit({ name: 'sales-ingest', windowMs: 3_600_000, max: 600, key: lookupKey });
const INGEST_MAX_BATCH = 50;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,90}$/;
const DUPLICATE_WINDOW_SECONDS = 90;

type IngestStatus = { client_id: string; status: 'CREATED' | 'DUPLICATE' | 'REJECTED'; sale_id?: string | null; reason?: string };

merchantRouter.post('/sales/ingest', ingestLimiter, async (req, res) => {
  const merchant = await getMerchantProfile(req);
  const events = Array.isArray(req.body?.events) ? req.body.events : null;
  if (!events || events.length === 0 || events.length > INGEST_MAX_BATCH) {
    return res.status(422).json({ error: { code: 'EVENTS_INVALID', message: `Envía entre 1 y ${INGEST_MAX_BATCH} avisos.` } });
  }
  const results: IngestStatus[] = [];
  let created = 0;
  for (const ev of events) {
    const clientId = typeof ev?.client_id === 'string' ? ev.client_id : '';
    if (!CLIENT_ID_RE.test(clientId)) {
      results.push({ client_id: clientId.slice(0, 90), status: 'REJECTED', reason: 'CLIENT_ID_INVALID' });
      continue;
    }
    const source = ev.source === 'YAPE' || ev.source === 'PLIN' ? ev.source : null;
    const amount = Number(ev.amount_cents);
    if (!source) { results.push({ client_id: clientId, status: 'REJECTED', reason: 'SOURCE_INVALID' }); continue; }
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000_000) {
      results.push({ client_id: clientId, status: 'REJECTED', reason: 'AMOUNT_INVALID' });
      continue;
    }
    const payer = typeof ev.payer_name === 'string' && ev.payer_name.trim() ? ev.payer_name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) : null;
    const opRef = typeof ev.operation_ref === 'string' && ev.operation_ref.trim() ? ev.operation_ref.trim().slice(0, 40) : null;
    // La hora del teléfono sirve para ordenar la venta, pero no se le cree de más: ni futuro ni más de 7 días atrás.
    const nowMs = Date.now();
    const parsed = typeof ev.device_ts === 'string' ? Date.parse(ev.device_ts) : NaN;
    const okTs = Number.isFinite(parsed) && parsed <= nowMs + 5 * 60_000 && parsed >= nowMs - 7 * 24 * 3_600_000;
    const occurred = new Date(okTs ? Math.min(parsed, nowMs) : nowMs).toISOString().slice(0, 19).replace('T', ' ');

    const sameId = await db.prepare('SELECT id FROM sales WHERE merchant_id = ? AND client_id = ?').get(merchant.id, clientId) as { id: string } | undefined;
    if (sameId) { results.push({ client_id: clientId, status: 'DUPLICATE', sale_id: sameId.id }); continue; }
    // Mismo número de operación = mismo pago. Sin número, mismo monto y pagador en pocos segundos = mismo aviso repetido.
    const sameOp = opRef
      ? await db.prepare('SELECT id FROM sales WHERE merchant_id = ? AND source = ? AND operation_ref = ?').get(merchant.id, source, opRef) as { id: string } | undefined
      : undefined;
    const sameBurst = !opRef
      ? await db.prepare(
          `SELECT id FROM sales WHERE merchant_id = ? AND source = ? AND amount_cents = ? AND coalesce(payer_name, '') = ?
             AND client_id IS NOT NULL AND created_at >= to_char((now() AT TIME ZONE 'UTC') - (? || ' seconds')::interval, 'YYYY-MM-DD HH24:MI:SS')`
        ).get(merchant.id, source, amount, payer ?? '', String(DUPLICATE_WINDOW_SECONDS)) as { id: string } | undefined
      : undefined;
    const dup = sameOp ?? sameBurst;
    if (dup) { results.push({ client_id: clientId, status: 'DUPLICATE', sale_id: dup.id }); continue; }

    const id = 'sale_' + uuidv4().substring(0, 10);
    const concept = `Abono ${source === 'YAPE' ? 'Yape' : 'Plin'}${payer ? ` · ${payer}` : ''}`.slice(0, 200);
    try {
      await db.prepare(
        `INSERT INTO sales (id, merchant_id, client_id, source, amount_cents, concept, operation_ref, payer_name, device_ts, verified, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(id, merchant.id, clientId, source, amount, concept, opRef, payer, okTs ? new Date(parsed).toISOString() : null, occurred);
    } catch (e: any) {
      // Dos lotes con el mismo aviso a la vez: gana el índice único y el segundo cuenta como duplicado.
      if (String(e?.code) === '23505' || /unique|duplicate/i.test(String(e?.message))) {
        const again = await db.prepare('SELECT id FROM sales WHERE merchant_id = ? AND client_id = ?').get(merchant.id, clientId) as { id: string } | undefined;
        results.push({ client_id: clientId, status: 'DUPLICATE', sale_id: again?.id ?? null });
        continue;
      }
      throw e;
    }
    const points = await declaredPointsFor(merchant.id);
    if (points > 0) {
      await db.prepare('INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, ?, ?, ?)')
        .run('sev_' + uuidv4().substring(0, 10), merchant.id, 'DECLARED_SALE', points, id);
      await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(points, merchant.id);
    }
    created++;
    results.push({ client_id: clientId, status: 'CREATED', sale_id: id });
  }
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'SALES_INGEST', result: 'OK', ip: clientIp(req), details: { received: events.length, created } });
  res.json({ results, created });
});
