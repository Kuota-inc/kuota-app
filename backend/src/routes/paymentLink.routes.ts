// Kuota Payments: links de cobro (PRD 08) con los controles del plan de seguridad:
// sesión ligada al dispositivo, dueño verificado en cada operación, monto fijo
// firmado, vencimiento y uso único, límites por nivel, antifraude graduado,
// confirmación con PIN, idempotencia, eventos inmutables y bitácora.
import { Router } from 'express';
import { paymentsDb as db } from '../db/client.js';
import { config } from '../security/config.js';
import { computeFees, planOf } from '../security/pricing.js';
import { randomId, randomToken } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import { consumeStepUp, getAvatarToken, getMerchant, requireMerchant, stepUpRequired } from '../security/auth.js';
import { alertMerchant, paymentEvent, requireFeature } from '../security/events.js';
import { idempotent, optionalIdempotent, rateLimit } from '../security/guards.js';
import { reverseCashbackForRefund } from '../services/cashback.service.js';
import { clientIp, fail } from '../security/http.js';
import { checkLinkLimits } from '../security/limits.js';
import {
  getLinkById,
  getLinkByToken,
  linkSignatureValid,
  merchantPublicIdentity,
  ownerView,
  payUrl,
  publicCode,
  refreshStatus,
  signLink,
  tokenFromPublicCode
} from '../security/links.js';
import { evaluateRisk } from '../security/risk.js';
import { annulCoupon, ensureCoupon, syncCouponStatus } from '../security/pay360Links.js';
import { verifyRequestPlayIntegrity } from '../security/playIntegrity.js';
import { Pay360Error } from '../integrations/pay360.js';
import { sendWhatsAppText } from '../integrations/messaging.js';
import { addHours, formatSoles, limaDayStart, nowIso, parseTime, sqlTime } from '../security/time.js';

export const paymentLinkRouter = Router();
const reminderLimiter = rateLimit({ name: 'pos-reminders', windowMs: 60_000, max: 20 });

const FEE_BPS = config.feeBps; // por defecto 1.00 % (KUOTA_FEE_BPS)
const MIN_AMOUNT = 1000; // S/ 10.00 (la comisión mínima + IGV es S/ 5.31: por debajo el neto sería casi cero)
const MAX_AMOUNT = 10_000_000; // S/ 100 000.00 (techo técnico; rigen los límites del comercio)

function parseAmount(v: unknown): number | null {
  return Number.isInteger(v) && (v as number) >= MIN_AMOUNT && (v as number) <= MAX_AMOUNT ? (v as number) : null;
}

/** Texto libre sin caracteres de control ni marcado, recortado. */
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
  return s || null;
}

const fees = (amount: number) => {
  const f = computeFees(amount, FEE_BPS);
  return { fee: f.fee, net: f.net, base: f.base, igv: f.igv };
};

// PRD 08: cotización (sin efectos; no requiere sesión)
paymentLinkRouter.post('/quote', (req, res) => {
  const amount = parseAmount(req.body?.amount_cents);
  if (!amount) return fail(res, 422, 'AMOUNT_INVALID', 'Ingresa un monto desde S/ 10.00.');
  const { fee, net, base, igv } = fees(amount);
  res.json({
    amount_cents: amount,
    fee_cents: fee,
    fee_base_cents: base,
    igv_cents: igv,
    min_fee_cents: 450,
    fee_pct: FEE_BPS / 100,
    net_cents: net,
    estimated_points: Math.max(1, Math.floor(amount / 1000))
  });
});

// El endpoint anterior aceptaba pagos sin firma: queda retirado.
paymentLinkRouter.post('/webhook', (_req, res) =>
  fail(res, 410, 'ENDPOINT_RETIRED', 'Los pagos se notifican solo por el webhook firmado de 360pay (/api/v1/webhooks/360pay).')
);

// Consulta pública del link (pantalla previa al pago). Código con MAC: los
// códigos inventados se rechazan sin consultar la base.
paymentLinkRouter.get(
  '/public/:code',
  rateLimit({ name: 'public-link', windowMs: 60_000, max: 30 }),
  requireFeature('PUBLIC_PAY'),
  async (req, res) => {
    if (config.sandboxBlocked) {
      return fail(res, 503, 'SANDBOX_BLOCKED', 'Servicio en modo degradado: el simulador de pagos está bloqueado en producción.');
    }
    const notFound = () => fail(res, 404, 'LINK_NOT_FOUND', 'Este link de pago no existe o caducó.');
    const token = tokenFromPublicCode(req.params.code);
    if (!token) return notFound();
    const found = await getLinkByToken(token);
    if (!found) return notFound();
    if (!linkSignatureValid(found)) {
      await paymentEvent(found.id, 'TAMPER_DETECTED', { via: 'public_view' });
      await audit({ actorType: 'PAYER', action: 'LINK_TAMPER_DETECTED', target: found.id, result: 'DENIED', ip: clientIp(req) });
      return notFound();
    }
    const link = await refreshStatus(found);
    if (link.status === 'PAID') {
      // Frente 1: nunca informar "pagado" si no existe un pago confirmado en payments
      // (generado por webhook firmado o respuesta real de 360pay).
      const confirmed = (await db
        .prepare("SELECT id, gateway_ref FROM payments WHERE payment_link_id = ? AND status = 'SUCCESS' LIMIT 1")
        .get(link.id)) as { id: string; gateway_ref: string | null } | undefined;
      if (!confirmed) {
        return fail(res, 410, 'LINK_UNAVAILABLE', 'Este link de pago ya no está disponible.');
      }
      return fail(res, 409, 'LINK_ALREADY_PAID', 'Este cobro ya fue pagado.', { verified: true, payment_id: confirmed.id });
    }
    if (link.status !== 'ACTIVE') return fail(res, 410, 'LINK_UNAVAILABLE', 'Este link de pago ya no está disponible.');
    const merchant = await getMerchant(link.merchant_id);
    res.json({
      code: publicCode(link.token),
      sandbox: config.sandboxEnabled,
      merchant: merchantPublicIdentity({ ...(merchant ?? { business_name: null, kyc_status: null, ruc: null, city: null }), avatar_token: merchant ? await getAvatarToken(merchant.id) : null }),
      concept: link.concept,
      amount_cents: link.amount_cents,
      currency: link.currency ?? 'PEN',
      expires_at: link.expires_at,
      payment_code: link.pay360_coupon_code
    });
  }
);

