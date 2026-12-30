// Rutas Kuota App v2 para el Comercio unificado:
//   - Validador Yape/Plin: ingesta idempotente en lote + deduplicación + conciliación con Agente (APK-001..005)
//   - Inicio v2 sin crédito (I1), Mis productos + intereses + suscripciones POS/Agente (M1–M3, P4)
//   - Detalle de venta (V2), Boletas automáticas de Kuota Payments (V7), Liquidaciones (L1), Facturas Kuota (P5)
//   - Formalización F1–F6, Datos/ubicación (P2), Facturación (P3), Cuenta de abono (F5/P6)
//   - Centro de notificaciones (P11) y Eliminación de cuenta ARCO Ley 29733 (APK-062)
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';
import { config } from '../security/config.js';
import { isLaunchFeatureEnabled } from '../security/launchFeatures.js';
import { encryptSecret, sha256Hex, randomToken } from '../security/crypto.js';
import { diditEnabled, DiditError } from '../integrations/didit.js';
import { pay360, pay360Enabled, Pay360Error } from '../integrations/pay360.js';
import { lookupReniecDni, namesMatchReniec, reniecEnabled } from '../integrations/reniec.js';
import { decodeBase64Image } from '../services/dniOcr.service.js';
import { startVerification } from '../services/kyc.service.js';
import { promoteMerchantToLevel1IfEligible, syncMerchantIdentityLevel2 } from '../services/identityLevel.service.js';
import { evaluateFaceMatch, revokeBiometricConsent } from '../services/faceMatch.service.js';
import { faceMatchEnabled } from '../integrations/faceVision.js';
import { recordLegalConsent } from './legal.routes.js';
import { checkPin, revokeAllRefreshTokens, revokeBiometricKeys, revokeIdentityTokens, revokeSessions } from '../security/auth.js';
import { audit } from '../security/audit.js';
import { checkCci } from '../security/cci.js';
import { rateLimit } from '../security/guards.js';
import { clientIp, fail } from '../security/http.js';
import { avatarUrl } from '../security/links.js';
import { getMerchantProfile } from '../security/merchantContext.js';
import { AGENT_PLANS, getEarlyAdopterPromo, PLANS, TRADITIONAL_POS_FEE_PCT, agentPlanOf, computeFees, planOf, withIgv } from '../security/pricing.js';
import { RUC_IN_REVIEW, RUC_NOT_YOURS, rucOwnership } from '../security/rucOwnership.js';
import { addHours, formatSoles, limaDate, limaDayStart, nowIso, parseTime } from '../security/time.js';
import { sunatService } from '../services/sunat.service.js';
import { sendWhatsAppText } from '../integrations/messaging.js';
import { sendMerchantWhatsAppText } from './agent.routes.js';
import { isValidPublicOseUrl, oseConfigured, renderBoletaHtml } from '../integrations/sunatBilling.js';
import { chargeRecurringSubscription, verifyBankAccountOwnership } from '../integrations/billingAndBank.js';
import { nextWorkshop, unreadCount } from './notifications.js';
import { classifyPaymentNotification } from '../security/paymentNotificationClassifier.js';
import { dailyCloseAndPushRouter } from './dailyCloseAndPush.routes.js';
import { dispatchMerchantPush } from '../services/pushNotification.service.js';
import { recordBankNotificationEntry } from '../services/reconciliation.service.js';
import { extractSecurityDigits } from '../services/cashierLink.service.js';
import { emitMerchantPayment, emitMerchantSync } from '../services/paymentEventsBus.js';

export const merchantV2Router = Router();
merchantV2Router.use(dailyCloseAndPushRouter);

const maskRuc = (v: unknown) => (typeof v === 'string' && v.length > 3 ? '•'.repeat(v.length - 3) + v.slice(-3) : null);

function classifyListenerSource(pkg: unknown, rawText: unknown, hint?: unknown): 'YAPE' | 'PLIN' | 'BANK' {
  if (hint === 'YAPE' || hint === 'PLIN' || hint === 'BANK') return hint;
  const combined = `${String(pkg ?? '')} ${String(rawText ?? '')}`.toLowerCase();
  if (combined.includes('yape')) return 'YAPE';
  if (combined.includes('plin') || combined.includes('interbank') || combined.includes('lukita')) return 'PLIN';
  return 'BANK';
}

const v2SensitiveLimiter = rateLimit({ name: 'merchant-v2-ops', windowMs: 60_000, max: 30 });

/** Neutraliza inyección de fórmulas CSV (CWE-1236: celdas que inician con =, +, -, @, tab o CR). */
function csvCell(v: unknown): string {
  const raw = String(v ?? '');
  const safe = /^[\s]*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function limaTodayPrefix(): string {
  return limaDate();
}

// ── 1. APK-001 / APK-002 / APK-003: Ingesta real e idempotente del Validador Yape/Plin ──────────
merchantV2Router.post('/sales/ingest', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rawEvents: Record<string, any>[] = Array.isArray(req.body?.events) ? req.body.events : [req.body ?? {}];
  if (!rawEvents.length || rawEvents.length > 50) {
    return fail(res, 422, 'BATCH_INVALID', 'Envía entre 1 y 50 eventos de pago por lote.');
  }

  const results: Array<{
    client_id: string | null;
    sale_id: string | null;
    status: 'VALIDATED' | 'DUPLICATE' | 'REJECTED';
    reconciled_agent_payment_id?: string | null;
    reason?: string;
  }> = [];

  for (const ev of rawEvents) {
    const amountCents = Math.round(Number(ev?.amount_cents));
    const clientId = typeof ev?.client_id === 'string' && ev.client_id.trim() ? ev.client_id.trim().slice(0, 80) : null;
    if (!Number.isFinite(amountCents) || amountCents <= 0 || amountCents > 100_000_000) {
      results.push({ client_id: clientId, sale_id: null, status: 'REJECTED', reason: 'AMOUNT_INVALID' });
      continue;
    }

    const appPackage = typeof ev?.app_package === 'string' ? ev.app_package.trim().slice(0, 80) : '';
    const rawText = typeof ev?.raw_text === 'string' ? ev.raw_text.trim().slice(0, 240) : '';
    const rawTitle = typeof ev?.title === 'string' ? ev.title.trim().slice(0, 120) : '';

    // Defensa en profundidad v3.5.2: valida en servidor que la notificación sea realmente un INGRESO recibido
    // y nunca un yapeo de pago saliente, pago de servicios, recarga, promo o solicitud de cobro.
    const classified = rawText || rawTitle ? classifyPaymentNotification(rawTitle, rawText, appPackage) : null;
    if (classified && classified.direction === 'OUTGOING') {
      results.push({ client_id: clientId, sale_id: null, status: 'REJECTED', reason: 'OUTGOING_PAYMENT' });
      continue;
    }
    if (classified && classified.direction === 'IGNORED') {
      results.push({ client_id: clientId, sale_id: null, status: 'REJECTED', reason: 'NOT_INCOMING_PAYMENT' });
      continue;
    }

    const source = classifyListenerSource(appPackage, rawText, ev?.channel ?? classified?.channel);
    const payerName =
      (typeof ev?.payer_name === 'string' && ev.payer_name.trim() ? ev.payer_name.trim().slice(0, 80) : null) ||
      (classified?.payerName ? classified.payerName.slice(0, 80) : null);
    const opRef =
      (typeof ev?.operation_ref === 'string' && ev.operation_ref.trim() ? ev.operation_ref.trim().slice(0, 40) : null) ||
      (classified?.operationRef ? classified.operationRef.slice(0, 40) : null);
    const rawTs = Number(ev?.device_timestamp);
    const minTs = Date.UTC(2020, 0, 1);
    const maxTs = Date.now() + 86_400_000;
    const tsMs = Number.isFinite(rawTs) && rawTs >= minTs && rawTs <= maxTs ? rawTs : Date.now();
    const bucket2m = Math.floor(tsMs / 120_000);
    const providedHash = typeof ev?.notification_hash === 'string' && ev.notification_hash.trim() ? ev.notification_hash.trim().slice(0, 64) : null;
    const dedupeHash =
      providedHash ||
      sha256Hex(`${merchant.id}|${source}|${amountCents}|${(opRef || payerName || rawText.slice(0, 40)).toLowerCase()}|${bucket2m}`);

    // Idempotencia por client_id (reintentos offline)
    if (clientId) {
      const existingByClient = (await db
        .prepare('SELECT id FROM sales WHERE merchant_id = ? AND client_id = ? LIMIT 1')
        .get(merchant.id, clientId)) as { id: string } | undefined;
      if (existingByClient) {
        results.push({ client_id: clientId, sale_id: existingByClient.id, status: 'DUPLICATE' });
        continue;
      }
    }

    // Deduplicación en servidor por hash o número de operación
    const existingByHash = (await db
      .prepare('SELECT id FROM sales WHERE merchant_id = ? AND (client_hash = ? OR (operation_ref IS NOT NULL AND operation_ref = ?)) LIMIT 1')
      .get(merchant.id, dedupeHash, opRef ?? '__NONE__')) as { id: string } | undefined;
    if (existingByHash) {
      results.push({ client_id: clientId, sale_id: existingByHash.id, status: 'DUPLICATE' });
      continue;
    }

    const occurredIso = new Date(tsMs).toISOString();
    const label = source === 'YAPE' ? 'Yape' : source === 'PLIN' ? 'Plin' : 'Transferencia';
    const concept = payerName ? `Pago ${label} de ${payerName}` : `Pago ${label} validado`;

    // Conciliación automática: si existe un cobro pendiente del Agente WhatsApp por el mismo monto,
    // pasa de Pendiente → Validada sin duplicar la venta en V1.
    const pendingAgent = (await db
      .prepare(
        `SELECT * FROM agent_payment_requests
         WHERE merchant_id = ? AND status = 'PENDING' AND method = 'YAPE_PLIN_QR' AND amount_cents = ?
         ORDER BY created_at ASC LIMIT 1`
      )
      .get(merchant.id, amountCents)) as Record<string, any> | undefined;

    let saleId: string;
    let reconciledAgent: Record<string, any> | undefined;
    try {
      if (pendingAgent?.id) {
        // M3: Reclamar atómicamente el cobro pendiente para evitar carreras concurrentes.
        const claimed = (
          await db
            .prepare("UPDATE agent_payment_requests SET status = 'VALIDATED', resolved_at = ? WHERE id = ? AND status = 'PENDING'")
            .run(occurredIso, pendingAgent.id)
        ).changes;
        if (claimed === 1) reconciledAgent = pendingAgent;
      }

      if (reconciledAgent?.sale_id) {
        saleId = reconciledAgent.sale_id;
        await db
          .prepare(
            `UPDATE sales
             SET source = ?, client_id = coalesce(client_id, ?), client_hash = ?, operation_ref = coalesce(operation_ref, ?),
                 payer_name = coalesce(?, payer_name), status = 'VALIDATED', verified = 1, occurred_at = ?
             WHERE id = ? AND merchant_id = ?`
          )
          .run(source, clientId, dedupeHash, opRef, payerName, occurredIso, saleId, merchant.id);
      } else {
        saleId = 'sale_' + uuidv4().substring(0, 10);
        await db
          .prepare(
            `INSERT INTO sales (id, merchant_id, client_id, client_hash, source, amount_cents, concept, operation_ref, payer_name, channel_type, status, verified, occurred_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'VALIDATED', 1, ?)`
          )
          .run(saleId, merchant.id, clientId, dedupeHash, source, amountCents, concept, opRef, payerName, reconciledAgent ? 'ONLINE' : 'PHYSICAL', occurredIso);
      }
    } catch (e: any) {
      if (e?.code === '23505') {
        results.push({ client_id: clientId, sale_id: null, status: 'DUPLICATE' });
        continue;
      }
      throw e;
    }

    // v3.9 · Push inmediato (< 100 ms) por SSE hacia Caja en Vivo (/caja/:token)
    emitMerchantPayment(merchant.id, {
      id: saleId,
      amount_cents: amountCents,
      source,
      payer_name: payerName,
      concept,
      operation_ref: opRef,
      security_code: extractSecurityDigits(opRef),
      occurred_at: occurredIso
    });

    // v5.4 · Cruce automático en tiempo real contra vouchers de WhatsApp y estados de cuenta
    await recordBankNotificationEntry({
      merchantId: merchant.id,
      saleId,
      channel: source === 'YAPE' || source === 'PLIN' ? source : 'BANK',
      amountCents,
      operationRef: opRef,
      securityCode: extractSecurityDigits(opRef),
      payerName,
      description: rawText || concept,
      occurredAt: occurredIso
    });

    if (reconciledAgent) {
      await db.prepare('UPDATE agent_payment_requests SET sale_id = ? WHERE id = ?').run(saleId, reconciledAgent.id);
      if (reconciledAgent.conversation_id) {
        const confirmText = `Recibimos tu pago de ${formatSoles(amountCents)}. ¡Gracias por tu compra!`;
        await db
          .prepare("UPDATE agent_conversations SET status = 'PAID', last_message = ?, last_message_at = ? WHERE id = ?")
          .run(confirmText, occurredIso, reconciledAgent.conversation_id);
        await db
          .prepare("INSERT INTO agent_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, 'AGENT', ?, ?)")
          .run('amsg_' + uuidv4().substring(0, 10), reconciledAgent.conversation_id, confirmText, occurredIso);
        if (reconciledAgent.customer_phone) {
          const agCfg = (await db
            .prepare('SELECT wa_provider, meta_phone_number_id, meta_access_token_enc FROM agent_configs WHERE merchant_id = ?')
            .get(merchant.id)) as Record<string, any> | undefined;
          await sendMerchantWhatsAppText(agCfg, String(reconciledAgent.customer_phone), confirmText);
        }
      }
    }

    // Pre-scoring silencioso (Fase 4): registra señal de venta verificada sin mostrar score en v2.
    await db
      .prepare("INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, 'VERIFIED_SALE', 5, ?)")
      .run('sev_' + uuidv4().substring(0, 10), merchant.id, saleId);
    await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + 5) WHERE merchant_id = ?').run(merchant.id);

    // Notificación para bandeja P11, aviso V6 y push remoto FCM (si está activo).
    const verb = source === 'YAPE' ? 'Te yapearon' : source === 'PLIN' ? 'Te plinearon' : 'Recibiste';
    const ntfTitle = `${verb} ${formatSoles(amountCents)} · Validado`;
    const ntfBody = payerName ? `Pagador: ${payerName}${opRef ? ` · Op. ${opRef}` : ''}` : 'Detectado automáticamente por el validador.';
    await db
      .prepare("INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'PAYMENT_VALIDATED', ?, ?, ?, ?)")
      .run('ntf_' + uuidv4().substring(0, 10), merchant.id, ntfTitle, ntfBody, saleId, occurredIso);
    void dispatchMerchantPush(merchant.id, {
      kind: 'PAYMENT_VALIDATED',
      title: ntfTitle,
      body: ntfBody,
      refId: saleId,
      openTab: 'ventas'
    }).catch(() => {});

    results.push({
      client_id: clientId,
      sale_id: saleId,
      status: 'VALIDATED',
      reconciled_agent_payment_id: reconciledAgent?.id ?? null
    });
  }

  res.status(201).json({ processed: results.length, results });
});

