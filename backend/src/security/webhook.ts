// Webhooks de 360pay (https://api.360pay.pe/docs/webhooks), hook PAYMENT_PAID:
//   X-360Pay-Signature: sha256=<hex HMAC-SHA256(signing_secret, "<timestamp>.<cuerpo crudo>")>
//   X-360Pay-Timestamp: fecha ISO usada en la firma (ventana de 5 min contra repeticiones)
//   X-360Pay-Event-Id:  id estable del evento (entrega at-least-once: se procesa una vez)
//   X-360Pay-Hook-Id:   hook que lo envió (si se configura KUOTA_360PAY_HOOK_ID, debe coincidir)
//
// El cuerpo SIEMPRE es un array de cupones pagados:
//   [{ "event": "ticket.paid", "_id": "<cupón>", "external_ref": "<id del link>", "payment_reference": "…",
//      "amount": 50, "status": "paid", "paid_at": "…", "operation_number": "…", "bank_tx_id": "BCP" }]
// `amount` está en soles. KUOTA_WEBHOOK_SECRET es el signing_secret (whsec_…) del hook.
import { paymentsDb as db, db as coreDb } from '../db/client.js';
import { config, secrets } from './config.js';
import { hmac, randomId, safeEqual, sha256Hex } from './crypto.js';
import { audit } from './audit.js';
import { alertMerchant, featureEnabled, paymentEvent } from './events.js';
import { getLinkById, getLinkByToken, linkSignatureValid, refreshStatus, tokenFromPublicCode, type LinkRow } from './links.js';
import { formatSoles, nowIso } from './time.js';
import { solesToCents } from '../integrations/pay360.js';
import { emitElectronicBoleta } from '../integrations/sunatBilling.js';
import { creditCashbackForPosSale } from '../services/cashback.service.js';
import { confirmAgenticOrderPayment } from '../services/agenticCommerce.service.js';
import { sendWhatsAppText } from '../integrations/messaging.js';

export const signWebhookBody = (rawBody: string, timestamp: string) =>
  `sha256=${hmac(secrets.webhookSecret, `${timestamp}.${rawBody}`)}`;

export interface WebhookInput {
  rawBody: Buffer | string;
  signature?: string;
  timestamp?: string;
  eventId?: string;
  hookId?: string;
  ip: string;
}

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

const EVENT_ID = /^[A-Za-z0-9_.:-]{6,100}$/;
const GATEWAY_REF = /^[A-Za-z0-9_-]{6,64}$/;
const METHODS = new Set(['YAPE', 'PLIN', 'CARD', 'BANK']);

/** Cupón pagado tal como lo manda 360pay. */
export interface Pay360PaidItem {
  event?: unknown;
  _id?: unknown;
  external_ref?: unknown;
  payment_reference?: unknown;
  amount?: unknown;
  status?: unknown;
  paid_at?: unknown;
  settled_at?: unknown;
  operation_number?: unknown;
  bank_tx_id?: unknown;
  payment_method?: unknown; // solo lo envía el simulador local
}

/** Evento normalizado que procesa Kuota. */
interface NormalizedEvent {
  type: 'payment_captured' | 'payment_settled' | 'payment_rejected' | 'case_event' | 'unknown';
  payment: Record<string, unknown>;
}