// ---------------------------------------------------------- rutas del comercio
paymentLinkRouter.use(requireMerchant);

// PRD 08: crear link (borrador). Límites, antifraude y PIN antes de crear.
paymentLinkRouter.post('/', requireFeature('LINK_CREATE'), idempotent, async (req, res) => {
  if (config.sandboxBlocked) {
    return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 no está permitido en producción.');
  }
  const pi = await verifyRequestPlayIntegrity(req, 'CREATE_LINK');
  if (!pi.allowed) {
    return fail(res, 403, 'PLAY_INTEGRITY_FAILED', 'Por seguridad, instala la versión oficial de Kuota desde Google Play para emitir cobros.');
  }
  const auth = req.auth!;
  const merchant = await getMerchant(auth.merchantId);
  if (!merchant) return fail(res, 404, 'MERCHANT_NOT_FOUND', 'Comercio no encontrado.');
  if ((merchant as { payments_active?: boolean }).payments_active === false) {
    return fail(res, 403, 'PAYMENTS_NOT_ACTIVE', 'Activa Kuota Payments para poder vender.');
  }
  const amount = parseAmount(req.body?.amount_cents);
  if (!amount) return fail(res, 422, 'AMOUNT_INVALID', 'Ingresa un monto desde S/ 10.00.');
  const concept = cleanText(req.body?.concept, 80) ?? 'Cobro Kuota';
  const posLabel = cleanText(req.body?.pos_label, 48);
  const productId = cleanText(req.body?.product_id, 40);
  const quantity = Number.isInteger(req.body?.quantity) && req.body.quantity > 0 && req.body.quantity <= 999 ? req.body.quantity : 1;
  const ip = clientIp(req);

  type Outcome =
    | { kind: 'fail'; status: number; code: string; message: string; extra?: Record<string, unknown> }
    | { kind: 'step_up'; reason?: string }
    | { kind: 'ok'; id: string; decision: string };

  // Límites, riesgo e inserción en una transacción con bloqueo por comercio: dos
  // cobros simultáneos no superan juntos el tope diario ni esquivan una regla.
  const outcome: Outcome = await db.tx(async () => {
    await db.lock(`links:${merchant.id}`);
    const plan = planOf((merchant as { plan?: string }).plan);
    if (plan.max_tx_cents !== null && amount > plan.max_tx_cents) {
      return { kind: 'fail', status: 422, code: 'PLAN_LIMIT', message: `Tu plan ${plan.name} permite hasta ${formatSoles(plan.max_tx_cents)} por cobro. Cambia al plan Pro para cobrar montos mayores.` };
    }
    if (plan.max_daily_sales !== null) {
      const todayLinks = (await db
        .prepare(
          `SELECT COUNT(*)::int AS c FROM payment_links
           WHERE merchant_id = ? AND status NOT IN ('CANCELLED', 'EXPIRED') AND created_at >= ?`
        )
        .get(merchant.id, sqlTime(limaDayStart()))) as { c?: number } | undefined;
      if (Number(todayLinks?.c || 0) >= plan.max_daily_sales) {
        return {
          kind: 'fail',
          status: 422,
          code: 'PLAN_DAILY_LIMIT',
          message: `Tu plan ${plan.name} permite hasta ${plan.max_daily_sales} ventas por día. Pasa a Basic o Pro para cobrar sin tope diario.`
        };
      }
    }
    const { problem, limits } = await checkLinkLimits(merchant, auth.deviceId, amount);
    if (problem) {
      await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'LINK_CREATE', result: 'DENIED', ip, deviceId: auth.deviceId, details: { reason: problem.code, amount_cents: amount } });
      const problemStatus = problem.code === 'IDENTITY_LEVEL_REQUIRED' ? 403 : 422;
      return { kind: 'fail', status: problemStatus, code: problem.code, message: problem.message, extra: { limits } };
    }

    const risk = await evaluateRisk({ kind: 'LINK_CREATE', merchant, deviceId: auth.deviceId, ip, amountCents: amount, limits });
    if (risk.decision === 'BLOCK') {
      await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'LINK_CREATE', result: 'DENIED', ip, deviceId: auth.deviceId, details: { risk_decision_id: risk.id } });
      // Sin detallar la regla: no se le enseña al atacante qué evitar.
      return { kind: 'fail', status: 403, code: 'RISK_BLOCKED', message: 'No pudimos crear este cobro. Si crees que es un error, escríbenos por el WhatsApp oficial de Kuota.' };
    }
    let consentId: string | null = null;
    if (risk.decision === 'STEP_UP') {
      consentId = await consumeStepUp(req, 'CREATE_LINK', { amount_cents: amount });
      if (!consentId) return { kind: 'step_up', reason: risk.reasons[0]?.rule };
    }

    const { fee, net } = fees(amount);
    const fields = {
      id: randomId('lnk', 8),
      merchant_id: merchant.id,
      token: randomToken(16),
      amount_cents: amount,
      fee_cents: fee,
      net_cents: net,
      currency: 'PEN',
      expires_at: addHours(new Date(), config.linkTtlHours).toISOString()
    };
    const status = risk.decision === 'REVIEW' ? 'ON_HOLD' : 'DRAFT';

    await db.prepare(`
      INSERT INTO payment_links (id, merchant_id, token, amount_cents, fee_cents, net_cents, fee_bps, currency, concept, pos_label, product_id,
                                 quantity, status, expires_at, sig, device_id, risk_decision_id)
      VALUES (@id, @merchant_id, @token, @amount_cents, @fee_cents, @net_cents, ${FEE_BPS}, @currency, @concept, @pos_label, @product_id,
              @quantity, @status, @expires_at, @sig, @device_id, @risk_decision_id)
    `).run({ ...fields, concept, pos_label: posLabel, product_id: productId, quantity, status, sig: signLink(fields), device_id: auth.deviceId, risk_decision_id: risk.id });
    await paymentEvent(fields.id, 'CREATED', { amount_cents: amount, risk: risk.decision, consent_id: consentId });
    if (status === 'ON_HOLD') {
      await db.prepare('INSERT INTO risk_reviews (link_id, decision_id, merchant_id, opened_at) VALUES (?, ?, ?, ?)').run(fields.id, risk.id, merchant.id, nowIso());
      await paymentEvent(fields.id, 'HELD_FOR_REVIEW', { reasons: risk.reasons.map((r) => r.rule) });
      await alertMerchant(merchant.id, 'LINK_HELD', `Revisamos tu cobro de ${formatSoles(amount)}`, 'Por seguridad lo validamos antes de activarlo. Te avisaremos en minutos.', fields.id);
    }
    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'LINK_CREATED',
      target: fields.id,
      result: 'OK',
      ip,
      deviceId: auth.deviceId,
      details: { amount_cents: amount, status, risk_decision_id: risk.id, consent_id: consentId }
    });
    return { kind: 'ok', id: fields.id, decision: risk.decision };
  });

  if (outcome.kind === 'fail') return fail(res, outcome.status, outcome.code, outcome.message, outcome.extra);
  if (outcome.kind === 'step_up') return stepUpRequired(res, 'CREATE_LINK', { amount_cents: amount }, outcome.reason);
  res.status(201).json({
    ...(await ownerView((await getLinkById(outcome.id))!)),
    risk: { decision: outcome.decision === 'STEP_UP' ? 'APPROVE' : outcome.decision }
  });
});