// ── 1B. APK-015 · Exportar / compartir reporte de ventas (CSV + resumen WhatsApp) ─────────────
merchantV2Router.get('/sales/export', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const period = String(req.query.period || 'month');
  const now = Date.now();
  const cutoffIso =
    period === 'today'
      ? limaDayStart().toISOString()
      : period === 'week'
        ? new Date(now - 7 * 86400_000).toISOString()
        : period === 'month'
          ? new Date(now - 30 * 86400_000).toISOString()
          : '1970-01-01T00:00:00.000Z';

  const rows = (await db
    .prepare(
      `SELECT id, occurred_at, source, channel_type, amount_cents, payer_name, concept, operation_ref, status, boleta_number
       FROM sales
       WHERE merchant_id = ? AND occurred_at >= ? AND coalesce(status, 'VALIDATED') NOT IN ('CANCELLED', 'PENDING', 'VOIDED')
       ORDER BY occurred_at DESC LIMIT 500`
    )
    .all(merchant.id, cutoffIso)) as Array<Record<string, any>>;

  const totalCents = rows.reduce((a, r) => a + Number(r.amount_cents || 0), 0);
  const avgCents = rows.length > 0 ? Math.round(totalCents / rows.length) : 0;

  const header = 'Fecha,Canal,Tipo,Monto_PEN,Cliente,Concepto,Referencia,Estado,Boleta';
  const lines = rows.map((r) =>
    [
      r.occurred_at,
      r.source,
      r.channel_type || 'PHYSICAL',
      (Number(r.amount_cents || 0) / 100).toFixed(2),
      r.payer_name || '',
      r.concept || '',
      r.operation_ref || '',
      r.status || 'VALIDATED',
      r.boleta_number || ''
    ]
      .map(csvCell)
      .join(',')
  );

  const csv = [header, ...lines].join('\n');
  const whatsappSummary = `Reporte de ventas Kuota (${merchant.business_name || 'Mi comercio'} · ${period}): ${rows.length} ventas por ${formatSoles(totalCents)} (ticket promedio ${formatSoles(avgCents)}).`;

  res.json({
    period,
    filename: `kuota-ventas-${period}-${limaTodayPrefix()}.csv`,
    totals: { count: rows.length, total_cents: totalCents, avg_ticket_cents: avgCents },
    whatsapp_summary: whatsappSummary,
    csv
  });
});

// ── 2. V2 · Detalle de venta (incluye boleta automática y coincidencia con Mi catálogo V5) ───
merchantV2Router.get('/sales/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const sale = (await db
    .prepare('SELECT * FROM sales WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!sale) return fail(res, 404, 'SALE_NOT_FOUND', 'Venta no encontrada.');

  const boleta = sale.boleta_number
    ? await db.prepare('SELECT * FROM electronic_receipts WHERE number = ? AND merchant_id = ?').get(sale.boleta_number, merchant.id)
    : await db.prepare('SELECT * FROM electronic_receipts WHERE sale_id = ? AND merchant_id = ? LIMIT 1').get(sale.id, merchant.id);

  // V2: buscar producto coincidente en Mi catálogo (V5) por concepto o precio exacto.
  const catalog = (await db
    .prepare('SELECT id, name, price_cents FROM products WHERE merchant_id = ? AND deleted_at IS NULL ORDER BY is_frequent DESC, sort_order ASC LIMIT 50')
    .all(merchant.id)) as Array<{ id: string; name: string; price_cents: number }>;
  const conceptLower = String(sale.concept || '').toLowerCase();
  let matchedProduct =
    catalog.find((p) => {
      const n = p.name.toLowerCase().trim();
      return n.length >= 3 && conceptLower.includes(n);
    }) ?? null;
  if (!matchedProduct && Number(sale.amount_cents) > 0) {
    const byPrice = catalog.filter((p) => Number(p.price_cents) === Number(sale.amount_cents));
    if (byPrice.length === 1) matchedProduct = byPrice[0];
  }

  res.json({
    ...sale,
    matched_product: matchedProduct ? { id: matchedProduct.id, name: matchedProduct.name, price_cents: matchedProduct.price_cents } : null,
    boleta: boleta ?? null
  });
});

// ── 3. V5 · Mi catálogo (actualizar y borrar lógico; tope de 50 productos APK-058) ────────────
merchantV2Router.patch('/products/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const existing = (await db
    .prepare('SELECT * FROM products WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!existing) return fail(res, 404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.');
  const name = typeof req.body?.name === 'string' && req.body.name.trim().length >= 2 ? req.body.name.trim().slice(0, 80) : existing.name;
  const priceCents =
    Number.isFinite(Number(req.body?.price_cents)) && Number(req.body.price_cents) > 0 && Number(req.body.price_cents) <= 100_000_000
      ? Math.round(Number(req.body.price_cents))
      : existing.price_cents;
  const barcode =
    req.body?.barcode !== undefined
      ? typeof req.body.barcode === 'string' && req.body.barcode.trim().length > 0
        ? req.body.barcode.trim().slice(0, 48)
        : null
      : existing.barcode ?? null;
  const stock =
    req.body?.stock !== undefined
      ? req.body.stock === null || req.body.stock === ''
        ? null
        : Math.max(0, Math.min(999_999, Math.floor(Number(req.body.stock) || 0)))
      : existing.stock ?? null;
  await db.tx(async () => {
    await db
      .prepare('UPDATE products SET name = ?, price_cents = ?, barcode = ?, stock = ?, updated_at = utc_now_text() WHERE id = ? AND merchant_id = ?')
      .run(name, priceCents, barcode, stock, existing.id, merchant.id);
    if (req.body?.stock !== undefined) {
      await db
        .prepare('UPDATE store_products SET stock = ?, updated_at = utc_now_text() WHERE product_id = ? AND merchant_id = ?')
        .run(stock, existing.id, merchant.id);
    }
  });
  const src = req.headers['x-kuota-client'] === 'studio' ? 'studio' : 'app';
  emitMerchantSync(String(merchant.id), 'catalog', 'product.updated', String(existing.id), src);
  res.json({ id: existing.id, name, price_cents: priceCents, barcode, stock });
});

merchantV2Router.delete('/products/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const upd = await db
    .prepare('UPDATE products SET deleted_at = utc_now_text() WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL')
    .run(req.params.id, merchant.id);
  if (upd.changes === 0) return fail(res, 404, 'PRODUCT_NOT_FOUND', 'Producto no encontrado.');
  const src = req.headers['x-kuota-client'] === 'studio' ? 'studio' : 'app';
  emitMerchantSync(String(merchant.id), 'catalog', 'product.deleted', String(req.params.id), src);
  res.status(204).end();
});

// ── 4. V7 · Boletas electrónicas generadas automáticamente por Kuota Payments ─────────────────
merchantV2Router.get('/boletas', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const isFormal = merchant.ruc_verified === true;
  if (!isFormal) {
    return res.json({ ruc_required: true, items: [] });
  }
  const items = await db
    .prepare('SELECT * FROM electronic_receipts WHERE merchant_id = ? ORDER BY issued_at DESC LIMIT 100')
    .all(merchant.id);
  res.json({ ruc_required: false, series: merchant.billing_series || 'B001', items });
});