function normalize(item: Pay360PaidItem): NormalizedEvent {
  const ev = String(item.event || '').toLowerCase();
  const st = String(item.status || '').toLowerCase();
  const isCase = ev === 'case_created' || ev === 'case_transitioned' || ev.startsWith('case.');
  const settled = st === 'settled' || ev === 'ticket.settled' || ev === 'settlement_created' || ev === 'settlement_status_changed';
  const paid = st === 'paid' || ev === 'ticket.paid' || ev === 'payment_paid';
  const rejected = st === 'rejected' || st === 'failed' || ev === 'ticket.rejected';
  const amount = typeof item.amount === 'number' && Number.isFinite(item.amount) ? solesToCents(item.amount) : null;
  return {
    type: isCase ? 'case_event' : settled ? 'payment_settled' : paid ? 'payment_captured' : rejected ? 'payment_rejected' : 'unknown',
    payment: {
      link_id: typeof item.external_ref === 'string' ? item.external_ref : null,
      amount_minor: amount,
      currency: 'PEN',
      method: typeof item.payment_method === 'string' && METHODS.has(item.payment_method) ? item.payment_method : 'BANK',
      gateway_ref: typeof item._id === 'string' ? item._id : null,
      payment_reference: typeof item.payment_reference === 'string' ? item.payment_reference.slice(0, 64) : null,
      operation_number: typeof item.operation_number === 'string' ? item.operation_number.slice(0, 64) : null,
      bank: typeof item.bank_tx_id === 'string' ? item.bank_tx_id.slice(0, 32) : null,
      settled_at: typeof item.settled_at === 'string' ? item.settled_at : null,
      paid_at: typeof item.paid_at === 'string' ? item.paid_at : null,
      case_status: st || ev
    }
  };
}

async function deny(status: number, code: string, message: string, ip: string, details: Record<string, unknown> = {}): Promise<WebhookResult> {
  await audit({ actorType: 'GATEWAY', actorId: '360pay', action: 'WEBHOOK_REJECTED', result: 'DENIED', ip, details: { code, ...details } });
  return { status, body: { error: { code, message } } };
}

