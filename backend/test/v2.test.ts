// Suite de pruebas Kuota App v2:
//   - OTP celular (A4 / APK-052)
//   - Ingesta idempotente del Validador Yape/Plin + deduplicación + conciliación automática con Agente (APK-001..005)
//   - Boleta electrónica automática en Kuota Payments (V2-014 / V7 / V2; solo formales; nunca desde el Agente)
//   - Inicio v2 sin crédito (I1), Mis productos + intereses "Avísame" + suscripciones POS/Agente (M1–M3)
//   - Formalización F1–F6 (SUNAT + CCI + ahorro vs 3.45%)
//   - Agente de venta WhatsApp (G1–G6, G8–G9; sin confirmación manual en G6)
//   - Comprador lista de espera (U1–U8) + login dual Comercio/Comprador (A3)
//   - Bandeja de notificaciones (P11) + solicitud de eliminación ARCO (APK-062)
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-v2-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { db, closeDatabases } = await import('../src/db/database.js');
const { secrets } = await import('../src/security/config.js');

let base = '';
let origin = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;

before(async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${origin}/api/v1`;
});

after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

describe('Kuota App v2 — Comercio unificado, Agente, Boletas y Comprador', () => {
  const DEVICE_ID = 'dev_v2_test_device_0001';
  const PIN = '739164';
  let merchantId = '';
  let merchantHeaders: Record<string, string> = {};
  let bearerHeaders: Record<string, string> = {};
  let buyerId = '';
  let buyerHeaders: Record<string, string> = {};

  test('A4 OTP: envía y verifica código de 6 dígitos por celular', async () => {
    const sent = await call('POST', '/onboarding/otp/send', { phone: '988112233', purpose: 'REGISTER_MERCHANT', channel: 'WHATSAPP' });
    assert.equal(sent.status, 201);
    assert.ok(sent.body.otp_id);
    assert.match(sent.body.dev_code, /^\d{6}$/);

    const wrong = await call('POST', '/onboarding/otp/verify', { otp_id: sent.body.otp_id, code: '000000' });
    assert.equal(wrong.status, 401);

    const ok = await call('POST', '/onboarding/otp/verify', { otp_id: sent.body.otp_id, code: sent.body.dev_code });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.verified, true);
  });

  test('R1–R6: registro de comercio informal con ubicación y PIN; entra con candados Requiere RUC', async () => {
    const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEVICE_ID, accepted_terms_version: '2026.2', accepted_privacy_version: '2026.2' });
    assert.equal(s.status, 201);
    const sid = s.body.session_id;

    const idRes = await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, {
      doc_type: 'DNI',
      dni: '47891234',
      full_name: 'MARIA LOPEZ QUISPE',
      phone: '988112233'
    });
    assert.equal(idRes.status, 201);

    const act = await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, {
      category: 'TEXTILES',
      seniority_range: '1Y_3Y',
      business_name: 'Modas María'
    });
    assert.equal(act.status, 200);

    const loc = await call('PUT', `/onboarding/sessions/${sid}/merchant-location`, {
      address: 'Jr. Gamarra 640 Puesto 12',
      zone: 'Gamarra',
      district: 'La Victoria',
      lat: -12.065,
      lng: -77.014
    });
    assert.equal(loc.status, 200);

    const done = await call('POST', `/onboarding/sessions/${sid}/complete`, {}, { 'X-Device-Id': DEVICE_ID });
    assert.equal(done.status, 201);
    merchantId = done.body.merchant_id;

    const pinRes = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN }, { 'X-Device-Id': DEVICE_ID });
    assert.equal(pinRes.status, 200);
    merchantHeaders = {
      'X-Merchant-Id': merchantId,
      'X-Merchant-Token': pinRes.body.identity_token,
      'X-Device-Id': DEVICE_ID
    };

    const home = await call('GET', '/merchants/me/v2/home', undefined, merchantHeaders);
    assert.equal(home.status, 200);
    assert.equal(home.body.is_formal, false);
    assert.equal(home.body.business_name, 'Modas María');

    const prods = await call('GET', '/merchants/me/v2/products', undefined, merchantHeaders);
    assert.equal(prods.status, 200);
    const pos = prods.body.products.find((p: Json) => p.code === 'KUOTA_POS');
    assert.equal(pos.status, 'REQUIRES_RUC');
    assert.equal(pos.chip, 'Requiere RUC');

    // Boletas V7 bloqueadas para informal
    const bol = await call('GET', '/merchants/me/boletas', undefined, merchantHeaders);
    assert.equal(bol.status, 200);
    assert.equal(bol.body.ruc_required, true);

    // Guardar interés "Avísame cuando llegue" (V2-008)
    const interest = await call('POST', '/merchants/me/v2/products/BNPL_DAILY/interest', {}, merchantHeaders);
    assert.equal(interest.status, 201);
    assert.equal(interest.body.interest_saved, true);
  });

  test('G1–G8 + APK-001..005: activar Agente QR (informal), enviar cobro y auto-conciliar vía Validador Yape/Plin', async () => {
    const sub = await call(
      'POST',
      '/merchants/me/v2/subscriptions',
      { product_code: 'SALES_AGENT', plan_code: 'AGENT_QR', billing_cycle: 'ANNUAL' },
      merchantHeaders
    );
    assert.equal(sub.status, 201);
    assert.equal(sub.body.includes_onsite_setup, true);

    const conn = await call('POST', '/agent/connect', { whatsapp_phone: '988112233' }, merchantHeaders);
    assert.equal(conn.status, 200);
    assert.equal(conn.body.connected, true);

    // Informal no puede cobrar con Kuota Payments por WhatsApp
    const blocked = await call(
      'POST',
      '/agent/charge',
      { customer_name: 'Rosa', customer_phone: '912345678', amount_cents: 4500, concept: 'Polo Pima', method: 'KUOTA_PAYMENTS' },
      merchantHeaders
    );
    assert.equal(blocked.status, 403);

    // Envía cobro con QR Yape/Plin (nace PENDING)
    const charge = await call(
      'POST',
      '/agent/charge',
      { customer_name: 'Rosa Perez', customer_phone: '912345678', amount_cents: 4500, concept: 'Polo Pima', method: 'YAPE_PLIN_QR' },
      merchantHeaders
    );
    assert.equal(charge.status, 201);
    assert.equal(charge.body.status, 'PENDING');

    // Llega notificación real de Yape por S/ 45.00 → se ingesta, valida y reconcilia automáticamente el cobro del Agente
    const ingest1 = await call(
      'POST',
      '/merchants/me/sales/ingest',
      {
        events: [
          {
            client_id: 'cli_yape_001',
            app_package: 'pe.com.yape.android',
            amount_cents: 4500,
            payer_name: 'Rosa Perez',
            operation_ref: '99887766',
            raw_text: 'Rosa Perez te envió un pago por S/ 45.00',
            device_timestamp: Date.now()
          }
        ]
      },
      merchantHeaders
    );
    assert.equal(ingest1.status, 201);
    assert.equal(ingest1.body.results[0].status, 'VALIDATED');
    assert.equal(ingest1.body.results[0].reconciled_agent_payment_id, charge.body.id);

    // Reintento offline con el mismo client_id → DUPLICATE (idempotencia)
    const ingestDup = await call(
      'POST',
      '/merchants/me/sales/ingest',
      {
        events: [
          {
            client_id: 'cli_yape_001',
            app_package: 'pe.com.yape.android',
            amount_cents: 4500,
            payer_name: 'Rosa Perez',
            operation_ref: '99887766',
            raw_text: 'Rosa Perez te envió un pago por S/ 45.00',
            device_timestamp: Date.now()
          }
        ]
      },
      merchantHeaders
    );
    assert.equal(ingestDup.status, 201);
    assert.equal(ingestDup.body.results[0].status, 'DUPLICATE');

    // Conversación del agente pasó automáticamente a PAID con mensaje de confirmación
    const conv = await call('GET', `/agent/conversations/${charge.body.conversation_id}`, undefined, merchantHeaders);
    assert.equal(conv.status, 200);
    assert.equal(conv.body.conversation.status, 'PAID');
    assert.ok(conv.body.messages.some((m: Json) => String(m.body).includes('Recibimos tu pago')));

    // Bandeja de notificaciones P11 registró el aviso
    const inbox = await call('GET', '/merchants/me/notifications/inbox', undefined, merchantHeaders);
    assert.equal(inbox.status, 200);
    assert.ok(inbox.body.items.length >= 1);
  });

  test('F1–F6 + V2-014: formalización con RUC 10, activación POS y boleta electrónica automática en Kuota Payments', async () => {
    // RUC 10 que coincide con el DNI 47891234 del titular (dígito verificador válido para 1047891234X)
    // Calculamos dígito verificador SUNAT módulo 11 de '1047891234'
    const base10 = '1047891234';
    const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
    const sum = weights.reduce((acc, w, i) => acc + Number(base10[i]) * w, 0);
    const rem = 11 - (sum % 11);
    const checkDigit = rem === 10 ? 0 : rem === 11 ? 1 : rem;
    const validRuc10 = `${base10}${checkDigit}`;

    const form = await call(
      'POST',
      '/merchants/me/formalize',
      {
        ruc: validRuc10,
        fiscal_address: 'Jr. Gamarra 640, La Victoria',
        bank: 'BCP',
        account_type: 'Ahorros Soles',
        cci: '00219100123456789012',
        pin: PIN
      },
      merchantHeaders
    );
    assert.equal(form.status, 200);
    assert.equal(form.body.formal, true);
    assert.ok(form.body.estimated_annual_savings_cents > 0);

    // Activar Kuota POS Basic (con medio de pago seleccionado en M3)
    const posSub = await call(
      'POST',
      '/merchants/me/v2/subscriptions',
      { product_code: 'KUOTA_POS', plan_code: 'BASIC', billing_cycle: 'MONTHLY', payment_method: 'CARD' },
      merchantHeaders
    );
    assert.equal(posSub.status, 201);
    assert.equal(posSub.body.payment_method, 'CARD');

    // Configurar serie de facturación en P3
    const bill = await call('PUT', '/merchants/me/billing', { billing_series: 'B002', billing_email: 'ventas@modasmaria.pe', billing_enabled: true }, merchantHeaders);
    assert.equal(bill.status, 200);
    assert.equal(bill.body.billing_series, 'B002');

    // Abrir sesión PIN para Kuota Payments
    const sess = await call('POST', '/auth/sessions', { pin: PIN, phone: '+51988112233', device_id: DEVICE_ID }, merchantHeaders);
    assert.equal(sess.status, 201);
    merchantHeaders['X-Merchant-Token'] = sess.body.identity_token;
    bearerHeaders = {
      ...merchantHeaders,
      Authorization: `Bearer ${sess.body.access_token}`
    };

    // Frente 3: otorgar Nivel 1 verificado al comercio formalizado de prueba antes de crear cobros.
    await db.run('UPDATE merchant_profiles SET identity_level = 1 WHERE id = ?', merchantId);

    // Crear producto en Mi catálogo (V5) para validar cruce automático en V2
    const prodDenim = await call('POST', '/merchants/me/products', { name: 'Casaca Denim', price_cents: 12000 }, merchantHeaders);
    assert.equal(prodDenim.status, 201);

    // Crear, emitir y pagar (sandbox) un cobro Kuota Payments → debe emitir boleta automática B002-000001
    const created = await call(
      'POST',
      '/payment-links',
      { amount_cents: 12000, concept: 'Casaca Denim' },
      { ...bearerHeaders, 'Idempotency-Key': 'idem-v2-boleta-0001-abcdef123456' }
    );
    assert.equal(created.status, 201);

    const issued = await call('POST', `/payment-links/${created.body.id}/issue`, {}, bearerHeaders);
    assert.equal(issued.status, 200);

    const paid = await call('POST', '/sandbox/360pay/pay', { code: issued.body.code, method: 'CARD' });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.webhook.status, 'PROCESSED');
    assert.equal(paid.body.webhook.boleta_number, 'B002-000001');

    // Verificar V7 Boletas y V2 Detalle de venta (incluye boleta + cruce con Mi catálogo)
    const boletas = await call('GET', '/merchants/me/boletas', undefined, merchantHeaders);
    assert.equal(boletas.status, 200);
    assert.equal(boletas.body.ruc_required, false);
    assert.equal(boletas.body.items.length, 1);
    assert.equal(boletas.body.items[0].number, 'B002-000001');

    const saleDetail = await call('GET', `/merchants/me/sales/${paid.body.webhook.sale_id}`, undefined, merchantHeaders);
    assert.equal(saleDetail.status, 200);
    assert.equal(saleDetail.body.boleta?.number, 'B002-000001');
    assert.equal(saleDetail.body.matched_product?.name, 'Casaca Denim');

    // Liquidaciones L1
    const settlements = await call('GET', '/merchants/me/settlements', undefined, merchantHeaders);
    assert.equal(settlements.status, 200);
    assert.equal(settlements.body.items.length, 1);
    assert.equal(settlements.body.items[0].status, 'PROGRAMADO');

    // K1 overview + K6 detail + APK-020 reembolso parcial + APK-021 disputa
    const posOverview = await call('GET', '/payment-links/overview', undefined, bearerHeaders);
    assert.equal(posOverview.status, 200);
    assert.equal(posOverview.body.counts.PAID, 1);

    const k6 = await call('GET', `/payment-links/${created.body.id}/detail`, undefined, bearerHeaders);
    assert.equal(k6.status, 200);
    assert.equal(k6.body.refundable_cents, 12000);

    const ref1 = await call('POST', `/payment-links/${created.body.id}/refund`, { amount_cents: 4000, reason: 'Devolución parcial' }, bearerHeaders);
    assert.equal(ref1.status, 201);
    assert.equal(ref1.body.kind, 'PARTIAL');
    assert.equal(ref1.body.remaining_cents, 8000);
    assert.equal(ref1.body.ledger_reversed, true);

    const disp = await call('POST', `/payment-links/${created.body.id}/dispute`, { reason: 'Cliente reporta cobro', evidence_note: 'Foto entrega firmada' }, bearerHeaders);
    assert.equal(disp.status, 201);
    assert.equal(disp.body.status, 'EVIDENCE_SUBMITTED');
    assert.ok(disp.body.response_due_at);

    // v2.2 · Boleta HTML/PDF imprimible (APK-027 / V7)
    const boletaPdfRes = await fetch(`${base}/merchants/me/boletas/${boletas.body.items[0].id}/pdf`, { headers: merchantHeaders });
    assert.equal(boletaPdfRes.status, 200);
    const boletaHtml = await boletaPdfRes.text();
    assert.ok(boletaHtml.includes('BOLETA DE VENTA ELECTRÓNICA'));
    assert.ok(boletaHtml.includes('B002-000001'));
    assert.ok(boletaHtml.includes('IGV (18%)'));

    // v2.2 · PayPage cabeceras de seguridad (APK-024: noindex + no-referrer)
    const payPageRes = await fetch(`${origin}/pay/${issued.body.code}`);
    assert.equal(payPageRes.status, 200);
    assert.equal(payPageRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(payPageRes.headers.get('referrer-policy'), 'no-referrer');

    // v2.2 · Liquidaciones L1 CSV + evento de abono REJECTED (APK-028)
    const adminHeaders = { Authorization: `Bearer ${secrets.adminToken}` };
    const payoutRej = await call(
      'POST',
      '/internal/payout-events',
      { merchant_id: merchantId, sale_id: paid.body.webhook.sale_id, amount_cents: 11000, status: 'REJECTED', reason: 'Cuenta destino bloqueada' },
      adminHeaders
    );
    assert.equal(payoutRej.status, 201);
    const settAfter = await call('GET', '/merchants/me/settlements', undefined, merchantHeaders);
    assert.equal(settAfter.status, 200);
    assert.equal(settAfter.body.items[0].status, 'RECHAZADO');
    assert.equal(settAfter.body.items[0].rejection_reason, 'Cuenta destino bloqueada');

    const settCsv = await call('GET', '/merchants/me/settlements/export', undefined, merchantHeaders);
    assert.equal(settCsv.status, 200);
    assert.ok(settCsv.body.csv.includes('Cuenta destino bloqueada'));

    // v2.2 · Cambio de cuenta de abono con enfriamiento 24h y cancelación (APK-048 / P6)
    const settleChange = await call(
      'PUT',
      '/merchants/me/settlement-account',
      { bank: 'Interbank', account_type: 'Ahorros Soles', cci: '00320001312345678901', pin: PIN },
      merchantHeaders
    );
    assert.equal(settleChange.status, 202);
    assert.equal(settleChange.body.pending, true);
    assert.ok(settleChange.body.effective_at);

    const profPending = await call('GET', '/merchants/me/account-profile', undefined, merchantHeaders);
    assert.equal(profPending.status, 200);
    assert.equal(profPending.body.pending_settlement?.bank, 'Interbank');
    assert.ok(profPending.body.razon_social, 'P3 formal debe incluir razon_social');

    // Verificar que G1 overview incluye qr_payload cuando WhatsApp ya fue vinculado
    const agOv = await call('GET', '/agent/overview', undefined, merchantHeaders);
    assert.equal(agOv.status, 200);
    assert.ok(String(agOv.body.config.qr_payload || '').startsWith('kuota-wa-link://'));

    const cancelPending = await call('DELETE', '/merchants/me/settlement-account/pending', undefined, merchantHeaders);
    assert.equal(cancelPending.status, 200);
    assert.equal(cancelPending.body.cancelled, true);

    // v2.2 · Meta WhatsApp webhook entrante -> cruce con Mi catálogo + respuesta automática (V2-003 / V2-012)
    const addProd = await call('POST', '/merchants/me/products', { name: 'Chompa Alpaca', price_cents: 9500 }, merchantHeaders);
    assert.equal(addProd.status, 201);

    const waVerify = await fetch(`${base}/agent/webhook/whatsapp?hub.mode=subscribe&hub.verify_token=kuota_wa_verify&hub.challenge=CHAL_991`);
    assert.equal(waVerify.status, 200);
    assert.equal(await waVerify.text(), 'CHAL_991');

    const waIn = await call('POST', '/agent/webhook/whatsapp', {
      business_phone: '988112233',
      from_phone: '911223344',
      customer_name: 'Lucia Cliente',
      text: 'Hola, quiero comprar una Chompa Alpaca'
    });
    assert.equal(waIn.status, 200);
    assert.equal(waIn.body.processed_count, 1);
    assert.equal(waIn.body.processed[0].matched_product, 'Chompa Alpaca');
    assert.ok(waIn.body.processed[0].payment_request_id);

    // v2.2 · Salud operativa interna (APK-076) y despachador cron de recordatorios (APK-018)
    const opsHealth = await call('GET', '/internal/ops/health?notify=0', undefined, adminHeaders);
    assert.equal(opsHealth.status, 200);
    assert.equal(opsHealth.body.status, 'DEGRADED'); // por el abono REJECTED de arriba
    assert.ok(opsHealth.body.metrics.rejected_payouts_24h >= 1);

    const remDispatch = await call('POST', '/internal/reminders/dispatch', {}, adminHeaders);
    assert.equal(remDispatch.status, 200);
    assert.equal(typeof remDispatch.body.processed, 'number');

    // APK-018 recordatorios sobre un link activo
    const activeLink = await call(
      'POST',
      '/payment-links',
      { amount_cents: 5000, concept: 'Polo Pima' },
      { ...bearerHeaders, 'Idempotency-Key': 'idem-v2-rem-0001-abcdef123456' }
    );
    assert.equal(activeLink.status, 201);
    await call('POST', `/payment-links/${activeLink.body.id}/issue`, {}, bearerHeaders);
    const remRes = await call('POST', `/payment-links/${activeLink.body.id}/reminders`, { schedule_kind: 'AUTO_PAIR' }, bearerHeaders);
    assert.equal(remRes.status, 201);
    assert.equal(remRes.body.reminders.length, 2);

    // APK-015 exportar ventas CSV
    const exp = await call('GET', '/merchants/me/sales/export?period=month', undefined, merchantHeaders);
    assert.equal(exp.status, 200);
    assert.ok(exp.body.csv.includes('Fecha,Canal,Tipo'));
    assert.ok(exp.body.totals.count >= 2);

    // APK-025 Plan Pro: multiusuario (5) + cobranza masiva CSV
    const proSub = await call(
      'POST',
      '/merchants/me/v2/subscriptions',
      { product_code: 'KUOTA_POS', plan_code: 'PRO', billing_cycle: 'ANNUAL' },
      merchantHeaders
    );
    assert.equal(proSub.status, 201);
    assert.equal(proSub.body.includes_onsite_setup, true);

    const teamAdd = await call('POST', '/merchants/me/team', { full_name: 'Carlos Cajero', phone: '977665544', role: 'CASHIER' }, merchantHeaders);
    assert.equal(teamAdd.status, 201);
    const teamList = await call('GET', '/merchants/me/team', undefined, merchantHeaders);
    assert.equal(teamList.status, 200);
    assert.equal(teamList.body.max_users, 5);
    assert.equal(teamList.body.members.length, 1);

    const bulk = await call(
      'POST',
      '/payment-links/bulk',
      {
        rows: [
          { customer_name: 'Ana', customer_phone: '991111222', amount_cents: 2500, concept: 'Lote 1' },
          { customer_name: 'Luis', customer_phone: '991111333', amount_cents: 3500, concept: 'Lote 2' }
        ]
      },
      bearerHeaders
    );
    assert.equal(bulk.status, 201);
    assert.equal(bulk.body.created, 2);

    // APK-006 telemetría listener + APK-067 Play Integrity + APK-076 ops health + APK-066 FAQ
    const tel = await call('POST', '/merchants/me/listener/telemetry', { received_count: 10, parsed_count: 9, failed_count: 1 }, merchantHeaders);
    assert.equal(tel.status, 201);
    assert.equal(tel.body.parse_rate_pct, 90);
    assert.equal(tel.body.fragility_alert, false);

    const integ = await call('POST', '/auth/integrity/verify', { rooted: false, emulator: false }, bearerHeaders);
    assert.equal(integ.status, 200);
    assert.equal(integ.body.allow_pos_charges, true);

    const health = await call('GET', '/merchants/me/ops/health', undefined, merchantHeaders);
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'HEALTHY');

    const faq = await call('GET', '/faq');
    assert.equal(faq.status, 200);
    assert.ok(faq.body.items.length >= 4);
  });

  test('U1–U8 + A3 + APK-056: registro de comprador, preferencias, cambio PIN/dispositivos y recuperación OTP', async () => {
    const reg = await call('POST', '/buyer/register', {
      phone: '988112233',
      full_name: 'María López',
      email: 'maria@gmail.com',
      pin: PIN,
      whatsapp_authorized: true,
      preferences: {
        categories: ['Ropa y calzado', 'Abarrotes'],
        brands_or_tastes: 'Algodón pima, productos orgánicos',
        restrictions: 'Presupuesto máx S/ 300',
        frequency: 'SEMANAL'
      }
    });
    assert.equal(reg.status, 201);
    buyerId = reg.body.buyer_id;
    buyerHeaders = { 'X-Buyer-Id': buyerId, 'X-Buyer-Token': reg.body.buyer_token };
    assert.equal(reg.body.buyer.status, 'ACTIVE');
    assert.equal(reg.body.buyer.cards.balance.locked, false);
    assert.equal(reg.body.buyer.cards.shopping_agent.locked, false);

    // Editar preferencias U7
    const upd = await call(
      'PUT',
      '/buyer/preferences',
      { categories: ['Tecnología', 'Hogar'], brands_or_tastes: 'Accesorios USB-C', restrictions: 'Sin envíos > 48 h', frequency: 'MENSUAL' },
      buyerHeaders
    );
    assert.equal(upd.status, 200);
    assert.deepEqual(upd.body.preferences.categories, ['Tecnología', 'Hogar']);

    // U8 dispositivos + cambiar PIN
    const devs = await call('GET', '/buyer/devices', undefined, buyerHeaders);
    assert.equal(devs.status, 200);
    assert.ok(devs.body.data.length >= 1);

    const chPin = await call('POST', '/buyer/pin/change', { current_pin: PIN, new_pin: '849201' }, buyerHeaders);
    assert.equal(chPin.status, 200);
    assert.equal(chPin.body.changed, true);
    assert.ok(chPin.body.buyer_token, 'cambiar PIN debe rotar el buyer_token');
    const oldBuyerHeaders = { ...buyerHeaders };
    buyerHeaders['X-Buyer-Token'] = chPin.body.buyer_token;
    const staleMe = await call('GET', '/buyer/me', undefined, oldBuyerHeaders);
    assert.equal(staleMe.status, 401);

    // APK-056 recuperación de PIN por OTP (restaura PIN para Comercio + Comprador; simula >60 s desde el OTP de registro)
    await db.run("DELETE FROM public.otp_send_log WHERE phone = '+51988112233'");
    const recStart = await call('POST', '/auth/pin/recover/otp/start', { phone: '988112233' });
    assert.equal(recStart.status, 201);
    assert.ok(recStart.body.dev_code);

    const recDone = await call('POST', '/auth/pin/recover/otp/complete', {
      otp_id: recStart.body.otp_id,
      code: recStart.body.dev_code,
      new_pin: PIN,
      device_id: DEVICE_ID
    });
    assert.equal(recDone.status, 201);
    assert.deepEqual(recDone.body.accounts, ['COMMERCE', 'BUYER']);
    merchantHeaders['X-Merchant-Token'] = recDone.body.identity_token;

    // Login A2 con el número compartido devuelve ambas cuentas para selector A3 ("Mi comercio" / "Mis compras")
    const dualLogin = await call('POST', '/auth/sessions', { pin: PIN, phone: '+51988112233', device_id: DEVICE_ID });
    assert.equal(dualLogin.status, 201);
    assert.deepEqual(dualLogin.body.accounts, ['COMMERCE', 'BUYER']);
    assert.equal(dualLogin.body.buyer?.buyer_id, buyerId);
    // El login dual rota el buyer_token: actualizamos la cabecera para las llamadas siguientes.
    buyerHeaders['X-Buyer-Token'] = dualLogin.body.buyer.buyer_token;
  });

  test('APK-062: solicitud de eliminación ARCO en app y página web pública (Ley 29733 / Google Play)', async () => {
    const delBuyer = await call('POST', '/buyer/account/delete', { reason: 'Ya no usaré la lista de espera' }, buyerHeaders);
    assert.equal(delBuyer.status, 201);
    assert.equal(delBuyer.body.status, 'REQUESTED');
    const meAfter = await call('GET', '/buyer/me', undefined, buyerHeaders);
    assert.equal(meAfter.status, 401);

    const webPage = await fetch(`${origin}/legal/eliminar-cuenta`);
    assert.equal(webPage.status, 200);
    const html = await webPage.text();
    assert.ok(html.includes('Eliminar mi cuenta Kuota'));

    const webDel = await call('POST', '/legal/eliminar-cuenta', {
      phone: '988112233',
      account_type: 'BOTH',
      email: 'maria@gmail.com',
      reason: 'Solicitud web ARCO'
    });
    assert.equal(webDel.status, 201);
    assert.equal(webDel.body.status, 'REQUESTED');
    assert.ok(webDel.body.request_id);
  });

  test('v2.3 hardening: re-formalize bloqueado (C1), CSV formula-safe (M1), audit/anchor 200 (H10) y boleta B001 multi-comercio (C3)', async () => {
    // C1: un comercio ya formal no puede volver a formalizarse para sobrescribir RUC/CCI sin cooldown
    const reformalize = await call(
      'POST',
      '/merchants/me/formalize',
      {
        ruc: '10478912341',
        fiscal_address: 'Av. Hack 123',
        bank: 'BCP',
        account_type: 'Ahorros Soles',
        cci: '00219100999999999999',
        pin: PIN
      },
      merchantHeaders
    );
    assert.equal(reformalize.status, 409);
    assert.equal(reformalize.body.error?.code, 'ALREADY_FORMAL');

    // M1: neutralización de inyección de fórmulas CSV (=, +, -, @)
    const evilIngest = await call(
      'POST',
      '/merchants/me/sales/ingest',
      {
        events: [
          {
            client_id: 'cli_csv_inject_01',
            app_package: 'com.bcp.innovacxion.yapeapp',
            amount_cents: 1500,
            channel: 'YAPE',
            payer_name: '=CMD|calc',
            raw_text: 'te yapeó S/ 15.00',
            device_timestamp: Date.now()
          }
        ]
      },
      merchantHeaders
    );
    assert.equal(evilIngest.status, 201);
    const exp = await call('GET', '/merchants/me/sales/export?period=month', undefined, merchantHeaders);
    assert.equal(exp.status, 200);
    assert.ok(exp.body.csv.includes("'=CMD|calc"), 'la celda CSV peligrosa debe prefijarse con comilla simple');

    // H10: audit/anchor debe responder 200 (placeholders ? en lugar de $1)
    const anchor = await call('POST', '/internal/audit/anchor', {}, { Authorization: `Bearer ${secrets.adminToken}` });
    assert.equal(anchor.status, 200);
    assert.ok(anchor.body.seq > 0 && typeof anchor.body.hmac_hash === 'string');

    // C3: segundo comercio formal recibe webhook 360pay y emite su propia B002-000001 sin chocar con el primero
    const DEV2 = 'dev_m2_test_device_0002';
    const ses2 = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEV2 });
    assert.equal(ses2.status, 201);
    const sid2 = ses2.body.session_id;
    const id2 = await call('POST', `/onboarding/sessions/${sid2}/merchant-identity`, {
      doc_type: 'DNI',
      dni: '46543210',
      full_name: 'Carlos Quispe Huamán',
      phone: '988776655',
      whatsapp_opt_in: true
    });
    assert.equal(id2.status, 201);
    const comp2 = await call('POST', `/onboarding/sessions/${sid2}/complete`, { business_name: 'Modas Sur', phone: '988776655' });
    assert.equal(comp2.status, 201);
    const pin2 = await call('POST', `/onboarding/sessions/${sid2}/security-pin`, { pin: '582914' }, { 'X-Device-Id': DEV2 });
    assert.equal(pin2.status, 200);
    const m2Headers = {
      'X-Merchant-Id': comp2.body.merchant_id,
      'X-Merchant-Token': pin2.body.identity_token,
      'X-Device-Id': DEV2
    };
    const form2 = await call(
      'POST',
      '/merchants/me/formalize',
      {
        ruc: '10465432107',
        fiscal_address: 'Jr. Unión 200',
        bank: 'Interbank',
        account_type: 'Ahorros Soles',
        cci: '00310001300123456789',
        pin: '582914'
      },
      m2Headers
    );
    assert.equal(form2.status, 200);
    assert.equal(form2.body.formal, true);
    const sub2 = await call(
      'POST',
      '/merchants/me/v2/subscriptions',
      { product_code: 'KUOTA_POS', plan_code: 'BASIC', billing_cycle: 'MONTHLY' },
      m2Headers
    );
    assert.equal(sub2.status, 201);
    const bill2 = await call('PUT', '/merchants/me/billing', { billing_series: 'B002', billing_email: 'ventas@modassur.pe', billing_enabled: true }, m2Headers);
    assert.equal(bill2.status, 200);
    const sess2 = await call('POST', '/auth/sessions', { pin: '582914', phone: '+51988776655', device_id: DEV2 }, m2Headers);
    assert.equal(sess2.status, 201);
    m2Headers['X-Merchant-Token'] = sess2.body.identity_token;
    const bearer2 = { ...m2Headers, Authorization: `Bearer ${sess2.body.access_token}` };
    await db.run('UPDATE merchant_profiles SET identity_level = 1 WHERE id = ?', comp2.body.merchant_id);
    const link2 = await call(
      'POST',
      '/payment-links',
      { amount_cents: 6000, concept: 'Polera algodón' },
      { ...bearer2, 'Idempotency-Key': 'idem-m2-boleta-01-abcdef123456' }
    );
    assert.equal(link2.status, 201);
    const issued2 = await call('POST', `/payment-links/${link2.body.id}/issue`, {}, bearer2);
    assert.equal(issued2.status, 200);
    const pay2 = await call('POST', '/sandbox/360pay/pay', { code: issued2.body.code, method: 'YAPE' });
    assert.equal(pay2.status, 200);
    assert.equal(pay2.body.webhook.status, 'PROCESSED');
    assert.equal(pay2.body.webhook.boleta_number, 'B002-000001');
    const bol2 = await call('GET', '/merchants/me/boletas', undefined, m2Headers);
    assert.equal(bol2.status, 200);
    assert.equal(bol2.body.items.length, 1);
    assert.equal(bol2.body.items[0].number, 'B002-000001');
  });

  test('Backoffice operativo (/ops): seguridad HTML, listado/resolución de disputas, payouts, ARCO y ops/health', async () => {
    const adminHeaders = { Authorization: `Bearer ${secrets.adminToken}`, 'X-Admin-Actor': 'qa-ops' };

    // 1. Página /ops sirve consola sin indexación y sin filtrar datos de comercios
    const opsRes = await fetch(`${origin}/ops`);
    assert.equal(opsRes.status, 200);
    assert.equal(opsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(opsRes.headers.get('x-frame-options'), 'DENY');
    const opsHtml = await opsRes.text();
    assert.ok(opsHtml.includes('Kuota Ops'));
    assert.ok(!opsHtml.includes('Modas Sur'), 'la consola HTML pública nunca debe embeber datos de comercios');

    // 2. Sin token de admin las rutas internas rechazan
    const unauth = await call('GET', '/internal/disputes');
    assert.equal(unauth.status, 401);

    // 3. Disputas POS: listar y resolver a favor del comercio
    const disputes = await call('GET', '/internal/disputes', undefined, adminHeaders);
    assert.equal(disputes.status, 200);
    assert.ok(Array.isArray(disputes.body.data) && disputes.body.data.length >= 1);
    const dispId = disputes.body.data[0].id;

    const resolved = await call(
      'POST',
      `/internal/disputes/${dispId}/resolve`,
      { status: 'RESOLVED_MERCHANT', note: 'Guía de entrega verificada' },
      adminHeaders
    );
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.status, 'RESOLVED_MERCHANT');

    // 4. Payout events y eliminaciones ARCO
    const payouts = await call('GET', '/internal/payout-events', undefined, adminHeaders);
    assert.equal(payouts.status, 200);
    assert.ok(payouts.body.data.length >= 1);

    const deletions = await call('GET', '/internal/deletions', undefined, adminHeaders);
    assert.equal(deletions.status, 200);
    assert.ok(deletions.body.data.length >= 1);

    // 5. ops/health expone pending_ruc_reviews y open_disputes
    const h = await call('GET', '/internal/ops/health?notify=0', undefined, adminHeaders);
    assert.equal(h.status, 200);
    assert.equal(typeof h.body.metrics.pending_ruc_reviews, 'number');
    assert.equal(h.body.metrics.open_disputes, 0);
  });
});