/** Link del comercio autenticado; para otro comercio responde como inexistente. */
async function ownedLink(id: string, merchantId: string) {
  const link = await getLinkById(id);
  return link && link.merchant_id === merchantId ? link : null;
}

paymentLinkRouter.get('/', async (req, res) => {
  const rows = await db
    .prepare('SELECT * FROM payment_links WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 30')
    .all(req.auth!.merchantId) as Parameters<typeof ownerView>[0][];
  res.json({ data: await Promise.all(rows.map((r) => ownerView(r))) });
});

// K1 · Mis cobros POS (resumen del día, por llegar en 48 h y lista con estados actualizados)
paymentLinkRouter.get('/overview', async (req, res) => {
  const merchantId = req.auth!.merchantId;
  const rows = (await db
    .prepare('SELECT * FROM payment_links WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(merchantId)) as Parameters<typeof ownerView>[0][];

  const dayStartMs = limaDayStart().getTime();
  const dayEndMs = dayStartMs + 86_400_000;
  const slaMs = config.settlementEstimatedHours * 3600_000;
  const now = Date.now();
  let todayPaidCents = 0;
  let pending48hCents = 0;
  const counts = { ACTIVE: 0, PAID: 0, EXPIRED: 0, CANCELLED: 0, ON_HOLD: 0 };

  const items = [];
  for (const raw of rows) {
    const fresh = await refreshStatus(raw);
    const st = fresh.status as keyof typeof counts;
    if (st in counts) counts[st] += 1;
    if (fresh.status === 'PAID') {
      const paidIso = String(fresh.paid_at || fresh.created_at || '');
      const paidMs = parseTime(paidIso)?.getTime() ?? 0;
      if (paidMs >= dayStartMs && paidMs < dayEndMs) todayPaidCents += Number(fresh.amount_cents || 0);
      if (paidMs > 0 && now - paidMs < slaMs) {
        pending48hCents += Number(fresh.net_cents || 0);
      }
    }
    items.push({
      ...(await ownerView(fresh)),
      customer_name: fresh.customer_name ?? null,
      customer_phone: fresh.customer_phone ?? null
    });
  }

  res.json({
    today_paid_cents: todayPaidCents,
    pending_48h_cents: pending48hCents,
    counts,
    items
  });
});

// v5.8 · Puntos de venta múltiples (QRs únicos por sede/caja): desglose de cobros por pos_label.
paymentLinkRouter.get('/pos-points', async (req, res) => {
  const auth = req.auth!;
  const rows = (await db
    .prepare(
      `SELECT COALESCE(NULLIF(trim(pos_label), ''), 'Principal') AS pos_label,
              COUNT(*)::int AS total_links,
              COUNT(*) FILTER (WHERE status = 'PAID')::int AS paid_count,
              COALESCE(SUM(CASE WHEN status = 'PAID' THEN amount_cents ELSE 0 END), 0)::bigint AS paid_cents,
              MAX(created_at) AS last_activity_at
       FROM payment_links
       WHERE merchant_id = ? AND status NOT IN ('CANCELLED', 'EXPIRED')
       GROUP BY COALESCE(NULLIF(trim(pos_label), ''), 'Principal')
       ORDER BY paid_cents DESC, total_links DESC`
    )
    .all(auth.merchantId)) as Array<{
    pos_label: string;
    total_links: number;
    paid_count: number;
    paid_cents: number;
    last_activity_at: string | null;
  }>;
  res.json({
    points: rows.map((r) => ({
      pos_label: r.pos_label,
      total_links: Number(r.total_links || 0),
      paid_count: Number(r.paid_count || 0),
      paid_cents: Number(r.paid_cents || 0),
      last_activity_at: r.last_activity_at ?? null
    }))
  });
});

// APK-025 · Plan Pro: cobranza masiva desde CSV/filas (hasta 50 cobros)
// CORE-04: aplica Play Integrity, idempotencia, motor antifraude (listas negras/grises/velocidad) y step-up PIN.
paymentLinkRouter.post('/bulk', requireFeature('LINK_CREATE'), optionalIdempotent, async (req, res) => {
  if (config.sandboxBlocked) {
    return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 no está permitido en producción.');
  }
  const pi = await verifyRequestPlayIntegrity(req, 'CREATE_LINK');
  if (!pi.allowed) {
    return fail(res, 403, 'PLAY_INTEGRITY_FAILED', 'Por seguridad, instala la versión oficial de Kuota desde Google Play para emitir cobros.');
  }
  const auth = req.auth!;
  const merchant = await getMerchant(auth.merchantId);
  if (!merchant) return fail(res, 404, 'MERCHANT_NOT_FOUND', 'Comercio no encontrado.');
  if ((merchant as { payments_active?: boolean }).payments_active === false) {
    return fail(res, 403, 'PAYMENTS_NOT_ACTIVE', 'Activa Kuota Payments para cobrar.');
  }
  const plan = planOf((merchant as { plan?: string }).plan);
  if (plan.id !== 'PRO') {
    return fail(res, 403, 'PLAN_PRO_REQUIRED', 'La cobranza masiva está disponible en el Plan Pro (S/ 120 + IGV/mes).');
  }

  const rawRows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (rawRows.length === 0 || rawRows.length > 50) {
    return fail(res, 422, 'BULK_ROWS_INVALID', 'Envía entre 1 y 50 cobros en el lote.');
  }

  const ip = clientIp(req);
  const batchTotalCents = rawRows.reduce((sum: number, row: unknown) => {
    const amt = parseAmount(Number((row as Record<string, unknown>)?.amount_cents));
    return sum + (amt ?? 0);
  }, 0);
  if (batchTotalCents > 0) {
    const { problem, limits } = await checkLinkLimits(merchant, auth.deviceId, Math.min(batchTotalCents, MIN_AMOUNT));
    if (problem?.code === 'IDENTITY_LEVEL_REQUIRED') {
      return fail(res, 403, problem.code, problem.message, { limits });
    }
    const risk = await evaluateRisk({
      kind: 'LINK_CREATE',
      merchant,
      deviceId: auth.deviceId,
      ip,
      amountCents: batchTotalCents,
      limits
    });
    if (risk.decision === 'BLOCK') {
      await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'LINKS_BULK_BLOCKED', result: 'DENIED', ip, deviceId: auth.deviceId, details: { risk_decision_id: risk.id, rules: risk.reasons.map((r) => r.rule) } });
      return fail(res, 403, 'RISK_BLOCKED', 'Este lote de cobros fue bloqueado por seguridad. Contáctanos si crees que es un error.');
    }
    if (risk.decision === 'REVIEW') {
      await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'LINKS_BULK_REVIEW', result: 'DENIED', ip, deviceId: auth.deviceId, details: { risk_decision_id: risk.id, rules: risk.reasons.map((r) => r.rule) } });
      return fail(res, 403, 'RISK_REVIEW_REQUIRED', 'Este lote requiere revisión manual antes de emitirse.');
    }
    if (risk.decision === 'STEP_UP') {
      const consentId = await consumeStepUp(req, 'CREATE_LINK', { amount_cents: batchTotalCents });
      if (!consentId) {
        return stepUpRequired(res, 'CREATE_LINK', { amount_cents: batchTotalCents }, risk.reasons[0]?.rule);
      }
    }
  }

  const results: Array<{ index: number; status: 'CREATED' | 'ERROR'; link_id?: string; url?: string; error?: string }> = [];
  await db.tx(async () => {
    await db.lock(`links:${merchant.id}`);
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i] as Record<string, unknown>;
      const amount = parseAmount(Number(r.amount_cents));
      if (!amount) {
        results.push({ index: i, status: 'ERROR', error: 'Monto inválido (mínimo S/ 10.00).' });
        continue;
      }
      // C4: Respetar límites diarios/por cobro del comercio también en cobranza masiva.
      const { problem } = await checkLinkLimits(merchant, auth.deviceId, amount);
      if (problem) {
        results.push({ index: i, status: 'ERROR', error: problem.message });
        continue;
      }
      const concept = cleanText(r.concept, 80) ?? 'Cobro masivo Kuota';
      const customerName = cleanText(r.customer_name, 80);
      const rawPhone = typeof r.customer_phone === 'string' ? r.customer_phone.replace(/\D/g, '') : '';
      const customerPhone = /^(?:51)?9\d{8}$/.test(rawPhone) ? `+51${rawPhone.slice(-9)}` : null;
      const { fee, net } = fees(amount);
      const fields = {
        id: randomId('lnk', 8),
        merchant_id: merchant.id,
        token: randomToken(16),
        amount_cents: amount,
        fee_cents: fee,
        net_cents: net,
        currency: 'PEN',
        expires_at: addHours(new Date(), config.linkTtlHours).toISOString()
      };
      await db
        .prepare(
          `INSERT INTO payment_links (id, merchant_id, token, amount_cents, fee_cents, net_cents, fee_bps, currency, concept,
                                      customer_name, customer_phone, status, issued_at, expires_at, sig, device_id)
           VALUES (@id, @merchant_id, @token, @amount_cents, @fee_cents, @net_cents, ${FEE_BPS}, @currency, @concept,
                   @customer_name, @customer_phone, 'ACTIVE', @issued_at, @expires_at, @sig, @device_id)`
        )
        .run({
          ...fields,
          concept,
          customer_name: customerName,
          customer_phone: customerPhone,
          issued_at: nowIso(),
          sig: signLink(fields),
          device_id: auth.deviceId
        });
      await paymentEvent(fields.id, 'CREATED', { bulk: true, amount_cents: amount });
      await paymentEvent(fields.id, 'ISSUED', { bulk: true });
      results.push({ index: i, status: 'CREATED', link_id: fields.id, url: payUrl(fields.token) });
    }
    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'LINKS_BULK_CREATED',
      result: 'OK',
      ip: clientIp(req),
      deviceId: auth.deviceId,
      details: { total: rawRows.length, created: results.filter((x) => x.status === 'CREATED').length }
    });
  });

  res.status(201).json({
    created: results.filter((x) => x.status === 'CREATED').length,
    errors: results.filter((x) => x.status === 'ERROR').length,
    results
  });
});