export async function handleGatewayWebhook(input: WebhookInput): Promise<WebhookResult> {
  if (!(await featureEnabled('WEBHOOK_PROCESSING'))) {
    // 503: 360pay reintenta más tarde; no se pierde el evento.
    return { status: 503, body: { error: { code: 'FEATURE_DISABLED', message: 'Procesamiento de webhooks pausado.' } } };
  }
  const raw = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');

  const ts = input.timestamp ?? '';
  const tsMs = Date.parse(ts);
  if (!ts || Number.isNaN(tsMs) || Math.abs(Date.now() - tsMs) > config.webhookToleranceSec * 1000) {
    return deny(401, 'STALE_OR_INVALID_TIMESTAMP', 'Firma fuera de la ventana temporal.', input.ip);
  }
  if (!input.signature || !safeEqual(input.signature, signWebhookBody(raw, ts))) {
    return deny(401, 'INVALID_SIGNATURE', 'Firma inválida.', input.ip);
  }
  const expectedHook = process.env.KUOTA_360PAY_HOOK_ID;
  if (expectedHook && input.hookId !== expectedHook) {
    return deny(401, 'UNKNOWN_HOOK', 'Hook no reconocido.', input.ip, { hook_id: input.hookId ?? null });
  }
  const eventId = input.eventId ?? '';
  if (!EVENT_ID.test(eventId)) return deny(400, 'EVENT_ID_REQUIRED', 'Falta X-360Pay-Event-Id.', input.ip);

  const payloadHash = sha256Hex(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = [];
  }
  const items = (Array.isArray(parsed) ? parsed : [parsed]).filter((x) => x && typeof x === 'object') as Pay360PaidItem[];
  if (!items.length || items.length > 200) return deny(400, 'INVALID_PAYLOAD', 'Se espera un array de cupones pagados.', input.ip);

  // Todo el evento en una transacción, serializado por id de evento: dos entregas
  // simultáneas del mismo evento no se procesan dos veces. Cada cupón del array
  // queda en webhook_events como "<eventId>:<nnn>".
  const itemId = (i: number) => `${eventId}:${String(i).padStart(3, '0')}`;
  const escapedEventPrefix = eventId.replace(/[\\%_]/g, '\\$&');
  const postCommitWhatsApp: Array<{ phone: string; text: string }> = [];
  const postCommitOrderEvents: Array<{
    kind: 'paid' | 'settled' | 'case';
    orderId: string;
    gatewayRef: string | null;
    method: string;
    paidAt: string | null;
    settledAt: string | null;
    caseStatus?: string;
    resultIdx: number;
  }> = [];
  const result = await db.tx(async () => {
    await db.lock(`webhook:${eventId}`);
    const prior = await db.all<{ payload_sha256: string; response_json: string }>(
      "SELECT payload_sha256, response_json FROM webhook_events WHERE event_id LIKE ? ESCAPE '\\' ORDER BY event_id",
      `${escapedEventPrefix}:%`
    );
    if (prior.length) {
      if (prior[0].payload_sha256 !== payloadHash) return 'REUSED' as const;
      return { status: 200, body: { received: true, event_id: eventId, duplicate: true, results: prior.map((r) => JSON.parse(r.response_json)) } };
    }
    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < items.length; i++) {
      const normalized = normalize(items[i]);
      const extRef = typeof normalized.payment.link_id === 'string' ? normalized.payment.link_id : '';
      if (extRef.startsWith('ord_')) {
        const ordPay = (await db
          .prepare('SELECT id, order_id, amount_cents, status FROM public.order_payments WHERE order_id = ? LIMIT 1')
          .get(extRef)) as { id: string; order_id: string; amount_cents: number; status: string } | undefined;
        const gwRef = typeof normalized.payment.gateway_ref === 'string' ? normalized.payment.gateway_ref : null;
        const amt = Number.isInteger(normalized.payment.amount_minor) ? (normalized.payment.amount_minor as number) : null;
        let status: 'PROCESSED' | 'REJECTED' | 'IGNORED' = 'IGNORED';
        let reason: string | null = 'UNSUPPORTED_ORDER_EVENT';

        if (!ordPay) {
          status = 'REJECTED';
          reason = 'UNKNOWN_ORDER';
        } else if (normalized.type === 'payment_captured') {
          if (amt === null || amt !== Number(ordPay.amount_cents)) {
            status = 'REJECTED';
            reason = 'AMOUNT_MISMATCH';
          } else {
            status = 'PROCESSED';
            reason = 'ORDER_PAID';
            postCommitOrderEvents.push({
              kind: 'paid',
              orderId: extRef,
              gatewayRef: gwRef,
              method: String(normalized.payment.method || 'BANK'),
              paidAt: typeof normalized.payment.paid_at === 'string' ? normalized.payment.paid_at : null,
              settledAt: null,
              resultIdx: i
            });
          }
        } else if (normalized.type === 'payment_settled') {
          status = 'PROCESSED';
          reason = 'ORDER_SETTLED';
          postCommitOrderEvents.push({
            kind: 'settled',
            orderId: extRef,
            gatewayRef: gwRef,
            method: 'BANK',
            paidAt: null,
            settledAt: typeof normalized.payment.settled_at === 'string' ? normalized.payment.settled_at : nowIso(),
            resultIdx: i
          });
        } else if (normalized.type === 'case_event') {
          status = 'PROCESSED';
          reason = 'ORDER_CASE_RECORDED';
          postCommitOrderEvents.push({
            kind: 'case',
            orderId: extRef,
            gatewayRef: gwRef,
            method: 'BANK',
            paidAt: null,
            settledAt: null,
            caseStatus: String(normalized.payment.case_status || 'CASE_CREATED'),
            resultIdx: i
          });
        }
        const resp = { received: true, event_id: itemId(i), status, reason, order_id: extRef };
        await db
          .prepare(
            `INSERT INTO webhook_events (event_id, type, status, reason, link_id, gateway_ref, amount_minor, payload_sha256, response_json, received_at)
             VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
          )
          .run(itemId(i), normalized.type, status, reason, gwRef, amt, payloadHash, JSON.stringify(resp), nowIso());
        results.push(resp);
        continue;
      }
      results.push((await processEvent(itemId(i), payloadHash, normalized, input.ip, postCommitWhatsApp)).body);
    }
    return { status: 200, body: { received: true, event_id: eventId, results } };
  });
  if (result === 'REUSED') {
    return deny(409, 'EVENT_ID_REUSED', 'El id de evento ya se usó con otro contenido.', input.ip, { event_id: eventId });
  }
  // Procesar acciones de pedidos Agentic Commerce (coreDb) fuera de la transacción de paymentsDb.
  const resultsArr = Array.isArray(result.body.results) ? (result.body.results as Array<Record<string, unknown>>) : [];
  for (const ev of postCommitOrderEvents) {
    if (ev.kind === 'paid') {
      const confirmed = await confirmAgenticOrderPayment(ev.orderId, {
        providerRef: ev.gatewayRef,
        method: ev.method,
        paidAt: ev.paidAt ?? undefined
      });
      if (resultsArr[ev.resultIdx]) {
        resultsArr[ev.resultIdx].boleta_number = confirmed.order.boleta_number;
        resultsArr[ev.resultIdx].sale_id = confirmed.order.sale_id;
        resultsArr[ev.resultIdx].delivery_code = confirmed.order.delivery_code;
        resultsArr[ev.resultIdx].already_paid = confirmed.already_paid;
      }
    } else if (ev.kind === 'settled') {
      const settledAt = ev.settledAt || nowIso();
      await coreDb.run(
        "UPDATE order_payments SET status = 'SETTLED', settled_at = ? WHERE order_id = ? AND status IN ('PAID', 'SETTLED')",
        settledAt,
        ev.orderId
      );
      if (resultsArr[ev.resultIdx]) resultsArr[ev.resultIdx].settled_at = settledAt;
    } else if (ev.kind === 'case') {
      const ord = await coreDb.get<{ merchant_id: string; buyer_id: string | null; total_cents: number }>(
        'SELECT merchant_id, buyer_id, total_cents FROM store_orders WHERE id = ?',
        ev.orderId
      );
      if (ord) {
        const existingCase = ev.gatewayRef
          ? await coreDb.get<{ id: string }>('SELECT id FROM order_refunds WHERE external_case_id = ? LIMIT 1', ev.gatewayRef)
          : undefined;
        if (!existingCase) {
          await coreDb.run(
            `INSERT INTO order_refunds (id, order_id, merchant_id, buyer_id, amount_cents, reason, status, external_case_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 'DISPUTED', ?, ?)`,
            randomId('ref', 8),
            ev.orderId,
            ord.merchant_id,
            ord.buyer_id ?? null,
            Number(ord.total_cents),
            `Caso reportado por 360 Pay (${ev.caseStatus || 'CASE_CREATED'})`,
            ev.gatewayRef ?? null,
            nowIso()
          );
        }
      }
    }
  }
  // H5: Enviar confirmaciones WhatsApp fuera de la transacción DB para no retener locks durante llamadas HTTP.
  for (const msg of postCommitWhatsApp) {
    await sendWhatsAppText(msg.phone, msg.text).catch(() => {});
  }
  return result;
}

async function processEvent(
  eventId: string,
  payloadHash: string,
  event: NormalizedEvent,
  ip: string,
  postCommitWhatsApp: Array<{ phone: string; text: string }>
): Promise<WebhookResult> {
  const p = event.payment ?? {};
  const type = event.type;
  const amount = Number.isInteger(p.amount_minor) ? (p.amount_minor as number) : null;
  const gatewayRef = typeof p.gateway_ref === 'string' && GATEWAY_REF.test(p.gateway_ref) ? p.gateway_ref : null;

  const record = async (status: 'PROCESSED' | 'REJECTED' | 'IGNORED', reason: string | null, link: LinkRow | null, extra: Record<string, unknown> = {}) => {
    const response = { received: true, event_id: eventId, status, reason, ...extra };
    await db.prepare(`
      INSERT INTO webhook_events (event_id, type, status, reason, link_id, gateway_ref, amount_minor, payload_sha256, response_json, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(eventId, type, status, reason, link?.id ?? null, gatewayRef, amount, payloadHash, JSON.stringify(response), nowIso());
    if (status !== 'PROCESSED') {
      await audit({ actorType: 'GATEWAY', actorId: '360pay', action: 'WEBHOOK_EVENT', target: link?.id ?? null, result: 'DENIED', ip, details: { event_id: eventId, status, reason } });
    }
    return { status: 200, body: response };
  };

  if (type !== 'payment_captured' && type !== 'payment_settled' && type !== 'payment_rejected') return record('IGNORED', 'UNSUPPORTED_TYPE', null);

  // 360pay identifica el link por external_ref (= id del link); el simulador puede usar el código público.
  const token = p.link_id ? null : tokenFromPublicCode(p.reference);
  const found = typeof p.link_id === 'string' ? await getLinkById(p.link_id) : token ? await getLinkByToken(token) : null;
  if (!found) return record('REJECTED', 'UNKNOWN_LINK', null);
  if (!linkSignatureValid(found)) {
    await paymentEvent(found.id, 'TAMPER_DETECTED', { event_id: eventId });
    await alertMerchant(found.merchant_id, 'SECURITY', 'Bloqueamos un cobro con datos alterados', 'Nuestro equipo lo está revisando. No necesitas hacer nada.', found.id);
    return record('REJECTED', 'LINK_TAMPERED', found);
  }

  const payer = typeof p.payer_fingerprint === 'string' ? p.payer_fingerprint.slice(0, 64) : null;
  const attempt = (result: 'SUCCESS' | 'FAILED', reason: string | null) =>
    db.prepare('INSERT INTO payment_attempts (id, link_id, payer_fingerprint, result, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      randomId('att', 8),
      found.id,
      payer,
      result,
      reason,
      nowIso()
    );

  if (type === 'payment_rejected') {
    await attempt('FAILED', typeof p.reason === 'string' ? p.reason.slice(0, 60) : 'REJECTED');
    await paymentEvent(found.id, 'PAYMENT_REJECTED', { event_id: eventId });
    return record('PROCESSED', 'PAYMENT_REJECTED', found);
  }

  if (type === 'payment_settled') {
    if (found.status !== 'PAID') {
      return record('REJECTED', `LINK_${found.status}`, found);
    }
    if (found.settled_at) {
      return record('IGNORED', 'ALREADY_SETTLED', found, { settled_at: found.settled_at });
    }
    const settledAt = typeof p.settled_at === 'string' && !Number.isNaN(Date.parse(p.settled_at)) ? new Date(p.settled_at).toISOString() : nowIso();
    await db.prepare("UPDATE payment_links SET settled_at = ? WHERE id = ? AND status = 'PAID' AND settled_at IS NULL").run(settledAt, found.id);
    const linkedSale = (await db.prepare('SELECT id FROM public.sales WHERE payment_link_id = ? LIMIT 1').get(found.id)) as { id: string } | undefined;
    await db
      .prepare(
        `INSERT INTO public.payout_events (id, merchant_id, link_id, sale_id, amount_cents, status, occurred_at)
         VALUES (?, ?, ?, ?, ?, 'SETTLED', ?)`
      )
      .run(randomId('paye', 8), found.merchant_id, found.id, linkedSale?.id ?? null, found.net_cents, settledAt);
    await paymentEvent(found.id, 'SETTLED', { event_id: eventId, gateway_ref: gatewayRef, settled_at: settledAt, simulated: false });
    await audit({ actorType: 'GATEWAY', actorId: '360pay', action: 'PAYMENT_SETTLED', target: found.id, result: 'OK', ip, details: { event_id: eventId, settled_at: settledAt } });
    return record('PROCESSED', 'PAYMENT_SETTLED', found, { link_id: found.id, settled_at: settledAt });
  }

  if (!gatewayRef || !METHODS.has(String(p.method))) return record('REJECTED', 'INVALID_PAYLOAD', found);
  if (await db.prepare('SELECT 1 FROM payments WHERE gateway_ref = ?').get(gatewayRef)) return record('IGNORED', 'DUPLICATE_GATEWAY_REF', found);

  const link = await refreshStatus(found);
  if (link.status === 'PAID') {
    // Segundo cobro sobre un link de uso único: excepción de conciliación (devolver).
    return record('REJECTED', 'ALREADY_PAID', link);
  }
  if (link.status !== 'ACTIVE') return record('REJECTED', `LINK_${link.status}`, link);
  if (amount !== link.amount_cents || p.currency !== (link.currency ?? 'PEN')) {
    await alertMerchant(link.merchant_id, 'SECURITY', 'Rechazamos un pago con monto distinto al del link', `El link era por ${formatSoles(link.amount_cents)}.`, link.id);
    return record('REJECTED', 'AMOUNT_MISMATCH', link, { expected_minor: link.amount_cents });
  }

  const paidAt = nowIso();
  const updated = (await db
    .prepare("UPDATE payment_links SET status = 'PAID', paid_at = ?, gateway_ref = ? WHERE id = ? AND status = 'ACTIVE'")
    .run(paidAt, gatewayRef, link.id)).changes;
  if (updated !== 1) return record('REJECTED', 'LINK_NOT_ACTIVE', link);

  const paymentId = randomId('pay', 10);
  await db.prepare(`
    INSERT INTO payments (id, payment_link_id, method, gateway_ref, amount_cents, status, raw_webhook_json)
    VALUES (?, ?, ?, ?, ?, 'SUCCESS', ?)
  `).run(
    paymentId,
    link.id,
    p.method,
    gatewayRef,
    link.amount_cents,
    JSON.stringify({ event_id: eventId, payload_sha256: payloadHash, payment_reference: p.payment_reference, operation_number: p.operation_number, bank: p.bank })
  );

  // Doble partida: entra el cobro bruto; se reparte en abono neto al comercio y comisión.
  const ledger = db.prepare('INSERT INTO ledger_entries (id, payment_id, account, type, amount_cents, description) VALUES (?, ?, ?, ?, ?, ?)');
  await ledger.run(randomId('led', 8), paymentId, 'GATEWAY_CLEARING', 'DEBIT', link.amount_cents, 'Cobro ingresado');
  await ledger.run(randomId('led', 8), paymentId, 'MERCHANT_WALLET', 'CREDIT', link.net_cents, 'Abono neto a comercio');
  await ledger.run(randomId('led', 8), paymentId, 'KUOTA_FEE_REVENUE', 'CREDIT', link.fee_cents, `Comisión ${(link.fee_bps / 100).toFixed(2)}%`);

  // Conciliación previa: si este link ya tenía una venta PENDING del Agente WhatsApp, la reutilizamos sin duplicar (M3).
  const agentReq = (await db
    .prepare("SELECT id, conversation_id, customer_phone, sale_id FROM public.agent_payment_requests WHERE payment_link_id = ? AND status = 'PENDING' LIMIT 1")
    .get(link.id)) as { id: string; conversation_id: string | null; customer_phone: string | null; sale_id: string | null } | undefined;

  const saleId = agentReq?.sale_id || randomId('sale', 8);
  // V2-014 / APK-027: Kuota Payments genera la boleta electrónica automáticamente al confirmar cada pago (solo comercios formales).
  let boletaNumber: string | null = null;
  let boletaId: string | null = null;
  let boletaPdfUrl: string | null = null;
  const merchantRow = (await db
    .prepare(
      'SELECT ruc, ruc_verified, business_name, address, settlement_bank, settlement_account_masked, billing_series, billing_enabled, ose_api_url, ose_api_token_enc FROM public.merchant_profiles WHERE id = ?'
    )
    .get(link.merchant_id)) as
    | {
        ruc: string | null;
        ruc_verified: boolean | null;
        business_name: string | null;
        address: string | null;
        settlement_bank: string | null;
        settlement_account_masked: string | null;
        billing_series: string | null;
        billing_enabled: boolean | null;
        ose_api_url: string | null;
        ose_api_token_enc: string | null;
      }
    | undefined;

  if (merchantRow?.ruc_verified && merchantRow.ruc && merchantRow.billing_enabled !== false) {
    const series = (merchantRow.billing_series || 'B001').toUpperCase().slice(0, 4);
    // H5: Lock por (merchant_id, series) para garantizar correlativos únicos bajo webhooks concurrentes.
    await db.lock(`boleta:${link.merchant_id}:${series}`);
    const seqRow = (await db
      .prepare('SELECT coalesce(max(correlative), 0) + 1 AS next_num FROM public.electronic_receipts WHERE merchant_id = ? AND series = ?')
      .get(link.merchant_id, series)) as { next_num: number } | undefined;
    const correlative = Number(seqRow?.next_num || 1);
    boletaNumber = `${series}-${String(correlative).padStart(6, '0')}`;
    boletaId = randomId('bol', 8);
    const igvCents = Math.round(link.amount_cents - link.amount_cents / 1.18);
    const emission = await emitElectronicBoleta({
      merchantRuc: merchantRow.ruc,
      merchantName: merchantRow.business_name ?? 'Comercio Kuota',
      merchantAddress: merchantRow.address ?? null,
      series,
      correlative,
      customerName: link.customer_name ?? 'Cliente general',
      customerEmail: link.customer_email ?? null,
      concept: link.concept ?? 'Cobro Kuota Payments',
      amountCents: link.amount_cents,
      issuedAtIso: paidAt,
      merchantOse: { apiUrl: merchantRow.ose_api_url, apiTokenEnc: merchantRow.ose_api_token_enc }
    });
    boletaPdfUrl = emission.pdf_url;
    await db
      .prepare(
        `INSERT INTO public.electronic_receipts
         (id, merchant_id, payment_link_id, sale_id, receipt_type, series, correlative, number, customer_name, customer_phone, concept, amount_cents, igv_cents, currency, issuer_ruc, issuer_name, provider_status, sunat_hash, pdf_url, xml_url, ose_provider, sunat_accepted, sent_via_whatsapp, issued_at)
         VALUES (?, ?, ?, ?, 'BOLETA', ?, ?, ?, ?, ?, ?, ?, ?, 'PEN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        boletaId,
        link.merchant_id,
        link.id,
        saleId,
        series,
        correlative,
        boletaNumber,
        link.customer_name ?? 'Cliente general',
        link.customer_phone ?? null,
        link.concept ?? 'Cobro Kuota Payments',
        link.amount_cents,
        igvCents,
        merchantRow.ruc,
        merchantRow.business_name ?? 'Comercio Kuota',
        emission.status,
        emission.sunat_hash,
        emission.pdf_url,
        emission.xml_url,
        emission.provider,
        emission.sunat_accepted,
        !!link.customer_phone,
        paidAt
      );
  }

  if (agentReq?.sale_id) {
    await db
      .prepare(
        `UPDATE public.sales
         SET operation_ref = ?, payer_name = coalesce(?, payer_name), status = 'VALIDATED', boleta_number = ?, payment_link_id = ?, verified = 1, occurred_at = utc_now_text()
         WHERE id = ? AND merchant_id = ?`
      )
      .run(gatewayRef, link.customer_name ?? null, boletaNumber, link.id, saleId, link.merchant_id);
  } else {
    await db.prepare(`
      INSERT INTO sales (id, merchant_id, source, amount_cents, concept, operation_ref, payer_name, channel_type, status, boleta_number, payment_link_id, verified, occurred_at)
      VALUES (?, ?, 'PAYMENT_LINK', ?, ?, ?, ?, 'ONLINE', 'VALIDATED', ?, ?, 1, utc_now_text())
    `).run(saleId, link.merchant_id, link.amount_cents, link.concept, gatewayRef, link.customer_name ?? null, boletaNumber, link.id);
  }

  // Registro inicial de liquidación programada (APK-028 · L1).
  const destMasked = merchantRow?.settlement_account_masked
    ? `${merchantRow.settlement_bank || 'Banco'} · ${merchantRow.settlement_account_masked}`
    : null;
  await db
    .prepare(
      `INSERT INTO public.payout_events (id, merchant_id, link_id, sale_id, amount_cents, status, destination_masked, occurred_at)
       VALUES (?, ?, ?, ?, ?, 'SCHEDULED', ?, ?)`
    )
    .run(randomId('paye', 8), link.merchant_id, link.id, saleId, link.net_cents, destMasked, paidAt);

  const confirmText = boletaNumber
    ? `Recibimos tu pago de ${formatSoles(link.amount_cents)}. Tu boleta electrónica ${boletaNumber} ya fue generada automáticamente por Kuota Payments.${boletaPdfUrl ? ` Descárgala aquí: ${boletaPdfUrl}` : ''}`
    : `Recibimos tu pago de ${formatSoles(link.amount_cents)}. ¡Gracias por tu compra!`;
  if (agentReq) {
    await db
      .prepare("UPDATE public.agent_payment_requests SET status = 'VALIDATED', sale_id = ?, resolved_at = ? WHERE id = ?")
      .run(saleId, paidAt, agentReq.id);
    if (agentReq.conversation_id) {
      await db
        .prepare("UPDATE public.agent_conversations SET status = 'PAID', last_message = ?, last_message_at = ? WHERE id = ?")
        .run(confirmText.slice(0, 160), paidAt, agentReq.conversation_id);
      await db
        .prepare("INSERT INTO public.agent_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, 'AGENT', ?, ?)")
        .run(randomId('amsg', 8), agentReq.conversation_id, confirmText, paidAt);
    }
  }
  const notifyPhone = agentReq?.customer_phone || link.customer_phone;
  if (notifyPhone) {
    postCommitWhatsApp.push({ phone: notifyPhone, text: confirmText });
  }

  // Bandeja de notificaciones (P11)
  await db
    .prepare(
      `INSERT INTO public.merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at)
       VALUES (?, ?, 'POS_CHARGE', ?, ?, ?, ?)`
    )
    .run(
      randomId('ntf', 8),
      link.merchant_id,
      `Te pagaron ${formatSoles(link.amount_cents)}`,
      boletaNumber
        ? `${link.concept ?? 'Cobro Kuota Payments'} · Boleta ${boletaNumber} generada automáticamente.`
        : `${link.concept ?? 'Cobro Kuota Payments'} · Abono neto ${formatSoles(link.net_cents)}.`,
      saleId,
      paidAt
    );

  const points = Math.max(5, Math.floor(link.amount_cents / 1000));
  await db.prepare("INSERT INTO score_events (id, merchant_id, type, points, ref_id) VALUES (?, ?, 'VERIFIED_SALE', ?, ?)").run(
    randomId('sev', 8),
    link.merchant_id,
    points,
    saleId
  );
  await db.prepare('UPDATE credit_scores SET score = LEAST(850, score + ?) WHERE merchant_id = ?').run(points, link.merchant_id);

  // Fase 4 · Cashback automático 2.5% (3.5% mercado vs 1% Kuota Payments)
  const cashbackCents = await creditCashbackForPosSale(db, link.merchant_id, saleId, link.amount_cents, paidAt);

  await attempt('SUCCESS', null);
  await paymentEvent(link.id, 'PAID', { payment_id: paymentId, gateway_ref: gatewayRef, method: p.method, event_id: eventId, boleta_number: boletaNumber, cashback_cents: cashbackCents });
  await audit({ actorType: 'GATEWAY', actorId: '360pay', action: 'PAYMENT_CAPTURED', target: link.id, result: 'OK', ip, details: { payment_id: paymentId, amount_minor: amount, event_id: eventId, boleta_number: boletaNumber, cashback_cents: cashbackCents } });
  await alertMerchant(link.merchant_id, 'PAYMENT_RECEIVED', `Recibiste ${formatSoles(link.amount_cents)}`, `${link.concept ?? 'Cobro Kuota'} · abono neto ${formatSoles(link.net_cents)}${boletaNumber ? ` · Boleta ${boletaNumber}` : ''}${cashbackCents > 0 ? ` · +${formatSoles(cashbackCents)} cashback` : ''}.`, link.id);

  return record('PROCESSED', null, link, {
    payment_id: paymentId,
    link_id: link.id,
    sale_id: saleId,
    boleta_id: boletaId,
    boleta_number: boletaNumber,
    net_credited_cents: link.net_cents,
    fee_charged_cents: link.fee_cents,
    cashback_cents: cashbackCents,
    points_awarded: points
  });
}