merchantV2Router.get('/boletas/:id/pdf', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Solo los comercios formales tienen boletas electrónicas.');
  const bol = (await db
    .prepare('SELECT * FROM electronic_receipts WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!bol) return fail(res, 404, 'BOLETA_NOT_FOUND', 'Boleta no encontrada.');
  const html = renderBoletaHtml({
    number: String(bol.number),
    merchant_name: String(bol.issuer_name || merchant.business_name || 'Comercio Kuota'),
    merchant_ruc: String(bol.issuer_ruc || merchant.ruc || ''),
    merchant_address: merchant.address || null,
    customer_name: bol.customer_name || null,
    concept: String(bol.concept || 'Venta Kuota Payments'),
    amount_cents: Number(bol.amount_cents || 0),
    issued_at: String(bol.issued_at || nowIso()),
    status: String(bol.provider_status || 'SIMULADA_SANDBOX'),
    sunat_hash: bol.sunat_hash || null
  });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'");
  res.send(html);
});

merchantV2Router.post('/boletas/:id/resend', v2SensitiveLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Solo los comercios formales tienen boletas electrónicas.');
  const bol = (await db
    .prepare('SELECT * FROM electronic_receipts WHERE id = ? AND merchant_id = ?')
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!bol) return fail(res, 404, 'BOLETA_NOT_FOUND', 'Boleta no encontrada.');
  await db.prepare('UPDATE electronic_receipts SET sent_via_whatsapp = TRUE WHERE id = ?').run(bol.id);
  const msg = `Hola ${bol.customer_name || ''}, aquí tienes tu boleta electrónica ${bol.number} de ${bol.issuer_name} (RUC ${bol.issuer_ruc}) por ${formatSoles(bol.amount_cents)}.${bol.pdf_url ? ` PDF: ${bol.pdf_url}` : ''}`;
  const phone = String(bol.customer_phone || '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  let delivery: { delivered: boolean; provider: string } = { delivered: false, provider: 'SANDBOX' };
  if (phone.length === 9) {
    const agentCfg = (await db.prepare('SELECT * FROM agent_configs WHERE merchant_id = ?').get(merchant.id)) as Record<string, any> | undefined;
    const wa = await sendMerchantWhatsAppText(agentCfg, `+51${phone}`, msg);
    delivery = { delivered: wa.delivered, provider: wa.provider };
  }
  res.json({
    sent: true,
    number: bol.number,
    delivered: delivery.delivered,
    delivery_provider: delivery.provider,
    whatsapp_url: `https://wa.me/${phone.length === 9 ? '51' + phone : ''}?text=${encodeURIComponent(msg)}`
  });
});

// ── 5. L1 · Liquidaciones (abonos 48 h de Kuota Payments, estados rechazo/devolución y CSV) ────
async function buildMerchantSettlements(merchant: Record<string, any>) {
  const rows = (await db
    .prepare(
      `SELECT id, amount_cents, concept, operation_ref, occurred_at
       FROM sales
       WHERE merchant_id = ? AND source IN ('PAYMENT_LINK', 'AGENT_POS') AND verified = 1
       ORDER BY occurred_at DESC LIMIT 100`
    )
    .all(merchant.id)) as Array<{ id: string; amount_cents: number; concept: string | null; operation_ref: string | null; occurred_at: string }>;

  const payoutEvents = (await db
    .prepare('SELECT sale_id, status, reason, destination_masked, occurred_at FROM payout_events WHERE merchant_id = ? ORDER BY occurred_at DESC LIMIT 200')
    .all(merchant.id)) as Array<{ sale_id: string | null; status: string; reason: string | null; destination_masked: string | null; occurred_at: string }>;

  const latestBySale = new Map<string, { status: string; reason: string | null; destination_masked: string | null; occurred_at: string }>();
  for (const ev of payoutEvents) {
    if (ev.sale_id && !latestBySale.has(ev.sale_id)) {
      latestBySale.set(ev.sale_id, ev);
    }
  }

  const now = Date.now();
  const slaMs = config.settlementEstimatedHours * 3600_000;
  let pending48h = 0;

  const items = rows.map((r) => {
    const f = computeFees(r.amount_cents, config.feeBps);
    const occurredMs = Date.parse(r.occurred_at) || now;
    const eta = new Date(occurredMs + slaMs).toISOString();
    const ev = latestBySale.get(r.id);

    let status: 'PROGRAMADO' | 'ABONADO' | 'RECHAZADO' | 'DEVUELTO';
    if (ev?.status === 'REJECTED') status = 'RECHAZADO';
    else if (ev?.status === 'RETURNED') status = 'DEVUELTO';
    else if (ev?.status === 'SETTLED') status = 'ABONADO';
    else status = config.sandboxEnabled && now - occurredMs >= slaMs ? 'ABONADO' : 'PROGRAMADO';

    if (status === 'PROGRAMADO') pending48h += f.net;
    const defaultDest = merchant.settlement_account_masked
      ? `${merchant.settlement_bank || 'Banco'} · ${merchant.settlement_account_masked}`
      : 'Sin cuenta configurada';

    return {
      sale_id: r.id,
      concept: r.concept ?? 'Cobro Kuota Payments',
      operation_ref: r.operation_ref,
      occurred_at: r.occurred_at,
      eta_at: eta,
      gross_cents: r.amount_cents,
      fee_cents: f.fee,
      igv_cents: f.igv,
      net_cents: f.net,
      destination_account: ev?.destination_masked || defaultDest,
      status,
      rejection_reason: ev?.reason ?? null
    };
  });

  return { pending48h, items };
}

merchantV2Router.get('/settlements/export', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Solo los comercios formales tienen liquidaciones.');
  const { items } = await buildMerchantSettlements(merchant);
  const header = 'Fecha,Venta_ID,Concepto,Referencia,Bruto_PEN,Comision_PEN,IGV_PEN,Neto_PEN,Cuenta_Destino,Estado,Motivo';
  const lines = items.map((it) =>
    [
      it.occurred_at,
      it.sale_id,
      it.concept,
      it.operation_ref || '',
      (it.gross_cents / 100).toFixed(2),
      (it.fee_cents / 100).toFixed(2),
      (it.igv_cents / 100).toFixed(2),
      (it.net_cents / 100).toFixed(2),
      it.destination_account,
      it.status,
      it.rejection_reason || ''
    ]
      .map(csvCell)
      .join(',')
  );
  res.json({
    filename: `kuota-liquidaciones-${limaTodayPrefix()}.csv`,
    count: items.length,
    total_net_cents: items.reduce((a, x) => a + x.net_cents, 0),
    csv: [header, ...lines].join('\n')
  });
});

merchantV2Router.get('/settlements', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) {
    return res.json({ ruc_required: true, destination_account: null, pending_48h_cents: 0, items: [] });
  }
  const { pending48h, items } = await buildMerchantSettlements(merchant);

  res.json({
    ruc_required: false,
    destination_account: merchant.settlement_account_masked
      ? `${merchant.settlement_bank || 'Banco'} · ${merchant.settlement_account_masked}`
      : null,
    pending_48h_cents: pending48h,
    items
  });
});

merchantV2Router.get('/kuota-invoices', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const subs = (await db
    .prepare('SELECT * FROM merchant_subscriptions WHERE merchant_id = ? ORDER BY started_at DESC LIMIT 24')
    .all(merchant.id)) as Array<Record<string, any>>;

  const posSales = (await db
    .prepare("SELECT count(*) AS n, coalesce(sum(amount_cents), 0) AS total FROM sales WHERE merchant_id = ? AND source IN ('PAYMENT_LINK', 'AGENT_POS') AND verified = 1")
    .get(merchant.id)) as { n: number; total: number };

  const items: Array<Record<string, any>> = subs.map((s, idx) => ({
    id: `inv_sub_${s.id}`,
    number: `F001-${String(idx + 1).padStart(6, '0')}`,
    kind: 'SUSCRIPCION',
    description: `Suscripción ${s.product_code === 'KUOTA_POS' ? 'Kuota POS' : 'Agente WhatsApp'} (${s.plan_code} · ${s.billing_cycle === 'ANNUAL' ? 'Anual' : 'Mensual'})`,
    amount_cents: s.price_cents,
    status: s.billing_mode === 'SIMULATED_SANDBOX' ? 'SIMULADO_SANDBOX' : 'EMITIDA',
    issued_at: s.started_at
  }));

  if (Number(posSales?.n || 0) > 0) {
    const f = computeFees(Number(posSales.total), config.feeBps);
    items.unshift({
      id: `inv_comm_${merchant.id}`,
      number: `F001-${String(items.length + 1).padStart(6, '0')}`,
      kind: 'COMISIONES',
      description: `Comisiones Kuota Payments (${posSales.n} cobros validados)`,
      amount_cents: f.fee,
      status: config.sandboxEnabled ? 'SIMULADO_SANDBOX' : 'EMITIDA',
      issued_at: nowIso()
    });
  }

  res.json({ items });
});

// ── 6. I1 · Inicio v2 del Comercio (sin crédito, centrado en ventas hoy y productos) ──────────
merchantV2Router.get('/v2/home', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const user = (await db.prepare('SELECT first_name FROM users WHERE id = ?').get(merchant.user_id)) as { first_name: string | null } | undefined;
  const avatar = (await db.prepare('SELECT token FROM merchant_avatars WHERE merchant_id = ?').get(merchant.id)) as { token: string } | undefined;
  const isFormal = merchant.ruc_verified === true;

  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Lima' }).format(new Date())) % 24;
  const greeting = hour < 12 ? 'Buenos días' : hour < 19 ? 'Buenas tardes' : 'Buenas noches';

  const allSales = (await db
    .prepare(
      `SELECT id, source, amount_cents, concept, payer_name, channel_type, status, boleta_number, verified, occurred_at
       FROM sales
       WHERE merchant_id = ? AND coalesce(status, 'VALIDATED') NOT IN ('CANCELLED', 'VOIDED')
       ORDER BY occurred_at DESC LIMIT 100`
    )
    .all(merchant.id)) as Array<Record<string, any>>;

  const dayStartMs = limaDayStart().getTime();
  const dayEndMs = dayStartMs + 86_400_000;
  let todayTotal = 0;
  let todayCount = 0;
  let yapePlinCents = 0;
  let posCents = 0;
  let agentCents = 0;
  let pending48hCents = 0;

  const now = Date.now();
  const slaMs = config.settlementEstimatedHours * 3600_000;

  for (const s of allSales) {
    const isVal = s.verified === 1 || s.status === 'VALIDATED';
    const occ = String(s.occurred_at || '');
    const ms = parseTime(occ)?.getTime() ?? now;
    const isToday = ms >= dayStartMs && ms < dayEndMs;
    if (isToday && isVal) {
      todayTotal += Number(s.amount_cents || 0);
      todayCount += 1;
      if (s.source === 'YAPE' || s.source === 'PLIN' || s.source === 'BANK') yapePlinCents += Number(s.amount_cents || 0);
      else if (s.source === 'PAYMENT_LINK') posCents += Number(s.amount_cents || 0);
      else if (s.source === 'AGENT_QR' || s.source === 'AGENT_POS') agentCents += Number(s.amount_cents || 0);
    }
    if (isFormal && isVal && (s.source === 'PAYMENT_LINK' || s.source === 'AGENT_POS')) {
      if (now - ms < slaMs) pending48hCents += computeFees(Number(s.amount_cents || 0), config.feeBps).net;
    }
  }

  const agentCfg = (await db.prepare('SELECT active, paused FROM agent_configs WHERE merchant_id = ?').get(merchant.id)) as { active: boolean; paused: boolean } | undefined;
  const activeSubs = (await db
    .prepare("SELECT product_code, plan_code FROM merchant_subscriptions WHERE merchant_id = ? AND status = 'ACTIVE'")
    .all(merchant.id)) as Array<{ product_code: string; plan_code: string }>;

  const posActive = isFormal && (merchant.payments_active === true || activeSubs.some((s) => s.product_code === 'KUOTA_POS'));
  const agentActive = Boolean(agentCfg?.active || activeSubs.some((s) => s.product_code === 'SALES_AGENT'));
  const storeRow = (await db.prepare('SELECT active, slug FROM merchant_stores WHERE merchant_id = ?').get(merchant.id)) as { active: boolean; slug: string } | undefined;
  const cashbackRow = (await db.prepare('SELECT balance_cents FROM merchant_cashback_wallets WHERE merchant_id = ?').get(merchant.id)) as { balance_cents: number } | undefined;
  const supplierRow = (await db.prepare('SELECT active FROM network_suppliers WHERE merchant_id = ?').get(merchant.id)) as { active: boolean } | undefined;
  const storeActive = Boolean(isFormal && storeRow?.active);
  // Productos activos: Validador + (POS si activo) + (Agente si activo) + (Tienda si activa) + BNPL diario + Crédito por niveles
  const activeProductsCount = 3 + (posActive ? 1 : 0) + (agentActive ? 1 : 0) + (storeActive ? 1 : 0);

  res.json({
    greeting_prefix: greeting,
    greeting_name: user?.first_name || String(merchant.full_name || '').split(' ')[0] || 'Comercio',
    business_name: merchant.business_name || 'Mi Negocio',
    avatar_url: avatarUrl(avatar?.token),
    is_formal: isFormal,
    ruc: isFormal ? merchant.ruc : null,
    ruc_masked: isFormal ? maskRuc(merchant.ruc) : null,
    ruc_review_status: merchant.ruc_review_status ?? null,
    pos_active: posActive,
    agent_active: agentActive,
    store_active: storeActive,
    store_slug: storeActive ? storeRow?.slug ?? null : null,
    cashback_balance_cents: Number(cashbackRow?.balance_cents || 0),
    is_network_supplier: Boolean(supplierRow?.active),
    today_sales: {
      total_cents: todayTotal,
      count: todayCount,
      by_channel: {
        yape_plin_cents: yapePlinCents,
        pos_cents: posCents,
        agent_cents: agentCents
      },
      pending_48h_cents: isFormal ? pending48hCents : 0
    },
    products_summary: {
      active_count: activeProductsCount,
      available_count: Math.max(0, 6 - activeProductsCount),
      upcoming_count: 0
    },
    recent_sales: allSales.slice(0, 5),
    workshop: nextWorkshop(),
    unread_notifications: await unreadCount(merchant.id)
  });
});