// K6 · Detalle del cobro, ficha y puntualidad del cliente, recordatorios, reembolsos y disputas
paymentLinkRouter.get('/:id/detail', async (req, res) => {
  const merchantId = req.auth!.merchantId;
  const found = await ownedLink(String(req.params.id), merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);

  let customerHistory = { total_links: 0, paid_links: 0, punctuality_pct: 100 };
  if (link.customer_phone) {
    const hist = (await db
      .prepare('SELECT status FROM payment_links WHERE merchant_id = ? AND customer_phone = ?')
      .all(merchantId, link.customer_phone)) as Array<{ status: string }>;
    const paid = hist.filter((h) => h.status === 'PAID').length;
    customerHistory = {
      total_links: hist.length,
      paid_links: paid,
      punctuality_pct: hist.length > 0 ? Math.round((paid / hist.length) * 100) : 100
    };
  }

  const reminders = await db
    .prepare('SELECT * FROM public.payment_reminders WHERE link_id = ? AND merchant_id = ? ORDER BY scheduled_at ASC')
    .all(link.id, merchantId);
  const refunds = await db
    .prepare('SELECT * FROM public.payment_refunds WHERE link_id = ? AND merchant_id = ? ORDER BY created_at DESC')
    .all(link.id, merchantId);
  const disputes = await db
    .prepare('SELECT * FROM public.payment_disputes WHERE link_id = ? AND merchant_id = ? ORDER BY created_at DESC')
    .all(link.id, merchantId);

  const refundedCents = (refunds as Array<{ amount_cents: number; status: string }>)
    .filter((r) => r.status !== 'REJECTED')
    .reduce((acc, r) => acc + Number(r.amount_cents || 0), 0);

  res.json({
    link: {
      ...(await ownerView(link)),
      customer_name: link.customer_name ?? null,
      customer_phone: link.customer_phone ?? null
    },
    customer_history: customerHistory,
    reminders,
    refunds,
    refunded_cents: refundedCents,
    refundable_cents: link.status === 'PAID' ? Math.max(0, Number(link.amount_cents) - refundedCents) : 0,
    disputes
  });
});