// ── 7. M1 / M2 / M3 · Mis productos, intereses "Avísame" y suscripciones ──────────────────────
merchantV2Router.get('/v2/products', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const isFormal = merchant.ruc_verified === true;
  const interests = (await db.prepare('SELECT product_code FROM product_interests WHERE merchant_id = ?').all(merchant.id)) as Array<{ product_code: string }>;
  const interestSet = new Set(interests.map((i) => i.product_code));
  const subs = (await db
    .prepare("SELECT * FROM merchant_subscriptions WHERE merchant_id = ? AND status = 'ACTIVE'")
    .all(merchant.id)) as Array<Record<string, any>>;
  const agentCfg = (await db.prepare('SELECT active FROM agent_configs WHERE merchant_id = ?').get(merchant.id)) as { active: boolean } | undefined;
  const storeRow = (await db.prepare('SELECT active, slug FROM merchant_stores WHERE merchant_id = ?').get(merchant.id)) as { active: boolean; slug: string } | undefined;

  const posSub = subs.find((s) => s.product_code === 'KUOTA_POS');
  const agentSub = subs.find((s) => s.product_code === 'SALES_AGENT');
  const posActive = isFormal && (merchant.payments_active === true || !!posSub);
  const agentActive = Boolean(agentCfg?.active || agentSub);
  const storeActive = Boolean(isFormal && storeRow?.active);

  const products = [
    {
      code: 'AGENTIC_STORE',
      name: 'Tienda Agentic Commerce',
      tagline: 'Escanea productos con cámara IA, sincroniza tu catálogo y vende a personas y agentes (UCP + MCP) con 360 Pay.',
      phase: 1,
      status: !isFormal ? 'REQUIRES_RUC' : storeActive ? 'ACTIVE' : 'AVAILABLE',
      chip: !isFormal ? 'Catálogo IA libre · Web con RUC' : storeActive ? 'Activa' : 'Disponible',
      action: !isFormal ? 'FORMALIZE' : storeActive ? 'CONFIGURE' : 'ACTIVATE',
      audience: 'Catálogo con cámara IA para todos · Publicación web y 360 Pay con RUC',
      pricing_summary: 'Escáner IA incluido · Plan Tienda + Agente con 1 % + IGV por cobro 360 Pay',
      requirements: 'Cámara del celular para escanear productos · RUC para cobros 360 Pay',
      bullets: [
        'Toma foto a cualquier producto: la IA lo reconoce, sugiere precio/categoría y lo agrega a tu catálogo tras tu confirmación.',
        'Protocolos abiertos UCP y MCP: vende en la Red de Comercios Kuota, WhatsApp, ChatGPT y Claude.',
        'Cobro directo con 360 Pay en 48 h hábiles (cero custodia de Kuota) y boleta electrónica automática.'
      ],
      interest_saved: interestSet.has('AGENTIC_STORE')
    },
    {
      code: 'VALIDATOR',
      name: 'Validador Yape y Plin',
      tagline: 'Registra cada Yape o Plin recibido y lo valida con sonido.',
      phase: 1,
      status: 'ACTIVE',
      chip: 'Activo',
      action: 'CONFIGURE',
      audience: 'Comercios informales y formales',
      pricing_summary: 'Gratis',
      requirements: 'Permiso de notificaciones en Android',
      bullets: [
        'Lee solo notificaciones de Yape, Plin y bancos peruanos.',
        'Valida cada depósito en tiempo real con alerta sonora.',
        'Alimenta tu historial de ventas sin escribir nada a mano.'
      ],
      interest_saved: false
    },
    {
      code: 'KUOTA_POS',
      name: 'Kuota POS',
      tagline: 'Cobra con tarjeta al 1 % + IGV, liquidación en 48 h hábiles y boleta automática.',
      phase: 1,
      status: !isFormal ? 'REQUIRES_RUC' : posActive ? 'ACTIVE' : 'AVAILABLE',
      chip: !isFormal ? 'Requiere RUC' : posActive ? 'Activo' : 'Disponible',
      action: !isFormal ? 'FORMALIZE' : posActive ? 'CONFIGURE' : 'ACTIVATE',
      audience: 'Solo comercios formales (RUC 10 o 20)',
      pricing_summary: getEarlyAdopterPromo().active
        ? 'Freemium S/ 0 · Basic/Pro S/ 0 suscripción en dic. (Early Adopter) + 1 % por cobro'
        : 'Freemium S/ 0 (3 ventas/día) · Basic S/ 80 · Pro S/ 120 + IGV + 1 % por cobro',
      requirements: 'RUC activo y habido en SUNAT + cuenta bancaria',
      bullets: [
        'Freemium S/ 0 (3 ventas/día), Basic hasta S/ 5,000/tx y Pro sin tope + cobranza masiva.',
        'Comisión del 1 % + IGV frente al 3.45 % de los POS tradicionales.',
        'Liquidación en 48 h hábiles, validación Yape/Plin unificada y boleta electrónica automática.'
      ],
      early_adopter_promo: getEarlyAdopterPromo(),
      active_plan: posSub?.plan_code ?? (posActive ? merchant.plan || 'BASIC' : null),
      plans: Object.values(PLANS).map((p) => {
        const promo = getEarlyAdopterPromo();
        return {
          ...p,
          price_with_igv_cents: withIgv(p.price_cents),
          effective_price_cents: promo.active ? 0 : p.price_cents,
          effective_price_with_igv_cents: promo.active ? 0 : withIgv(p.price_cents),
          promo_badge: promo.active && p.price_cents > 0 ? promo.badge : null
        };
      }),
      interest_saved: false
    },
    {
      code: 'SALES_AGENT',
      name: 'Agente de venta WhatsApp',
      tagline: 'Atiende clientes, confirma pagos y concilia ventas físicas y online.',
      phase: 2,
      status: agentActive ? 'ACTIVE' : 'AVAILABLE',
      chip: agentActive ? 'Activo' : 'Disponible',
      action: agentActive ? 'CONFIGURE' : 'ACTIVATE',
      audience: 'Informales (QR Yape/Plin) y formales (QR + Kuota Payments)',
      pricing_summary: 'Desde S/ 17 al mes (US$ 5)',
      requirements: 'WhatsApp del negocio y Mi catálogo',
      bullets: [
        'Responde pedidos por WhatsApp y envía el cobro correspondiente.',
        'Confirma al cliente apenas llega el pago por el validador o Kuota Payments.',
        'Concilia automáticamente ventas físicas y online en un solo lugar.'
      ],
      active_plan: agentSub?.plan_code ?? (agentActive ? 'AGENT_QR' : null),
      plans: Object.values(AGENT_PLANS),
      interest_saved: false
    },
    {
      code: 'BNPL_DAILY',
      name: 'BNPL diario 0% + Cashback 2.5%',
      tagline: 'Compra mercadería hoy y paga al 0% en tus días de gracia (1 → 2 → 3 → 7 días).',
      phase: 4,
      status: 'ACTIVE',
      chip: 'Activo',
      action: 'CONFIGURE',
      audience: 'Comercios informales y formales (montos mayores con RUC)',
      pricing_summary: '0% dentro de tus días de gracia · 5% bimensual si se extiende',
      requirements: 'Historial de ventas validadas en Kuota',
      bullets: [
        'Arranca con 1 día a 0% y crece hasta 7 días a 0% con pagos puntuales.',
        'Aplica tu Cashback 2.5% en la Red de Proveedores con descuento extra.',
        'También puedes activar tu comercio como proveedor mayorista de la red.'
      ],
      interest_saved: interestSet.has('BNPL_DAILY')
    },
    {
      code: 'LEVEL_CREDIT',
      name: 'Crédito por niveles',
      tagline: 'Línea rotativa en 6 niveles con tasa transparente (TEA/TCEA regulada BCRP).',
      phase: 4,
      status: 'ACTIVE',
      chip: 'Activo',
      action: 'CONFIGURE',
      audience: 'Comercios informales y formales (montos mayores con RUC)',
      pricing_summary: 'Hasta S/ 5,000 en cuotas con proveedores de la red Kuota',
      requirements: 'Ventas validadas registradas en Kuota y score crediticio',
      bullets: [
        'Simula tus cuotas y TEA/TCEA real antes de confirmar con tu PIN.',
        'Sube de nivel pagando puntual y desbloquea mayores líneas y menor inicial.',
        'Compra mercadería a proveedores afiliados o a comercios de la red Kuota.'
      ],
      interest_saved: interestSet.has('LEVEL_CREDIT')
    }
  ];

  const visibleProducts = isLaunchFeatureEnabled('credit')
    ? products
    : products.filter((p) => p.code !== 'BNPL_DAILY' && p.code !== 'LEVEL_CREDIT');

  res.json({ is_formal: isFormal, products: visibleProducts });
});

merchantV2Router.post('/v2/products/:code/interest', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const code = String(req.params.code || '').toUpperCase();
  if (!['AGENTIC_STORE', 'BNPL_DAILY', 'LEVEL_CREDIT'].includes(code)) {
    return fail(res, 422, 'PRODUCT_INVALID', 'Solo los productos Próximamente aceptan aviso.');
  }
  await db
    .prepare('INSERT INTO product_interests (merchant_id, product_code, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(merchant.id, code, nowIso());
  res.status(201).json({ product_code: code, interest_saved: true, message: '¡Listo! Te avisaremos apenas esté disponible.' });
});

merchantV2Router.get('/v2/subscriptions', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rows = await db
    .prepare('SELECT * FROM merchant_subscriptions WHERE merchant_id = ? ORDER BY started_at DESC')
    .all(merchant.id);
  const billingMode =
    process.env.KUOTA_BILLING_API_URL && process.env.KUOTA_BILLING_SECRET_KEY
      ? 'LIVE'
      : !config.sandboxEnabled
        ? 'FREE_AND_PROMO'
        : 'SIMULATED_SANDBOX';
  res.json({ billing_mode: billingMode, data: rows });
});

merchantV2Router.post('/v2/subscriptions', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const productCode = req.body?.product_code;
  const billingCycle = req.body?.billing_cycle === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
  const isFormal = merchant.ruc_verified === true;

  if (productCode !== 'KUOTA_POS' && productCode !== 'SALES_AGENT') {
    return fail(res, 422, 'PRODUCT_INVALID', 'Elige KUOTA_POS o SALES_AGENT.');
  }
  if (productCode === 'KUOTA_POS' && !isFormal) {
    return fail(res, 409, 'RUC_REQUIRED', 'Formaliza tu negocio con tu RUC para activar Kuota POS.');
  }

  let planCode: string;
  let priceCents: number;
  const earlyPromo = getEarlyAdopterPromo();
  if (productCode === 'KUOTA_POS') {
    const plan = planOf(req.body?.plan_code);
    planCode = plan.id;
    const basePrice = billingCycle === 'ANNUAL' ? plan.annual_price_cents : plan.price_cents;
    // Promo Early Adopter: S/ 0 suscripción mensual durante diciembre 2026 (y S/ 0 siempre en Freemium).
    priceCents = plan.id === 'FREEMIUM' || (earlyPromo.active && billingCycle === 'MONTHLY') ? 0 : basePrice;
  } else {
    const plan = agentPlanOf(req.body?.plan_code);
    if (plan.requires_formal && !isFormal) {
      return fail(res, 409, 'RUC_REQUIRED', 'El plan Agente + Tienda requiere RUC verificado.');
    }
    planCode = plan.id;
    priceCents = billingCycle === 'ANNUAL' ? plan.annual_price_cents : plan.price_cents;
  }

  const now = new Date();
  const nextBilling = addHours(now, billingCycle === 'ANNUAL' ? 365 * 24 : 30 * 24).toISOString();
  const subId = 'sub_' + uuidv4().substring(0, 10);
  const includesOnsite = billingCycle === 'ANNUAL';

  const charge = await chargeRecurringSubscription({
    merchant_id: merchant.id,
    product_code: productCode,
    plan_code: planCode,
    billing_cycle: billingCycle,
    amount_cents: priceCents,
    card_token: typeof req.body?.card_token === 'string' ? req.body.card_token.trim() : undefined
  });
  if (charge.status === 'FAILED') {
    return fail(res, 402, 'SUBSCRIPTION_PAYMENT_FAILED', charge.error || 'No pudimos procesar el cobro de tu suscripción.');
  }
  const billingMode =
    charge.provider === 'EXTERNAL_BILLING'
      ? 'LIVE'
      : charge.provider === 'FREE_PLAN'
        ? 'FREE_PLAN'
        : 'SIMULATED_SANDBOX';

  await db.tx(async () => {
    await db
      .prepare("UPDATE merchant_subscriptions SET status = 'CANCELLED', cancelled_at = ? WHERE merchant_id = ? AND product_code = ? AND status = 'ACTIVE'")
      .run(now.toISOString(), merchant.id, productCode);

    await db
      .prepare(
        `INSERT INTO merchant_subscriptions
         (id, merchant_id, product_code, plan_code, billing_cycle, price_cents, includes_onsite_setup, status, billing_mode, billing_provider, external_subscription_id, started_at, next_billing_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
      )
      .run(subId, merchant.id, productCode, planCode, billingCycle, priceCents, includesOnsite, billingMode, charge.provider, charge.external_subscription_id, now.toISOString(), nextBilling);

    if (productCode === 'KUOTA_POS') {
      await db
        .prepare('UPDATE merchant_profiles SET payments_active = TRUE, plan = ?, plan_changed_at = ? WHERE id = ?')
        .run(planCode, now.toISOString(), merchant.id);
    } else {
      const ap = agentPlanOf(planCode);
      await db
        .prepare(
          `INSERT INTO agent_configs (merchant_id, active, paused, plan_code, monthly_conversation_limit, accept_kuota_payments, updated_at)
           VALUES (?, TRUE, FALSE, ?, ?, ?, ?)
           ON CONFLICT (merchant_id) DO UPDATE SET
             active = TRUE, paused = FALSE, plan_code = excluded.plan_code,
             monthly_conversation_limit = excluded.monthly_conversation_limit,
             accept_kuota_payments = excluded.accept_kuota_payments,
             updated_at = excluded.updated_at`
        )
        .run(merchant.id, ap.id, ap.monthly_conversations, isFormal, now.toISOString());
    }
  });

  const paymentMethod = req.body?.payment_method === 'YAPE_PLIN' ? 'YAPE_PLIN' : 'CARD';
  res.status(201).json({
    id: subId,
    product_code: productCode,
    plan_code: planCode,
    billing_cycle: billingCycle,
    payment_method: paymentMethod,
    price_cents: priceCents,
    includes_onsite_setup: includesOnsite,
    next_billing_at: nextBilling,
    billing_mode: billingMode,
    billing_provider: charge.provider,
    external_subscription_id: charge.external_subscription_id,
    next_screen: productCode === 'SALES_AGENT' ? 'agent_setup' : 'pos_charge'
  });
});

merchantV2Router.post('/v2/subscriptions/:id/cancel', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const sub = (await db
    .prepare("SELECT * FROM merchant_subscriptions WHERE id = ? AND merchant_id = ? AND status = 'ACTIVE'")
    .get(req.params.id, merchant.id)) as Record<string, any> | undefined;
  if (!sub) return fail(res, 404, 'SUBSCRIPTION_NOT_FOUND', 'Suscripción activa no encontrada.');

  await db.tx(async () => {
    await db.prepare("UPDATE merchant_subscriptions SET status = 'CANCELLED', cancelled_at = ? WHERE id = ?").run(nowIso(), sub.id);
    if (sub.product_code === 'KUOTA_POS') {
      await db.prepare('UPDATE merchant_profiles SET payments_active = FALSE WHERE id = ?').run(merchant.id);
    } else if (sub.product_code === 'SALES_AGENT') {
      await db.prepare('UPDATE agent_configs SET active = FALSE, paused = TRUE, updated_at = ? WHERE merchant_id = ?').run(nowIso(), merchant.id);
    }
  });

  res.json({ id: sub.id, status: 'CANCELLED' });
});

// ── 8. F1–F6 · Formalización unificada (RUC + SUNAT + Dirección fiscal + Cuenta abono CCI + PIN) ─
merchantV2Router.post('/formalize', v2SensitiveLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  // C1: No permitir sobrescribir RUC ni CCI de un comercio ya formalizado (usar PUT /settlement-account con PIN + enfriamiento 24h).
  if (merchant.ruc_verified === true) {
    return fail(res, 409, 'ALREADY_FORMAL', 'Tu comercio ya está formalizado. Para cambiar tu cuenta bancaria usa Cuenta › Cuenta de abono.');
  }
  const b = (req.body ?? {}) as Record<string, any>;
  const ruc = String(b.ruc || '').replace(/\D/g, '');
  if (ruc.length !== 11) {
    return fail(res, 422, 'RUC_INVALID', 'El RUC debe tener exactamente 11 dígitos.');
  }

  const sunat = await sunatService.buscarPorRuc(ruc);
  if (!sunat.success || !sunat.data) {
    return fail(res, 404, 'RUC_NOT_FOUND', sunat.error || 'No pudimos validar ese RUC en SUNAT. Verifica que esté activo y habido.');
  }
  const estado = String(sunat.data.estado_contribuyente || 'ACTIVO').toUpperCase();
  const condicion = String(sunat.data.condicion_domicilio || 'HABIDO').toUpperCase();
  if (estado !== 'ACTIVO' || condicion !== 'HABIDO') {
    return fail(res, 422, 'RUC_INACTIVE', `Tu RUC figura como ${estado} / ${condicion} en SUNAT. Regularízalo antes de formalizar.`);
  }

  const dup = await db.prepare('SELECT id FROM merchant_profiles WHERE ruc = ? AND ruc_verified = TRUE AND id <> ?').get(ruc, merchant.id);
  if (dup) {
    return fail(res, 409, 'RUC_ALREADY_REGISTERED', 'Este RUC ya está registrado con otro teléfono.');
  }

  const repDni = typeof b.legal_rep_dni === 'string' ? b.legal_rep_dni.replace(/[^0-9A-Z]/gi, '').toUpperCase() : null;
  if (ruc.startsWith('20') && (!repDni || repDni.length < 8)) {
    return fail(res, 422, 'LEGAL_REP_DNI_REQUIRED', 'Para RUC 20 ingresa el DNI del representante legal.');
  }

  const ownership = rucOwnership(ruc, merchant.dni, merchant.doc_type ?? 'DNI');
  if (ownership === 'MISMATCH') {
    return fail(res, 403, 'RUC_NOT_YOURS', RUC_NOT_YOURS);
  }

  // F5: validar cuenta bancaria (CCI), titularidad y PIN obligatorio al configurar banco/CCI (C1).
  const bank = typeof b.bank === 'string' ? b.bank.trim().slice(0, 60) : '';
  const accountType = typeof b.account_type === 'string' ? b.account_type.trim().slice(0, 40) : 'Ahorros Soles';
  const cci = typeof b.cci === 'string' ? b.cci.replace(/\D/g, '') : '';
  if (bank || cci) {
    const cciCheck = checkCci(cci, bank);
    if (!cciCheck.ok) return fail(res, 422, 'CCI_INVALID', cciCheck.message);
    const pinRes = await checkPin(merchant.id, b.pin, { ip: clientIp(req), purpose: 'FORMALIZE_SETTLEMENT' });
    if (!pinRes.ok) return fail(res, pinRes.status, pinRes.code, pinRes.message, pinRes.extra);
    const bankOwn = await verifyBankAccountOwnership({ ruc, bank, cci });
    if (!bankOwn.verified) {
      return fail(res, 422, 'BANK_OWNERSHIP_MISMATCH', bankOwn.reason || 'El titular del CCI no coincide con el RUC.');
    }
  }

  const fiscalAddress = typeof b.fiscal_address === 'string' && b.fiscal_address.trim()
    ? b.fiscal_address.trim().slice(0, 180)
    : (sunat.data.direccion_fiscal || merchant.address || null);
  const maskedCci = cci ? `•••• ${cci.slice(-4)}` : merchant.settlement_account_masked;
  const autoApproved = ownership === 'MATCH';

  await db
    .prepare(
      `UPDATE merchant_profiles
       SET ruc = ?,
           ruc_verified = ?,
           ruc_review_status = ?,
           ruc_review_at = ?,
           legal_rep_dni = coalesce(?, legal_rep_dni),
           business_name = CASE WHEN ? THEN ? ELSE business_name END,
           address = coalesce(?, address),
           district = coalesce(?, district),
           settlement_bank = coalesce(?, settlement_bank),
           settlement_account_type = coalesce(?, settlement_account_type),
           settlement_cci = coalesce(?, settlement_cci),
           settlement_account_masked = coalesce(?, settlement_account_masked),
           updated_at = utc_now_text()
       WHERE id = ?`
    )
    .run(
      ruc,
      autoApproved,
      autoApproved ? 'APPROVED' : 'PENDING',
      nowIso(),
      repDni,
      autoApproved,
      sunat.data.razon_social,
      fiscalAddress,
      sunat.data.distrito ?? null,
      bank || null,
      accountType || null,
      cci || null,
      maskedCci || null,
      merchant.id
    );

  if (autoApproved) {
    await syncMerchantIdentityLevel2(merchant.id);
  }

  // Calcular ahorro estimado real vs POS tradicional 3.45 % (APK-049)
  const monthlyStats = (await db
    .prepare('SELECT coalesce(sum(amount_cents), 0) AS total FROM sales WHERE merchant_id = ? AND verified = 1')
    .get(merchant.id)) as { total: number };
  const baseMonthlyCents = Number(monthlyStats?.total || 0) >= 100_000 ? Number(monthlyStats.total) : 1_000_000; // S/ 10,000 proyectado si aún no tiene historial
  const projected = Number(monthlyStats?.total || 0) < 100_000;
  const savingsAnnualCents = Math.round(baseMonthlyCents * 12 * ((TRADITIONAL_POS_FEE_PCT - config.feeBps / 100) / 100));

  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: 'MERCHANT_FORMALIZE',
    result: 'OK',
    ip: clientIp(req),
    details: { ruc_prefix: ruc.slice(0, 2), approved: autoApproved }
  });

  res.status(autoApproved ? 200 : 202).json({
    formal: autoApproved,
    review_status: autoApproved ? 'APPROVED' : 'PENDING',
    ruc,
    ruc_masked: maskRuc(ruc),
    razon_social: sunat.data.razon_social,
    fiscal_address: fiscalAddress,
    settlement_account_masked: maskedCci,
    traditional_pos_pct: TRADITIONAL_POS_FEE_PCT,
    kuota_fee_pct: config.feeBps / 100,
    estimated_annual_savings_cents: savingsAnnualCents,
    projected,
    message: autoApproved ? '¡Ya eres formal! Desbloqueaste Kuota POS y boletas automáticas.' : RUC_IN_REVIEW
  });
});

// ── 9. P2 · Datos y ubicación, P3 · Facturación, P6 · Cuenta de abono ─────────────────────────
merchantV2Router.put('/business', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const b = (req.body ?? {}) as Record<string, any>;
  const businessName = typeof b.business_name === 'string' && b.business_name.trim().length >= 2 ? b.business_name.trim().slice(0, 100) : merchant.business_name;
  const category = typeof b.category === 'string' && b.category.trim() ? b.category.trim().slice(0, 60) : merchant.category;
  const zone = typeof b.zone === 'string' ? b.zone.trim().slice(0, 80) : merchant.zone;
  const address = typeof b.address === 'string' ? b.address.trim().slice(0, 180) : merchant.address;
  const district = typeof b.district === 'string' ? b.district.trim().slice(0, 80) : merchant.district;
  await db
    .prepare('UPDATE merchant_profiles SET business_name = ?, category = ?, zone = ?, address = ?, district = ?, updated_at = utc_now_text() WHERE id = ?')
    .run(businessName, category, zone, address, district, merchant.id);
  res.json({ business_name: businessName, category, zone, address, district });
});

merchantV2Router.get('/billing', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const merchantOseConfigured = Boolean(merchant.ose_api_url && merchant.ose_api_token_enc);
  res.json({
    ruc_verified: merchant.ruc_verified === true,
    billing_series: merchant.billing_series || 'B001',
    billing_email: merchant.billing_email || null,
    billing_enabled: merchant.billing_enabled !== false,
    ose_provider: merchant.ose_provider || (merchantOseConfigured ? 'NUBEFACT' : null),
    ose_api_url: merchant.ose_api_url || null,
    ose_configured: oseConfigured({ apiUrl: merchant.ose_api_url, apiTokenEnc: merchant.ose_api_token_enc }),
    ose_merchant_own: merchantOseConfigured
  });
});

merchantV2Router.put('/billing', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Necesitas RUC verificado para configurar boletas automáticas.');
  const series = typeof req.body?.billing_series === 'string' && /^[BF]\d{3}$/i.test(req.body.billing_series.trim())
    ? req.body.billing_series.trim().toUpperCase()
    : (merchant.billing_series || 'B001');
  const email = typeof req.body?.billing_email === 'string' ? req.body.billing_email.trim().toLowerCase().slice(0, 120) : merchant.billing_email;
  const enabled = typeof req.body?.billing_enabled === 'boolean' ? req.body.billing_enabled : true;

  let oseProvider: string | null = merchant.ose_provider ?? null;
  let oseApiUrl: string | null = merchant.ose_api_url ?? null;
  let oseApiTokenEnc: string | null = merchant.ose_api_token_enc ?? null;

  if (req.body?.clear_ose === true) {
    oseProvider = null;
    oseApiUrl = null;
    oseApiTokenEnc = null;
  } else if (req.body?.ose_api_url !== undefined || req.body?.ose_api_token !== undefined) {
    const rawUrl = typeof req.body?.ose_api_url === 'string' ? req.body.ose_api_url.trim().slice(0, 240) : (oseApiUrl || '');
    const rawToken = typeof req.body?.ose_api_token === 'string' ? req.body.ose_api_token.trim().slice(0, 240) : '';
    if (!rawUrl || !isValidPublicOseUrl(rawUrl)) {
      return fail(res, 422, 'OSE_URL_INVALID', 'La URL del OSE/PSE (ej. Nubefact) debe usar HTTPS público válido.');
    }
    if (!rawToken && !oseApiTokenEnc) {
      return fail(res, 422, 'OSE_TOKEN_REQUIRED', 'Ingresa el token API de tu cuenta OSE/PSE (Nubefact).');
    }
    oseProvider = typeof req.body?.ose_provider === 'string' && req.body.ose_provider.trim()
      ? req.body.ose_provider.trim().toUpperCase().slice(0, 32)
      : 'NUBEFACT';
    oseApiUrl = rawUrl;
    if (rawToken) oseApiTokenEnc = encryptSecret(rawToken);
  }

  await db
    .prepare(
      `UPDATE merchant_profiles
       SET billing_series = ?, billing_email = ?, billing_enabled = ?,
           ose_provider = ?, ose_api_url = ?, ose_api_token_enc = ?, updated_at = utc_now_text()
       WHERE id = ?`
    )
    .run(series, email || null, enabled, oseProvider, oseApiUrl, oseApiTokenEnc, merchant.id);

  res.json({
    billing_series: series,
    billing_email: email || null,
    billing_enabled: enabled,
    ose_provider: oseProvider,
    ose_api_url: oseApiUrl,
    ose_configured: oseConfigured({ apiUrl: oseApiUrl, apiTokenEnc: oseApiTokenEnc }),
    ose_merchant_own: Boolean(oseApiUrl && oseApiTokenEnc)
  });
});

merchantV2Router.put('/settlement-account', v2SensitiveLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true) return fail(res, 403, 'RUC_REQUIRED', 'Solo los comercios formales registran cuenta de abono.');
  const bank = typeof req.body?.bank === 'string' ? req.body.bank.trim().slice(0, 60) : '';
  const accountType = typeof req.body?.account_type === 'string' ? req.body.account_type.trim().slice(0, 40) : 'Ahorros Soles';
  const cci = typeof req.body?.cci === 'string' ? req.body.cci.replace(/\D/g, '') : '';
  const check = checkCci(cci, bank);
  if (!check.ok) return fail(res, 422, 'CCI_INVALID', check.message);
  const pinRes = await checkPin(merchant.id, req.body?.pin, { ip: clientIp(req), purpose: 'CHANGE_SETTLEMENT_ACCOUNT' });
  if (!pinRes.ok) return fail(res, pinRes.status, pinRes.code, pinRes.message, pinRes.extra);

  // APK-048: Verificación de titularidad bancaria (cuando KUOTA_CCI_VERIFY_URL está configurado)
  const ownership = await verifyBankAccountOwnership({ ruc: String(merchant.ruc || ''), bank, cci });
  if (!ownership.verified) {
    return fail(res, 422, 'BANK_OWNERSHIP_MISMATCH', ownership.reason || 'El titular del CCI no coincide con tu RUC.');
  }

  const masked = `•••• ${cci.slice(-4)}`;
  const hadExisting = Boolean(merchant.settlement_cci && String(merchant.settlement_cci).length === 20);

  // APK-048: Enfriamiento de seguridad de 24h al reemplazar una cuenta de abono ya configurada.
  if (hadExisting && merchant.settlement_cci !== cci) {
    const effectiveAt = addHours(new Date(), 24).toISOString();
    const pendingObj = {
      bank,
      account_type: accountType,
      cci,
      account_masked: masked,
      ownership_provider: ownership.provider,
      requested_at: nowIso()
    };
    await db
      .prepare('UPDATE merchant_profiles SET pending_settlement_json = ?, pending_settlement_effective_at = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(JSON.stringify(pendingObj), effectiveAt, merchant.id);
    await db
      .prepare("INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, created_at) VALUES (?, ?, 'SECURITY', ?, ?, ?)")
      .run(
        'ntf_' + uuidv4().substring(0, 10),
        merchant.id,
        'Cambio de cuenta de abono en espera (24 h)',
        `Tu nueva cuenta ${bank} (${masked}) se activará en 24 horas. Si no fuiste tú, cancélalo en Cuenta › Cuenta de abono.`,
        nowIso()
      );
    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'SETTLEMENT_ACCOUNT_CHANGE_SCHEDULED',
      result: 'OK',
      ip: clientIp(req),
      details: { bank, masked, effective_at: effectiveAt, ownership_provider: ownership.provider }
    });
    return res.status(202).json({
      pending: true,
      bank,
      account_type: accountType,
      account_masked: masked,
      effective_at: effectiveAt,
      ownership_provider: ownership.provider,
      message: 'Por seguridad, el cambio de cuenta de abono entrará en vigor en 24 horas. Puedes cancelarlo en cualquier momento.'
    });
  }

  await db
    .prepare(
      `UPDATE merchant_profiles
       SET settlement_bank = ?, settlement_account_type = ?, settlement_cci = ?, settlement_account_masked = ?,
           pending_settlement_json = NULL, pending_settlement_effective_at = NULL, updated_at = utc_now_text()
       WHERE id = ?`
    )
    .run(bank, accountType, cci, masked, merchant.id);
  await syncMerchantIdentityLevel2(merchant.id);
  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: 'SETTLEMENT_ACCOUNT_UPDATED',
    result: 'OK',
    ip: clientIp(req),
    details: { bank, masked, ownership_provider: ownership.provider }
  });
  res.json({ pending: false, bank, account_type: accountType, account_masked: masked, ownership_provider: ownership.provider });
});

merchantV2Router.delete('/settlement-account/pending', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await db
    .prepare('UPDATE merchant_profiles SET pending_settlement_json = NULL, pending_settlement_effective_at = NULL, updated_at = utc_now_text() WHERE id = ?')
    .run(merchant.id);
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'SETTLEMENT_ACCOUNT_CHANGE_CANCELLED', result: 'OK', ip: clientIp(req) });
  res.json({ cancelled: true });
});

merchantV2Router.get('/account-profile', async (req, res) => {
  let merchant = (await getMerchantProfile(req)) as Record<string, any>;
  // Promoción automática si venció la ventana de enfriamiento de 24h del cambio de cuenta de abono.
  let pendingSettlement: { bank: string; account_type: string; account_masked: string; effective_at: string } | null = null;
  if (merchant.pending_settlement_json && merchant.pending_settlement_effective_at) {
    try {
      const p = JSON.parse(String(merchant.pending_settlement_json)) as Record<string, string>;
      if (Date.now() >= Date.parse(String(merchant.pending_settlement_effective_at))) {
        await db
          .prepare(
            `UPDATE merchant_profiles
             SET settlement_bank = ?, settlement_account_type = ?, settlement_cci = ?, settlement_account_masked = ?,
                 pending_settlement_json = NULL, pending_settlement_effective_at = NULL, updated_at = utc_now_text()
             WHERE id = ?`
          )
          .run(p.bank, p.account_type, p.cci, p.account_masked, merchant.id);
        merchant = { ...merchant, settlement_bank: p.bank, settlement_account_type: p.account_type, settlement_cci: p.cci, settlement_account_masked: p.account_masked };
      } else {
        pendingSettlement = {
          bank: p.bank,
          account_type: p.account_type,
          account_masked: p.account_masked,
          effective_at: String(merchant.pending_settlement_effective_at)
        };
      }
    } catch {
      pendingSettlement = null;
    }
  }

  const avatar = (await db.prepare('SELECT token FROM merchant_avatars WHERE merchant_id = ?').get(merchant.id)) as { token: string } | undefined;
  const user = (await db.prepare('SELECT phone FROM users WHERE id = ?').get(merchant.user_id)) as { phone: string | null } | undefined;
  res.json({
    id: merchant.id,
    identity_level: Number(merchant.identity_level ?? 0),
    business_name: merchant.business_name || 'Mi Negocio',
    full_name: merchant.full_name || null,
    phone: user?.phone || merchant.phone || null,
    avatar_url: avatarUrl(avatar?.token),
    category: merchant.category || null,
    zone: merchant.zone || null,
    address: merchant.address || null,
    district: merchant.district || null,
    is_formal: merchant.ruc_verified === true,
    ruc: merchant.ruc_verified === true ? merchant.ruc : null,
    ruc_masked: merchant.ruc_verified === true ? maskRuc(merchant.ruc) : null,
    razon_social: merchant.ruc_verified === true ? (merchant.business_name || merchant.full_name || null) : null,
    ruc_review_status: merchant.ruc_review_status ?? null,
    billing: {
      series: merchant.billing_series || 'B001',
      email: merchant.billing_email || null,
      enabled: merchant.billing_enabled !== false
    },
    settlement_account: merchant.settlement_account_masked
      ? {
          bank: merchant.settlement_bank || 'Banco',
          account_type: merchant.settlement_account_type || 'Ahorros Soles',
          account_masked: merchant.settlement_account_masked
        }
      : null,
    pending_settlement: pendingSettlement
  });
});

// ── 10. P11 · Centro de notificaciones (bandeja con leído/no leído + filtro ?unread=1 para WorkManager) ─
merchantV2Router.get('/notifications/inbox', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const onlyUnread = req.query?.unread === '1' || req.query?.unread === 'true';
  const limit = Math.min(50, Math.max(1, Math.floor(Number(req.query?.limit) || 50)));
  const items = onlyUnread
    ? await db
        .prepare('SELECT * FROM merchant_notifications WHERE merchant_id = ? AND read_at IS NULL ORDER BY created_at DESC LIMIT ?')
        .all(merchant.id, limit)
    : await db
        .prepare('SELECT * FROM merchant_notifications WHERE merchant_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(merchant.id, limit);
  const unread = (await db
    .prepare('SELECT count(*) AS n FROM merchant_notifications WHERE merchant_id = ? AND read_at IS NULL')
    .get(merchant.id)) as { n: number };
  res.json({ unread_count: Number(unread?.n || 0), items });
});

merchantV2Router.post('/notifications/:id/read', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (req.params.id === 'all') {
    await db.prepare('UPDATE merchant_notifications SET read_at = ? WHERE merchant_id = ? AND read_at IS NULL').run(nowIso(), merchant.id);
    return res.json({ unread_count: 0 });
  }
  await db
    .prepare('UPDATE merchant_notifications SET read_at = ? WHERE id = ? AND merchant_id = ?')
    .run(nowIso(), req.params.id, merchant.id);
  res.json({ read: true });
});

// ── 11. APK-062 · Eliminación / cierre de cuenta (Ley 29733 ARCO y Google Play) ───────────────
merchantV2Router.post('/account/delete', v2SensitiveLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : 'USER_REQUESTED';
  const id = 'del_' + uuidv4().substring(0, 10);
  await db
    .prepare("INSERT INTO account_deletion_requests (id, actor_type, actor_id, reason, status, source, requested_at) VALUES (?, 'MERCHANT', ?, ?, 'REQUESTED', 'IN_APP', ?)")
    .run(id, merchant.id, reason, nowIso());
  if (merchant.user_id) {
    await db.prepare("UPDATE users SET status = 'DELETION_REQUESTED' WHERE id = ?").run(merchant.user_id);
  }
  // H3 / P0-09: Revocar inmediatamente todas las sesiones, tokens de identidad, refresh tokens, llaves y consentimiento biométrico.
  await revokeSessions(merchant.id);
  await revokeIdentityTokens(merchant.id);
  await revokeAllRefreshTokens(merchant.id);
  await revokeBiometricKeys(merchant.id);
  await revokeBiometricConsent(merchant.id, clientIp(req));
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'ACCOUNT_DELETION_REQUESTED', result: 'OK', ip: clientIp(req), details: { request_id: id } });
  res.status(201).json({
    request_id: id,
    status: 'REQUESTED',
    retention_note: 'Los registros tributarios y financieros se conservan por el plazo legal (5 años); tus datos personales, acceso y consentimiento biométrico quedan desactivados.'
  });
});

// Revocatoria directa de consentimiento biométrico facial (Ley 29733 art. 13.6) sin eliminar la cuenta.
merchantV2Router.delete('/biometric-consent', v2SensitiveLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const result = await revokeBiometricConsent(merchant.id, clientIp(req));
  res.json({ revoked: true, ...result });
});

// ── 13. APK-025 · Multiusuario Plan Pro (hasta 5 usuarios con roles) ──────────────────────────
merchantV2Router.get('/team', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const plan = planOf(merchant.plan);
  const rows = await db
    .prepare("SELECT * FROM merchant_team_members WHERE merchant_id = ? AND status <> 'REVOKED' ORDER BY created_at ASC")
    .all(merchant.id);
  res.json({
    plan: plan.id,
    max_users: plan.id === 'PRO' ? 5 : 1,
    can_invite: plan.id === 'PRO',
    members: rows
  });
});

merchantV2Router.post('/team', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const plan = planOf(merchant.plan);
  if (plan.id !== 'PRO') {
    return fail(res, 403, 'PLAN_PRO_REQUIRED', 'Invitar hasta 5 usuarios está disponible en el Plan Pro (S/ 120 + IGV/mes).');
  }
  const activeCount = (await db
    .prepare("SELECT count(*) AS n FROM merchant_team_members WHERE merchant_id = ? AND status <> 'REVOKED'")
    .get(merchant.id)) as { n: number };
  if (Number(activeCount?.n || 0) >= 5) {
    return fail(res, 422, 'TEAM_LIMIT_REACHED', 'Alcanzaste el máximo de 5 usuarios en el Plan Pro.');
  }

  const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim().slice(0, 80) : '';
  const digits = String(req.body?.phone ?? '').replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  const role = ['ADMIN', 'CASHIER', 'VIEWER'].includes(req.body?.role) ? req.body.role : 'CASHIER';
  if (fullName.length < 2) return fail(res, 422, 'NAME_INVALID', 'Ingresa el nombre del colaborador.');
  if (!/^9\d{8}$/.test(digits)) return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular peruano de 9 dígitos.');

  const id = 'tm_' + uuidv4().substring(0, 10);
  await db
    .prepare(
      `INSERT INTO merchant_team_members (id, merchant_id, full_name, phone, role, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?)`
    )
    .run(id, merchant.id, fullName, `+51${digits}`, role, nowIso());

  res.status(201).json({ id, full_name: fullName, phone: `+51${digits}`, role, status: 'ACTIVE' });
});

merchantV2Router.delete('/team/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  await db
    .prepare("UPDATE merchant_team_members SET status = 'REVOKED' WHERE id = ? AND merchant_id = ?")
    .run(req.params.id, merchant.id);
  res.json({ revoked: true });
});

// ── 14. APK-006 · Telemetría de tasa de parseo del Validador Yape/Plin ────────────────────────
merchantV2Router.post('/listener/telemetry', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const received = Math.max(0, Math.floor(Number(req.body?.received_count || 0)));
  const parsed = Math.max(0, Math.floor(Number(req.body?.parsed_count || 0)));
  const failed = Math.max(0, Math.floor(Number(req.body?.failed_count || 0)));
  const deviceId = typeof req.body?.device_id === 'string' ? req.body.device_id.slice(0, 64) : null;
  const pkgs = req.body?.app_packages && typeof req.body.app_packages === 'object' ? JSON.stringify(req.body.app_packages).slice(0, 500) : '{}';
  const id = 'ltel_' + uuidv4().substring(0, 10);

  await db
    .prepare(
      `INSERT INTO listener_telemetry (id, merchant_id, device_id, received_count, parsed_count, failed_count, app_packages_json, reported_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, merchant.id, deviceId, received, parsed, failed, pkgs, nowIso());

  const parseRate = received > 0 ? Math.round((parsed / received) * 100) : 100;
  const fragilityAlert = received >= 5 && parseRate < 80;
  if (fragilityAlert) {
    await db
      .prepare("INSERT INTO merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'LISTENER_ALERT', ?, ?, ?, ?)")
      .run(
        'ntf_' + uuidv4().substring(0, 10),
        merchant.id,
        'Revisa el Validador Yape/Plin',
        `Detectamos ${failed} notificaciones sin poder leer (tasa ${parseRate}%). Verifica que Yape/Plin estén actualizados.`,
        id,
        nowIso()
      );
  }
  res.status(201).json({ id, parse_rate_pct: parseRate, fragility_alert: fragilityAlert });
});

merchantV2Router.get('/listener/telemetry', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const agg = (await db
    .prepare(
      `SELECT coalesce(sum(received_count), 0) AS received, coalesce(sum(parsed_count), 0) AS parsed, coalesce(sum(failed_count), 0) AS failed
       FROM listener_telemetry WHERE merchant_id = ?`
    )
    .get(merchant.id)) as { received: number; parsed: number; failed: number };
  const received = Number(agg?.received || 0);
  const parsed = Number(agg?.parsed || 0);
  const parseRate = received > 0 ? Math.round((parsed / received) * 100) : 100;
  res.json({
    received_count: received,
    parsed_count: parsed,
    failed_count: Number(agg?.failed || 0),
    parse_rate_pct: parseRate,
    fragility_alert: received >= 5 && parseRate < 80
  });
});

// ── 15. APK-076 · Salud operativa (conciliación, liquidaciones y parseo) ──────────────────────
merchantV2Router.get('/ops/health', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const pendingAgent = (await db
    .prepare("SELECT count(*) AS n FROM agent_payment_requests WHERE merchant_id = ? AND status = 'PENDING'")
    .get(merchant.id)) as { n: number };
  const tel = (await db
    .prepare('SELECT coalesce(sum(received_count), 0) AS r, coalesce(sum(parsed_count), 0) AS p FROM listener_telemetry WHERE merchant_id = ?')
    .get(merchant.id)) as { r: number; p: number };
  const parseRate = Number(tel?.r || 0) > 0 ? Math.round((Number(tel.p) / Number(tel.r)) * 100) : 100;
  res.json({
    status: parseRate < 80 ? 'DEGRADED' : 'HEALTHY',
    listener_parse_rate_pct: parseRate,
    agent_pending_reconciliations: Number(pendingAgent?.n || 0),
    checked_at: nowIso()
  });
});