// APK-018 / K6 · Programar recordatorios WhatsApp (1h antes y al vencer) o envío manual
paymentLinkRouter.post('/:id/reminders', reminderLimiter, async (req, res) => {
  const merchantId = req.auth!.merchantId;
  const found = await ownedLink(String(req.params.id), merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);
  if (link.status !== 'ACTIVE') {
    return fail(res, 409, 'LINK_NOT_ACTIVE', 'Solo puedes programar recordatorios para cobros activos.');
  }

  const kind = req.body?.schedule_kind === 'MANUAL' ? 'MANUAL' : 'AUTO_PAIR';
  const created: Array<Record<string, unknown>> = [];
  const expMs = new Date(link.expires_at).getTime();

  const phoneDigits = String(link.customer_phone ?? '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  const msg = `Hola${link.customer_name ? ' ' + link.customer_name : ''}, te recordamos tu cobro pendiente de ${formatSoles(link.amount_cents)}${link.concept ? ' por ' + link.concept : ''}: ${payUrl(link.token)}`;
  let delivery: { delivered: boolean; provider: string } = { delivered: false, provider: 'SANDBOX' };

  if (kind === 'MANUAL') {
    const id = randomId('rem', 8);
    const ts = nowIso();
    if (phoneDigits.length === 9) {
      const wa = await sendWhatsAppText(`+51${phoneDigits}`, msg, undefined, { merchantId });
      delivery = { delivered: wa.delivered, provider: wa.provider };
    }
    await db
      .prepare(
        `INSERT INTO public.payment_reminders (id, merchant_id, link_id, channel, schedule_kind, scheduled_at, sent_at, status)
         VALUES (?, ?, ?, 'WHATSAPP', 'MANUAL', ?, ?, 'SENT')`
      )
      .run(id, merchantId, link.id, ts, ts);
    created.push({ id, schedule_kind: 'MANUAL', status: 'SENT', scheduled_at: ts });
  } else {
    const pair: Array<{ schedule_kind: '1H_BEFORE' | 'ON_EXPIRY'; scheduled_at: string }> = [
      { schedule_kind: '1H_BEFORE', scheduled_at: new Date(Math.max(Date.now() + 60_000, expMs - 3600_000)).toISOString() },
      { schedule_kind: 'ON_EXPIRY', scheduled_at: link.expires_at }
    ];
    for (const item of pair) {
      const id = randomId('rem', 8);
      await db
        .prepare(
          `INSERT INTO public.payment_reminders (id, merchant_id, link_id, channel, schedule_kind, scheduled_at, status)
           VALUES (?, ?, ?, 'WHATSAPP', ?, ?, 'SCHEDULED')`
        )
        .run(id, merchantId, link.id, item.schedule_kind, item.scheduled_at);
      created.push({ id, ...item, status: 'SCHEDULED' });
    }
  }

  res.status(201).json({
    reminders: created,
    delivered: delivery.delivered,
    delivery_provider: delivery.provider,
    whatsapp_url: `https://wa.me/${phoneDigits.length === 9 ? '51' + phoneDigits : ''}?text=${encodeURIComponent(msg)}`
  });
});

// APK-020 · Reembolso total o parcial con doble partida en ledger, bloqueo atómico anti-doble-reembolso, reversa cashback y auditoría
paymentLinkRouter.post('/:id/refund', optionalIdempotent, async (req, res) => {
  const auth = req.auth!;
  const found = await ownedLink(String(req.params.id), auth.merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);
  if (link.status !== 'PAID') {
    return fail(res, 409, 'LINK_NOT_PAID', 'Solo se pueden reembolsar cobros pagados.');
  }

  const reason = cleanText(req.body?.reason, 180) ?? 'Devolución solicitada por el comercio';

  type RefundOutcome =
    | { ok: false; status: number; code: string; message: string }
    | { ok: true; id: string; reqAmount: number; kind: 'FULL' | 'PARTIAL'; remainingAfter: number; ledgerReversed: boolean; cashbackReversedCents: number; refundStatus: string };

  // C6: Lock serializado por link + lectura y verificación de saldo DENTRO de db.tx() para impedir doble reembolso.
  const outcome: RefundOutcome = await db.tx(async () => {
    await db.lock(`refund:${link.id}`);
    const prev = (await db
      .prepare("SELECT coalesce(sum(amount_cents), 0) AS total FROM public.payment_refunds WHERE link_id = ? AND merchant_id = ? AND status <> 'REJECTED'")
      .get(link.id, auth.merchantId)) as { total: number };
    const remaining = Math.max(0, Number(link.amount_cents) - Number(prev?.total || 0));
    if (remaining <= 0) {
      return { ok: false, status: 409, code: 'ALREADY_REFUNDED', message: 'Este cobro ya fue reembolsado en su totalidad.' };
    }

    const reqAmount = req.body?.amount_cents !== undefined ? Number(req.body.amount_cents) : remaining;
    if (!Number.isInteger(reqAmount) || reqAmount <= 0 || reqAmount > remaining) {
      return { ok: false, status: 422, code: 'REFUND_AMOUNT_INVALID', message: `Monto de reembolso inválido. Disponible: ${formatSoles(remaining)}.` };
    }

    const kind: 'FULL' | 'PARTIAL' = reqAmount === Number(link.amount_cents) ? 'FULL' : 'PARTIAL';
    const id = randomId('ref', 8);

    const paymentRow = (await db
      .prepare("SELECT id FROM payments WHERE payment_link_id = ? AND status = 'SUCCESS' ORDER BY created_at DESC LIMIT 1")
      .get(link.id)) as { id: string } | undefined;

    let ledgerReversed = false;
    const refundStatus = config.sandboxEnabled ? 'COMPLETED' : 'PENDING_DISBURSEMENT';
    await db
      .prepare(
        `INSERT INTO public.payment_refunds (id, merchant_id, link_id, amount_cents, kind, reason, status, mode, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, auth.merchantId, link.id, reqAmount, kind, reason, refundStatus, config.sandboxEnabled ? 'SIMULATED_SANDBOX' : 'LIVE', nowIso());

    // P0-05: Revertir proporcionalmente el cashback 2.5% para impedir arbitraje de cashback infinito.
    const cashbackReversedCents = await reverseCashbackForRefund(
      db,
      auth.merchantId,
      id,
      reqAmount,
      Number(link.amount_cents)
    );

    // Asiento de reversa en doble partida (DEBIT === CREDIT) para mantener balance contable del ledger.
    if (paymentRow) {
      const feeReversal = Math.min(reqAmount, Math.round((reqAmount / Number(link.amount_cents)) * Number(link.fee_cents || 0)));
      const netReversal = reqAmount - feeReversal;
      const ledStmt = db.prepare('INSERT INTO ledger_entries (id, payment_id, account, type, amount_cents, description) VALUES (?, ?, ?, ?, ?, ?)');
      if (netReversal > 0) {
        await ledStmt.run(randomId('led', 8), paymentRow.id, 'MERCHANT_WALLET', 'DEBIT', netReversal, `Reembolso ${kind} (${id})`);
      }
      if (feeReversal > 0) {
        await ledStmt.run(randomId('led', 8), paymentRow.id, 'KUOTA_FEE_REVENUE', 'DEBIT', feeReversal, `Reversa comisión reembolso (${id})`);
      }
      await ledStmt.run(randomId('led', 8), paymentRow.id, 'GATEWAY_CLEARING', 'CREDIT', reqAmount, `Devolución a cliente (${id})`);
      ledgerReversed = true;
    }

    await paymentEvent(link.id, 'REFUNDED', { refund_id: id, amount_cents: reqAmount, kind, reason, ledger_reversed: ledgerReversed });
    await audit({
      actorType: 'MERCHANT',
      actorId: auth.merchantId,
      action: 'LINK_REFUNDED',
      target: link.id,
      result: 'OK',
      ip: clientIp(req),
      deviceId: auth.deviceId,
      details: { refund_id: id, amount_cents: reqAmount, kind, ledger_reversed: ledgerReversed }
    });

    return { ok: true, id, reqAmount, kind, remainingAfter: remaining - reqAmount, ledgerReversed, cashbackReversedCents, refundStatus };
  });

  if (!outcome.ok) return fail(res, outcome.status, outcome.code, outcome.message);

  res.status(201).json({
    id: outcome.id,
    link_id: link.id,
    amount_cents: outcome.reqAmount,
    kind: outcome.kind,
    remaining_cents: outcome.remainingAfter,
    ledger_reversed: outcome.ledgerReversed,
    cashback_reversed_cents: outcome.cashbackReversedCents,
    status: outcome.refundStatus,
    mode: config.sandboxEnabled ? 'SIMULATED_SANDBOX' : 'LIVE'
  });
});

// APK-021 · Disputas y contracargos (plazo 7 días, evento inmutable, alerta y evidencia)
paymentLinkRouter.post('/:id/dispute', async (req, res) => {
  const auth = req.auth!;
  const found = await ownedLink(String(req.params.id), auth.merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);
  if (link.status !== 'PAID') {
    return fail(res, 409, 'LINK_NOT_PAID', 'Solo los cobros pagados pueden tener una disputa.');
  }

  const reason = cleanText(req.body?.reason, 200);
  const evidenceNote = cleanText(req.body?.evidence_note, 400);
  if (!reason && !evidenceNote) {
    return fail(res, 422, 'DISPUTE_REASON_REQUIRED', 'Indica el motivo o la evidencia de la disputa.');
  }

  const existing = (await db
    .prepare('SELECT * FROM public.payment_disputes WHERE link_id = ? AND merchant_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(link.id, auth.merchantId)) as { id: string; response_due_at?: string | null } | undefined;

  if (existing && evidenceNote) {
    await db
      .prepare("UPDATE public.payment_disputes SET evidence_note = ?, status = 'EVIDENCE_SUBMITTED', updated_at = ? WHERE id = ?")
      .run(evidenceNote, nowIso(), existing.id);
    await paymentEvent(link.id, 'DISPUTED', { dispute_id: existing.id, status: 'EVIDENCE_SUBMITTED' });
    return res.json({
      id: existing.id,
      status: 'EVIDENCE_SUBMITTED',
      evidence_note: evidenceNote,
      response_due_at: existing.response_due_at ?? null
    });
  }

  const id = randomId('dsp', 8);
  const status = evidenceNote ? 'EVIDENCE_SUBMITTED' : 'OPEN';
  const responseDueAt = addHours(new Date(), 7 * 24).toISOString();
  const ts = nowIso();
  await db
    .prepare(
      `INSERT INTO public.payment_disputes (id, merchant_id, link_id, reason, evidence_note, status, response_due_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, auth.merchantId, link.id, reason ?? 'Disputa reportada', evidenceNote, status, responseDueAt, ts, ts);

  await paymentEvent(link.id, 'DISPUTED', { dispute_id: id, status, response_due_at: responseDueAt });
  await alertMerchant(
    auth.merchantId,
    'SECURITY',
    `Disputa registrada por ${formatSoles(link.amount_cents)}`,
    `Plazo para presentar evidencia: ${responseDueAt.slice(0, 10)}. Gestiona tu respaldo en Kuota POS.`,
    link.id
  );
  await audit({
    actorType: 'MERCHANT',
    actorId: auth.merchantId,
    action: 'LINK_DISPUTE_OPENED',
    target: link.id,
    result: 'OK',
    ip: clientIp(req),
    deviceId: auth.deviceId,
    details: { dispute_id: id, status, response_due_at: responseDueAt }
  });

  res.status(201).json({
    id,
    link_id: link.id,
    status,
    reason: reason ?? 'Disputa reportada',
    evidence_note: evidenceNote,
    response_due_at: responseDueAt
  });
});

paymentLinkRouter.get('/:id', async (req, res) => {
  const link = await ownedLink(req.params.id, req.auth!.merchantId);
  if (!link) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  res.json(await ownerView(link));
});

// PRD 08: datos del cliente (solo en borrador y solo el dueño)
paymentLinkRouter.patch('/:id/customer', async (req, res) => {
  const link = await ownedLink(req.params.id, req.auth!.merchantId);
  if (!link) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  if ((await refreshStatus(link)).status !== 'DRAFT') return fail(res, 409, 'LINK_NOT_EDITABLE', 'Solo se editan links en borrador.');
  const name = cleanText(req.body?.customer_name, 80);
  const phone = typeof req.body?.customer_phone === 'string' ? req.body.customer_phone.replace(/[\s-]/g, '') : null;
  const email = typeof req.body?.customer_email === 'string' ? req.body.customer_email.trim().toLowerCase() : null;
  if (phone && !/^\+?\d{9,12}$/.test(phone)) return fail(res, 422, 'PHONE_INVALID', 'Teléfono inválido.');
  if (email && (email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) return fail(res, 422, 'EMAIL_INVALID', 'Correo inválido.');
  await db.prepare('UPDATE payment_links SET customer_name = ?, customer_phone = ?, customer_email = ? WHERE id = ?').run(name, phone, email, link.id);
  res.json({ success: true, id: link.id });
});

// PRD 08: emitir (activar). Repetirlo sobre un link activo devuelve lo mismo.
paymentLinkRouter.post('/:id/issue', async (req, res) => {
  if (config.sandboxBlocked) {
    return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 no está permitido en producción.');
  }
  const auth = req.auth!;
  const found = await ownedLink(String(req.params.id), auth.merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  if (!linkSignatureValid(found)) return fail(res, 409, 'LINK_INVALID', 'Este link no es válido. Genera uno nuevo.');
  const link = await refreshStatus(found);
  if (link.status === 'ON_HOLD') {
    return fail(res, 409, 'LINK_ON_HOLD', 'Este cobro está en revisión de seguridad. Te avisaremos cuando se active.');
  }
  if (link.status === 'DRAFT') {
    // Con 360pay activo, el link se emite solo si su cupón quedó creado.
    try {
      await ensureCoupon(link, (await getMerchant(auth.merchantId))!);
    } catch (e) {
      if (e instanceof Pay360Error) {
        await audit({ actorType: 'SYSTEM', action: 'PAY360_COUPON_CREATED', target: link.id, result: 'FAILED', details: { status: e.status, error: e.message } });
        return fail(res, 502, 'PAY360_UNAVAILABLE', 'No pudimos registrar el cobro en 360pay. Inténtalo en unos minutos.');
      }
      throw e;
    }
    await db.prepare("UPDATE payment_links SET status = 'ACTIVE', issued_at = ? WHERE id = ? AND status = 'DRAFT'").run(nowIso(), link.id);
    await paymentEvent(link.id, 'ISSUED');
    await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'LINK_ISSUED', target: link.id, result: 'OK', ip: clientIp(req), deviceId: auth.deviceId });
    await alertMerchant(auth.merchantId, 'LINK_CREATED', `Generaste un link de cobro por ${formatSoles(link.amount_cents)}`, 'Si no fuiste tú, cancélalo y cambia tu PIN.', link.id);
  } else if (link.status !== 'ACTIVE') {
    return fail(res, 409, 'LINK_UNAVAILABLE', `Este link está ${link.status === 'PAID' ? 'pagado' : 'cerrado'}.`);
  }
  const fresh = (await getLinkById(link.id))!;
  res.json({ ...await ownerView(fresh), url: payUrl(fresh.token), code: publicCode(fresh.token) });
});

paymentLinkRouter.post('/:id/sync-360pay', rateLimit({ name: 'pay360-sync', windowMs: 60_000, max: 20 }), async (req, res) => {
  if (config.sandboxBlocked) {
    return fail(res, 503, 'SANDBOX_BLOCKED', 'Modo degradado: KUOTA_SANDBOX=1 no está permitido en producción.');
  }
  const auth = req.auth!;
  const found = await ownedLink(String(req.params.id), auth.merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);
  if (link.status === 'PAID') {
    return res.json({ synced: true, remote_status: 'paid', credited: false, link: await ownerView(link) });
  }
  try {
    const sync = await syncCouponStatus(link, clientIp(req));
    const latest = (await getLinkById(link.id)) ?? link;
    return res.json({ ...sync, link: await ownerView(latest) });
  } catch (e) {
    if (e instanceof Pay360Error) {
      return fail(res, 502, 'PAY360_UNAVAILABLE', 'No pudimos consultar el estado en 360pay. Inténtalo en unos segundos.');
    }
    throw e;
  }
});

paymentLinkRouter.post('/:id/cancel', async (req, res) => {
  const auth = req.auth!;
  const found = await ownedLink(String(req.params.id), auth.merchantId);
  if (!found) return fail(res, 404, 'LINK_NOT_FOUND', 'Link no encontrado.');
  const link = await refreshStatus(found);
  if (link.status === 'CANCELLED') return res.json(await ownerView(link));
  if (!['DRAFT', 'ACTIVE', 'ON_HOLD'].includes(link.status)) {
    return fail(res, 409, 'LINK_NOT_CANCELLABLE', link.status === 'PAID' ? 'Un cobro pagado no se cancela; solicita un reembolso.' : 'Este link ya está cerrado.');
  }
  await db.prepare("UPDATE payment_links SET status = 'CANCELLED', cancelled_at = ? WHERE id = ? AND status IN ('DRAFT', 'ACTIVE', 'ON_HOLD')").run(nowIso(), link.id);
  await paymentEvent(link.id, 'CANCELLED', { by: 'MERCHANT' });
  await annulCoupon(link);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'LINK_CANCELLED', target: link.id, result: 'OK', ip: clientIp(req), deviceId: auth.deviceId });
  res.json(await ownerView((await getLinkById(link.id))!));
});

/** Despachador de recordatorios programados vencidos (invocado por Railway Cron -> POST /api/v1/internal/reminders/dispatch). */
export async function dispatchDuePaymentReminders(): Promise<{ processed: number; sent: number; cancelled: number }> {
  const now = nowIso();
  const due = (await db
    .prepare("SELECT id, link_id, merchant_id FROM public.payment_reminders WHERE status = 'SCHEDULED' AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT 50")
    .all(now)) as Array<{ id: string; link_id: string; merchant_id: string }>;

  let sent = 0;
  let cancelled = 0;
  for (const r of due) {
    const found = await getLinkById(r.link_id);
    const link = found ? await refreshStatus(found) : null;
    if (!link || link.status !== 'ACTIVE') {
      await db.prepare("UPDATE public.payment_reminders SET status = 'CANCELLED' WHERE id = ?").run(r.id);
      cancelled += 1;
      continue;
    }
    const phoneDigits = String(link.customer_phone ?? '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
    if (phoneDigits.length === 9) {
      const msg = `Hola${link.customer_name ? ' ' + link.customer_name : ''}, te recordamos tu cobro pendiente de ${formatSoles(link.amount_cents)}${link.concept ? ' por ' + link.concept : ''}: ${payUrl(link.token)}`;
      await sendWhatsAppText(`+51${phoneDigits}`, msg);
    }
    await db.prepare("UPDATE public.payment_reminders SET status = 'SENT', sent_at = ? WHERE id = ?").run(nowIso(), r.id);
    sent += 1;
  }
  return { processed: due.length, sent, cancelled };
}