// ── 16. Kuota v5.11 · Autoverificación KYC (DNI + Selfie + RENIEC + Didit) para comercios existentes ──
async function ensureMerchantKycRequest(merchant: Record<string, any>): Promise<{ id: string; public_id: string; status: string }> {
  const existing = (await db
    .prepare('SELECT id, public_id, status FROM kyc_requests WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(merchant.session_id)) as { id: string; public_id: string; status: string } | undefined;
  if (existing) return existing;

  const id = 'req_' + uuidv4().substring(0, 10);
  const publicId = randomToken(16);
  await db
    .prepare("INSERT INTO kyc_requests (id, session_id, public_id, status, progress_pct) VALUES (?, ?, ?, 'IN_PROGRESS', 33)")
    .run(id, merchant.session_id, publicId);
  return { id, public_id: publicId, status: 'IN_PROGRESS' };
}

const selfKycLimiter = rateLimit({ name: 'merchant-self-kyc', windowMs: 60_000, max: 12 });

merchantV2Router.post('/kyc/start', selfKycLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (String(merchant.kyc_status || '').toUpperCase() === 'APPROVED') {
    return res.json({
      request_id: null,
      status: 'APPROVED',
      provider: diditEnabled() ? 'DIDIT' : 'DEMO',
      url: null,
      reniec_live: reniecEnabled(),
      didit_live: diditEnabled()
    });
  }
  const kyc = await ensureMerchantKycRequest(merchant);
  try {
    const started = await startVerification(kyc.public_id);
    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'MERCHANT_KYC_STARTED',
      target: kyc.id,
      result: 'OK',
      ip: clientIp(req),
      details: { provider: started?.provider ?? 'DEMO' }
    });
    return res.json({
      request_id: kyc.public_id,
      status: started?.status ?? kyc.status,
      provider: started?.provider ?? 'DEMO',
      url: started?.url ?? null,
      reniec_live: reniecEnabled(),
      didit_live: diditEnabled()
    });
  } catch (err: any) {
    if (err instanceof DiditError) {
      return fail(res, 502, 'DIDIT_UNAVAILABLE', 'No pudimos conectar con Didit en este momento. Intenta en unos minutos.');
    }
    if (err?.message === 'KYC_ALREADY_APPROVED') {
      return res.json({ request_id: kyc.public_id, status: 'APPROVED', provider: 'DIDIT', url: null, reniec_live: reniecEnabled(), didit_live: diditEnabled() });
    }
    throw err;
  }
});

merchantV2Router.post('/kyc/documents', selfKycLimiter, async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const front = decodeBase64Image(req.body?.dni_front);
  const back = req.body?.dni_back ? decodeBase64Image(req.body.dni_back) : null;
  const selfie = decodeBase64Image(req.body?.selfie);

  if (!front || !selfie) {
    return fail(res, 422, 'KYC_DOCS_REQUIRED', 'Adjunta una foto válida (JPEG/PNG/WebP) del frente de tu DNI y tu selfie.');
  }

  const frontHash = sha256Hex(front.buffer);
  const backHash = back ? sha256Hex(back.buffer) : null;
  const selfieHash = sha256Hex(selfie.buffer);

  const suppliedDni = typeof req.body?.dni_number === 'string' ? req.body.dni_number.replace(/\D/g, '') : '';
  const targetDni = /^\d{8}$/.test(suppliedDni) ? suppliedDni : String(merchant.dni || '').replace(/\D/g, '');

  // Anti-suplantación: si el comercio ya tiene un DNI distinto registrado, no sobrescribir silenciosamente.
  if (merchant.dni && /^\d{8}$/.test(String(merchant.dni)) && /^\d{8}$/.test(targetDni) && targetDni !== String(merchant.dni)) {
    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'MERCHANT_KYC_DOCS_SUBMITTED',
      result: 'DENIED',
      ip: clientIp(req),
      details: { reason: 'DNI_MISMATCH' }
    });
    return fail(res, 409, 'DNI_MISMATCH', 'El DNI escaneado no coincide con el DNI registrado en tu cuenta.');
  }

  let reniecVerified = false;
  let officialName: string | null = null;
  if (/^\d{8}$/.test(targetDni) && reniecEnabled()) {
    try {
      const official = await lookupReniecDni(targetDni);
      const declaredName = typeof req.body?.full_name === 'string' && req.body.full_name.trim() ? req.body.full_name.trim() : merchant.full_name;
      reniecVerified = !declaredName || namesMatchReniec(declaredName, official.full_name);
      officialName = official.full_name;
    } catch {
      reniecVerified = false;
    }
  }

  const kyc = await ensureMerchantKycRequest(merchant);

  // Segunda opinión facial (detrás de FACE_MATCH_ENABLED, apagada por defecto).
  let faceEval = null;
  if (faceMatchEnabled()) {
    const inlineConsent = req.body?.biometric_face_consent === true;
    const priorConsent = inlineConsent
      ? null
      : await db.get<{ id: string }>(
          `SELECT id FROM legal_consents
           WHERE actor_type = 'MERCHANT' AND actor_id = ? AND biometric_face_accepted = TRUE AND biometric_revoked_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          merchant.id
        );
    if (!inlineConsent && !priorConsent) {
      return fail(
        res,
        422,
        'BIOMETRIC_CONSENT_REQUIRED',
        'Para comparar tu selfie con tu documento necesitamos tu consentimiento expreso de verificación facial biométrica (Ley 29733).'
      );
    }
    if (inlineConsent) {
      await recordLegalConsent({
        actorType: 'MERCHANT',
        actorId: merchant.id,
        phone: merchant.phone ?? null,
        biometricFaceAccepted: true,
        biometricConsentVersion: typeof req.body?.biometric_consent_version === 'string' ? req.body.biometric_consent_version.slice(0, 20) : undefined,
        source: 'KYC_MODAL',
        ip: clientIp(req)
      });
    }
    try {
      faceEval = await evaluateFaceMatch({
        sessionId: merchant.session_id ?? null,
        kycRequestId: kyc.id,
        merchantId: merchant.id,
        merchantKey: merchant.id,
        documentImageBase64: String(req.body.dni_front),
        selfieImageBase64: String(req.body.selfie),
        reference: req.body?.reference === 'RENIEC_PHOTO' ? 'RENIEC_PHOTO' : 'DNI_CARD',
        ip: clientIp(req)
      });
    } catch (err: any) {
      if (err?.status === 429 || err?.status === 413 || err?.status === 422) {
        return fail(res, err.status, err.code || 'FACE_CHECK_REJECTED', err.message || 'No pudimos evaluar tu selfie.');
      }
      throw err;
    }
  }

  // CORE-12: en producción, APPROVED solo lo otorga el webhook firmado de Didit o revisión Ops (nunca auto-aprobación local).
  const nextStatus = config.isProd || diditEnabled() ? 'IN_REVIEW' : reniecVerified ? 'APPROVED' : 'IN_REVIEW';

  await db
    .prepare(
      `UPDATE kyc_requests
       SET status = ?, progress_pct = ?, decision_summary_json = ?, updated_at = utc_now_text()
       WHERE id = ?`
    )
    .run(
      nextStatus,
      nextStatus === 'APPROVED' ? 100 : 80,
      JSON.stringify({
        dni_front_sha256: frontHash,
        dni_back_sha256: backHash,
        selfie_sha256: selfieHash,
        reniec_verified: reniecVerified,
        submitted_at: nowIso(),
        ...(faceEval
          ? {
              face_second_opinion: {
                verification_id: faceEval.id,
                mode: faceEval.mode,
                decision: faceEval.decision,
                distance: faceEval.distance,
                threshold_auto: faceEval.threshold_auto,
                threshold_reject: faceEval.threshold_reject,
                model: faceEval.model,
                detector: faceEval.detector,
                metric: faceEval.metric,
                service_version: faceEval.service_version,
                anti_spoof: faceEval.anti_spoof,
                error_code: faceEval.error_code,
                evaluated_at: faceEval.created_at
              }
            }
          : {})
      }),
      kyc.id
    );

  if (nextStatus === 'APPROVED' || officialName) {
    await db
      .prepare(
        `UPDATE merchant_profiles
         SET kyc_status = CASE WHEN ? = 'APPROVED' THEN 'APPROVED' ELSE kyc_status END,
             full_name = COALESCE(?, full_name),
             updated_at = utc_now_text()
         WHERE id = ?`
      )
      .run(nextStatus, officialName, merchant.id);
  }

  // Frente 3: Nivel 1 requiere DNI validado en RENIEC + OCR del documento + selfie con anti-spoof pasivo + consentimiento Ley 29733.
  const ley29733Consent =
    req.body?.ley_29733_consent === true ||
    req.body?.biometric_face_consent === true ||
    Boolean(
      await db.get<{ id: string }>(
        `SELECT id FROM legal_consents WHERE actor_type = 'MERCHANT' AND actor_id = ? LIMIT 1`,
        merchant.id
      )
    ) ||
    Boolean(
      merchant.user_id &&
        (await db.get<{ privacy_accepted_at: string | null }>(
          'SELECT privacy_accepted_at FROM users WHERE id = ? AND privacy_accepted_at IS NOT NULL',
          merchant.user_id
        ))
    );
  const ocrValidated = Boolean(front && /^\d{8}$/.test(targetDni) && req.body?.ocr_validated !== false);
  const selfieAntiSpoofPassed = Boolean(
    selfie &&
      req.body?.anti_spoof_passed !== false &&
      (!faceEval || (faceEval.decision !== 'NO_FACE' && faceEval.decision !== 'MULTIPLE_FACES' && faceEval.anti_spoof?.selfie_is_real !== false))
  );
  const level1 = await promoteMerchantToLevel1IfEligible(merchant.id, {
    reniecValidated: reniecVerified,
    ocrValidated,
    selfieAntiSpoofPassed,
    ley29733Consent
  });
  const finalIdentityLevel = await syncMerchantIdentityLevel2(merchant.id);

  await audit({
    actorType: 'MERCHANT',
    actorId: merchant.id,
    action: 'MERCHANT_KYC_DOCS_SUBMITTED',
    target: kyc.id,
    result: 'OK',
    ip: clientIp(req),
    details: {
      status: nextStatus,
      reniec_verified: reniecVerified,
      has_back: Boolean(backHash),
      front_sha256_prefix: frontHash.slice(0, 12),
      ...(faceEval ? { face_decision: faceEval.decision, face_mode: faceEval.mode } : {})
    }
  });

  // Copia visible al usuario: español simple, sin porcentajes ni scores numéricos.
  let userMessage =
    nextStatus === 'APPROVED'
      ? '¡Identidad verificada con DNI y RENIEC!'
      : diditEnabled()
        ? 'DNI y selfie recibidos. Completa la prueba de vida 3D con Didit para elevar tu límite al instante.'
        : 'Tu verificación quedó en revisión. Te avisamos.';
  let faceActionHint: string | null = null;
  if (faceEval && faceEval.mode === 'enforce') {
    if (faceEval.decision === 'NO_FACE') {
      userMessage = 'No logramos detectar tu rostro con claridad. Vuelve a tomar la selfie con luz frontal, sin lentes oscuros ni gorra.';
      faceActionHint = 'RETRY_SELFIE';
    } else if (faceEval.decision === 'MULTIPLE_FACES') {
      userMessage = 'Detectamos más de un rostro en la foto. Tómala solo tú frente a la cámara y vuelve a intentarlo.';
      faceActionHint = 'RETRY_SELFIE';
    } else if (faceEval.decision === 'GRAY_ZONE' || faceEval.decision === 'NO_MATCH') {
      userMessage = 'Tu verificación quedó en revisión. Te avisamos.';
      faceActionHint = 'WAIT_REVIEW';
    }
  }

  return res.status(201).json({
    status: nextStatus,
    request_id: kyc.public_id,
    kyc_status: nextStatus === 'APPROVED' ? 'APPROVED' : String(merchant.kyc_status || 'IN_PROGRESS'),
    identity_level: Math.max(level1.identity_level, finalIdentityLevel),
    reniec_verified: reniecVerified,
    ...(faceActionHint ? { face_action_hint: faceActionHint } : {}),
    message: userMessage
  });
});

// ── 17. Kuota v5.11 · Alta Partner de comercio formal en 360 Pay (API /businesses + webhook) ──
merchantV2Router.post('/pay360/enroll', rateLimit({ name: 'merchant-pay360-enroll', windowMs: 60_000, max: 10 }), async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  if (merchant.ruc_verified !== true || !merchant.ruc) {
    return fail(res, 403, 'RUC_REQUIRED', 'Formaliza tu comercio con RUC verificado antes de afiliar 360 Pay.');
  }
  if (!merchant.settlement_cci || !merchant.settlement_bank) {
    return fail(res, 422, 'SETTLEMENT_ACCOUNT_REQUIRED', 'Configura primero tu banco y CCI de abono en Mi cuenta.');
  }
  if (merchant.pay360_business_id) {
    return res.json({
      enrolled: true,
      pay360_business_id: merchant.pay360_business_id,
      mode: pay360Enabled() ? 'LIVE_360PAY' : 'SANDBOX'
    });
  }
  if (!pay360Enabled()) {
    return res.json({
      enrolled: false,
      ready_for_go_live: true,
      mode: 'SANDBOX',
      message: 'Comercio listo para 360 Pay. Al activar KUOTA_360PAY_API_KEY en producción se afiliará automáticamente.'
    });
  }

  try {
    const biz = await pay360.registerBusiness({
      name: String(merchant.business_name || merchant.full_name || 'Comercio Kuota').slice(0, 120),
      ruc: String(merchant.ruc),
      destination_account: String(merchant.settlement_cci),
      destination_bank: String(merchant.settlement_bank),
      ...(merchant.phone ? { phone: String(merchant.phone) } : {})
    });

    const hookUrl = `${config.payBaseUrl.replace(/\/+$/, '')}/api/v1/webhooks/360pay`;
    await pay360
      .registerBusinessHook(biz._id, { url: hookUrl, events: ['PAYMENT_PAID', 'SETTLEMENT_CREATED'] })
      .catch(() => null);

    await db
      .prepare('UPDATE merchant_profiles SET pay360_business_id = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(biz._id, merchant.id);

    await audit({
      actorType: 'MERCHANT',
      actorId: merchant.id,
      action: 'PAY360_BUSINESS_ENROLLED',
      target: biz._id,
      result: 'OK',
      ip: clientIp(req),
      details: { ruc_tail: String(merchant.ruc).slice(-4), bank: merchant.settlement_bank }
    });

    return res.status(201).json({
      enrolled: true,
      pay360_business_id: biz._id,
      mode: 'LIVE_360PAY'
    });
  } catch (err) {
    if (err instanceof Pay360Error) {
      await audit({
        actorType: 'MERCHANT',
        actorId: merchant.id,
        action: 'PAY360_BUSINESS_ENROLLED',
        result: 'FAILED',
        ip: clientIp(req),
        details: { status: err.status, message: err.message }
      });
      return fail(res, 502, 'PAY360_UNAVAILABLE', 'No pudimos afiliar tu comercio en 360 Pay. Intenta en unos minutos.');
    }
    throw err;
  }
});
