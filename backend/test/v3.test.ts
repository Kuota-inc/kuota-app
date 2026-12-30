// Suite de pruebas Kuota App v3 (Fases 3 y 4):
//   - Fase 3: Tienda Agentic Commerce (RUC gate, 1-clic, /tienda/:slug, agent-manifest.json, pedidos + boleta + fulfill)
//   - Fase 3: Comprador U6 activo (Saldo prepagado circuito cerrado sin retiro + Agente de compras cotización/confirmación/auto-compra)
//   - Fase 4: Cashback 2.5% (fórmula exacta S/ 500 -> 12.50, S/ 1000 -> 25.00, S/ 5000 -> 125.00, abono automático POS, retiro con PIN)
//   - Fase 4: Red de proveedores unificada (comercio se vuelve proveedor + directorio)
//   - Fase 4: BNPL diario 0% (escala 1 -> 2 días de gracia, uso de cashback + descuento red, conversión a crédito 5% bimensual)
//   - Fase 4: Crédito por niveles comprando a un comercio de la Red de Proveedores
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-v3-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { KUOTA_API_VERSION, KUOTA_LATEST_APP_VERSION_CODE } = await import('../src/version.js');
const { closeDatabases } = await import('../src/db/database.js');
const { db } = await import('../src/db/database.js');
const { closeAllPaymentStreams } = await import('../src/services/paymentEventsBus.js');
const { extractQuantity } = await import('../src/services/agentBrain.service.js');
const {
  enqueueOutboxJob,
  processPendingOutboxJobs,
  reapExpiredAgenticCheckoutsAndOrders,
  registerOutboxHandler,
  withLeaderLock
} = await import('../src/services/resilience.service.js');
const { computeCashbackCents } = await import('../src/services/cashback.service.js');
const { classifyPaymentNotification } = await import('../src/security/paymentNotificationClassifier.js');
const { processIncomingWhatsAppMessage } = await import('../src/services/agentInbound.service.js');
const {
  computeCatalogDuplicateScore,
  extractFirstJsonObject,
  extractGeminiResponseText,
  sanitizeBox2D,
  validateGs1Gtin
} = await import('../src/services/aiProductScanner.service.js');
const { buildGeminiModelCascade, normalizeActiveGeminiModel } = await import(
  '../src/integrations/geminiPool.js'
);
const { detectAudioMimeType } = await import('../src/services/buyerAiAgent.service.js');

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
  closeAllPaymentStreams();
  server?.close();
  server?.closeAllConnections?.();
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

function validRuc10ForDni(dni: string): string {
  const base10 = `10${dni}`;
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((acc, w, i) => acc + Number(base10[i]) * w, 0);
  const rem = 11 - (sum % 11);
  const checkDigit = rem === 10 ? 0 : rem === 11 ? 1 : rem;
  return `${base10}${checkDigit}`;
}

async function createMerchant(opts: { dni: string; phone: string; fullName: string; businessName: string; deviceId: string; pin: string }) {
  const s = await call('POST', '/onboarding/sessions', {
    role: 'MERCHANT',
    device_id: opts.deviceId,
    accepted_terms_version: '2026.2',
    accepted_privacy_version: '2026.2'
  });
  assert.equal(s.status, 201);
  const sid = s.body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, {
    doc_type: 'DNI',
    dni: opts.dni,
    full_name: opts.fullName,
    phone: opts.phone
  });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, {
    category: 'TEXTILES',
    seniority_range: '1Y_3Y',
    business_name: opts.businessName
  });
  const done = await call('POST', `/onboarding/sessions/${sid}/complete`, {}, { 'X-Device-Id': opts.deviceId });
  assert.equal(done.status, 201);
  const pinRes = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: opts.pin }, { 'X-Device-Id': opts.deviceId });
  assert.equal(pinRes.status, 200);
  return {
    id: done.body.merchant_id as string,
    headers: {
      'X-Merchant-Id': done.body.merchant_id as string,
      'X-Merchant-Token': pinRes.body.identity_token as string,
      'X-Device-Id': opts.deviceId
    }
  };
}

describe('Kuota App v3 — Fases 3 y 4 completas', () => {
  const PIN = '739164';
  let merchantA: { id: string; headers: Record<string, string> };
  let merchantB: { id: string; headers: Record<string, string> };
  let bearerA: Record<string, string> = {};
  let storeSlug = '';
  let prodCasacaId = '';
  let buyerHeaders: Record<string, string> = {};

  test('Cashback 2.5% · fórmula exacta del Documento de Producto (S/ 500, S/ 1,000 y S/ 5,000)', () => {
    assert.equal(computeCashbackCents(50_000), 1250); // S/ 12.50
    assert.equal(computeCashbackCents(100_000), 2500); // S/ 25.00
    assert.equal(computeCashbackCents(500_000), 12500); // S/ 125.00
    assert.equal(computeCashbackCents(10_000), 0); // mínimo S/ 4.50 > 3.5% de S/ 100
  });

  test('Fase 3 · Tienda Agentic Commerce: RUC gate, activación 1-clic, HTML /tienda/:slug, agent-manifest.json y pedido web con boleta', async () => {
    merchantA = await createMerchant({
      dni: '47891234',
      phone: '987111222',
      fullName: 'ANA QUISPE RAMOS',
      businessName: 'Modas Ana Oficial',
      deviceId: 'dev_v3_merchant_a',
      pin: PIN
    });

    // Informal no puede activar la Tienda Agentic
    const blockedStore = await call('PUT', '/store/me', { active: true }, merchantA.headers);
    assert.equal(blockedStore.status, 403);
    assert.equal(blockedStore.body.error?.code, 'RUC_REQUIRED');

    // Formalizar con RUC 10 + CCI
    const form = await call(
      'POST',
      '/merchants/me/formalize',
      {
        ruc: validRuc10ForDni('47891234'),
        fiscal_address: 'Jr. Gamarra 810, La Victoria',
        bank: 'BCP',
        account_type: 'Ahorros Soles',
        cci: '00219100123456789012',
        pin: PIN
      },
      merchantA.headers
    );
    assert.equal(form.status, 200);

    // Agregar 2 productos en Mi catálogo (V5)
    const p1 = await call('POST', '/merchants/me/products', { name: 'Casaca Denim Premium', price_cents: 12_000 }, merchantA.headers);
    assert.equal(p1.status, 201);
    prodCasacaId = p1.body.id;

    const p2 = await call('POST', '/merchants/me/products', { name: 'Polo Algodon Pima', price_cents: 4_500 }, merchantA.headers);
    assert.equal(p2.status, 201);

    // Activar tienda en 1 clic
    const activated = await call(
      'PUT',
      '/store/me',
      {
        slug: 'modas-ana-oficial',
        title: 'Modas Ana Oficial',
        tagline: 'Ropa peruana con boleta automática',
        whatsapp_phone: '987111222',
        active: true,
        accept_ai_agents: true
      },
      merchantA.headers
    );
    assert.equal(activated.status, 200);
    assert.equal(activated.body.store.active, true);
    storeSlug = activated.body.store.slug;
    assert.equal(storeSlug, 'modas-ana-oficial');

    // Verificar manifiesto estructurado para agentes IA (kuota-acp/1.0)
    const manifest = await call('GET', `/store/public/${storeSlug}/agent-manifest.json`);
    assert.equal(manifest.status, 200);
    assert.equal(manifest.body.protocol, 'kuota-acp/1.0');
    assert.equal(manifest.body.catalog.length, 2);
    assert.equal(manifest.body.checkout.auto_electronic_boleta, true);

    // Verificar página pública HTML /tienda/:slug
    const page = await fetch(`${origin}/tienda/${storeSlug}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('Modas Ana Oficial'));
    assert.ok(html.includes('agent-manifest.json'));

    // Crear pedido público web con Kuota Payments (sandbox -> PAID + boleta + venta conciliada)
    const webOrder = await call('POST', `/store/public/${storeSlug}/orders`, {
      buyer_name: 'Carlos Web',
      buyer_phone: '911223344',
      payment_method: 'KUOTA_PAYMENTS',
      channel: 'WEB_STORE',
      items: [{ product_id: prodCasacaId, qty: 1 }]
    });
    assert.equal(webOrder.status, 201);
    assert.equal(webOrder.body.status, 'PAID');
    assert.equal(webOrder.body.total_cents, 12_000);
    assert.ok(webOrder.body.boleta_number);
    assert.ok(webOrder.body.sale_id);

    // Comercio lista pedidos y marca entregado
    const ordersList = await call('GET', '/store/me/orders', undefined, merchantA.headers);
    assert.equal(ordersList.status, 200);
    assert.equal(ordersList.body.items.length, 1);

    const ful = await call('POST', `/store/me/orders/${webOrder.body.id}/fulfill`, {}, merchantA.headers);
    assert.equal(ful.status, 200);
    assert.equal(ful.body.status, 'FULFILLED');
  });

  test('Fase 3 · Comprador U6: recarga de saldo prepagado + Agente de compras (cotizar, confirmar y auto-compra)', async () => {
    const reg = await call('POST', '/buyer/register', {
      phone: '966554433',
      full_name: 'Lucia Compradora',
      email: 'lucia@example.com',
      pin: PIN,
      preferences: {
        categories: ['Ropa y moda'],
        brands_or_tastes: 'Algodon pima y denim',
        restrictions: 'Presupuesto maximo S/ 150',
        frequency: 'SEMANAL'
      }
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.buyer.status, 'ACTIVE');
    assert.equal(reg.body.buyer.cards.balance.locked, false);
    assert.equal(reg.body.buyer.cards.shopping_agent.locked, false);
    assert.equal(reg.body.buyer.wallet.withdrawable, false);
    buyerHeaders = { 'X-Buyer-Id': reg.body.buyer_id, 'X-Buyer-Token': reg.body.buyer_token };

    // Recargar S/ 200.00 al saldo cerrado
    const topup = await call('POST', '/buyer/wallet/topup', { amount_cents: 20_000, method: 'CARD' }, buyerHeaders);
    assert.equal(topup.status, 201);
    assert.equal(topup.body.balance_cents, 20_000);

    // Configurar límites del agente: tope S/ 150, auto-compra hasta S/ 50
    const cfg = await call(
      'PUT',
      '/buyer/agent/settings',
      { active: true, max_per_order_cents: 15_000, require_confirmation_over_cents: 5_000 },
      buyerHeaders
    );
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.max_per_order_cents, 15_000);

    // Pedir Casaca Denim (S/ 120 > umbral S/ 50) -> debe pedir confirmación
    const req1 = await call('POST', '/buyer/agent/request', { prompt: 'Busco una casaca denim premium', auto_buy: true }, buyerHeaders);
    assert.equal(req1.status, 201);
    assert.equal(req1.body.auto_executed, false);
    assert.equal(req1.body.order.status, 'AWAITING_CONFIRMATION');
    assert.equal(req1.body.order.matched_store_slug, storeSlug);
    assert.equal(req1.body.order.matched_price_cents, 12_000);

    // Confirmar y pagar con saldo Kuota -> debita S/ 120, crea pedido + venta + boleta
    const conf = await call('POST', `/buyer/agent/orders/${req1.body.order.id}/confirm`, {}, buyerHeaders);
    assert.equal(conf.status, 200);
    assert.equal(conf.body.order.status, 'PAID');
    assert.equal(conf.body.wallet_balance_cents, 8_000);
    assert.ok(conf.body.boleta_number);

    // Pedir Polo Pima (S/ 45 <= umbral S/ 50) con auto_buy -> ejecuta automáticamente
    const req2 = await call('POST', '/buyer/agent/request', { prompt: 'Quiero un polo algodon pima', auto_buy: true }, buyerHeaders);
    assert.equal(req2.status, 201);
    assert.equal(req2.body.auto_executed, true);
    assert.equal(req2.body.order.status, 'PAID');
    assert.equal(req2.body.wallet_balance_cents, 3_500);

    // Verificar movimientos del saldo del comprador
    const txns = await call('GET', '/buyer/wallet/txns', undefined, buyerHeaders);
    assert.equal(txns.status, 200);
    assert.equal(txns.body.wallet.balance_cents, 3_500);
    assert.equal(txns.body.items.length, 3); // 1 topup + 2 purchases
  });

  test('Fase 4 · Cashback 2.5% automático por cobro POS (S/ 1,000 -> S/ 25.00) y retiro a cuenta bancaria con PIN', async () => {
    // Activar POS PRO + identidad Nivel 2 (Frente 3: cobro y crédito exigen verificación)
    await db.prepare('UPDATE merchant_profiles SET identity_level = 2 WHERE id = ?').run(merchantA.id);
    await call('POST', '/merchants/me/v2/subscriptions', { product_code: 'KUOTA_POS', plan_code: 'PRO', billing_cycle: 'MONTHLY' }, merchantA.headers);
    const sess = await call('POST', '/auth/sessions', { pin: PIN, phone: '+51987111222', device_id: 'dev_v3_merchant_a' }, merchantA.headers);
    assert.equal(sess.status, 201);
    merchantA.headers['X-Merchant-Token'] = sess.body.identity_token;
    bearerA = { ...merchantA.headers, Authorization: `Bearer ${sess.body.access_token}` };

    const linkPayload = { amount_cents: 100_000, concept: 'Lote ropa mayorista' };
    let link = await call(
      'POST',
      '/payment-links',
      linkPayload,
      { ...bearerA, 'Idempotency-Key': 'idem-v3-cashback-1000-0001' }
    );
    if (link.status === 403 && link.body.error?.code === 'STEP_UP_REQUIRED') {
      const su = await call('POST', '/auth/step-up', { pin: PIN, action: link.body.error.step_up.action, params: link.body.error.step_up.params }, bearerA);
      assert.equal(su.status, 201);
      link = await call(
        'POST',
        '/payment-links',
        linkPayload,
        { ...bearerA, 'Idempotency-Key': 'idem-v3-cashback-1000-0002', 'X-Step-Up-Token': su.body.step_up_token }
      );
    }
    assert.equal(link.status, 201);
    const issued = await call('POST', `/payment-links/${link.body.id}/issue`, {}, bearerA);
    assert.equal(issued.status, 200);
    const paid = await call('POST', '/sandbox/360pay/pay', { code: issued.body.code, method: 'CARD' });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.webhook.cashback_cents, 2_500); // Exactamente S/ 25.00

    const cbk = await call('GET', '/merchants/me/cashback', undefined, merchantA.headers);
    assert.equal(cbk.status, 200);
    assert.ok(cbk.body.wallet.balance_cents >= 2_500);
    const balBefore = cbk.body.wallet.balance_cents;

    // Retiro con PIN incorrecto -> 401
    const badPin = await call('POST', '/merchants/me/cashback/withdraw', { amount_cents: 1000, pin: '111111' }, merchantA.headers);
    assert.equal(badPin.status, 401);

    // Retiro válido de S/ 10.00 a la cuenta bancaria registrada
    const wd = await call('POST', '/merchants/me/cashback/withdraw', { amount_cents: 1000, pin: PIN }, merchantA.headers);
    assert.equal(wd.status, 201);
    assert.equal(wd.body.balance_after_cents, balBefore - 1000);
    assert.equal(wd.body.status, 'SCHEDULED');
  });

  test('Fase 4 · Red de proveedores unificada, BNPL diario 0% (escala 1 -> 2 días + descuento cashback + conversión 5%) y Crédito', async () => {
    // Segundo comercio se vuelve proveedor de la red desde la misma interfaz
    merchantB = await createMerchant({
      dni: '49222333',
      phone: '955443322',
      fullName: 'PEDRO TEXTIL MAYORISTA',
      businessName: 'Textiles Pedro SAC',
      deviceId: 'dev_v3_merchant_b',
      pin: PIN
    });

    const optIn = await call(
      'PUT',
      '/merchants/me/network/my-supplier',
      {
        active: true,
        wholesale_category: 'Textiles y Telas',
        min_order_cents: 5_000,
        network_discount_pct: 6,
        delivery_zones: 'Gamarra y Lima'
      },
      merchantB.headers
    );
    assert.equal(optIn.status, 200);
    assert.equal(optIn.body.supplier.active, true);

    // Merchant A ve a Merchant B en el directorio de la Red de Proveedores
    const dir = await call('GET', '/merchants/me/network/suppliers', undefined, merchantA.headers);
    assert.equal(dir.status, 200);
    const foundB = dir.body.suppliers.find((s: Json) => s.id === merchantB.id);
    assert.ok(foundB);
    assert.equal(foundB.network_discount_pct, 6);

    // Merchant A compra a Merchant B con BNPL 0% aplicando S/ 10.00 de cashback (+6% descuento red)
    const bnpl1 = await call(
      'POST',
      '/merchants/me/bnpl/orders',
      {
        supplier_id: merchantB.id,
        principal_cents: 20_000,
        description: 'Rollo tela pima',
        apply_cashback_cents: 1_000,
        pin: PIN
      },
      merchantA.headers
    );
    assert.equal(bnpl1.status, 201);
    assert.equal(bnpl1.body.order.grace_days, 1);
    assert.equal(bnpl1.body.order.cashback_applied_cents, 1_000);
    assert.equal(bnpl1.body.order.discount_cents, 1_200); // 6% de S/ 200
    assert.equal(bnpl1.body.order.financed_cents, 17_800);
    assert.equal(bnpl1.body.order.interest_cents, 0);

    // Pagar 3 órdenes BNPL dentro de gracia -> sube automáticamente de 1 día a 2 días a 0%
    const pay1 = await call('POST', `/merchants/me/bnpl/orders/${bnpl1.body.order.id}/pay`, {}, merchantA.headers);
    assert.equal(pay1.status, 200);
    assert.equal(pay1.body.paid_in_grace, true);
    assert.equal(pay1.body.interest_cents, 0);
    assert.equal(pay1.body.new_grace_days, 1);

    for (let i = 2; i <= 3; i++) {
      const ord = await call(
        'POST',
        '/merchants/me/bnpl/orders',
        { supplier_id: 'prov_donlucho', principal_cents: 10_000, description: `Reposicion #${i}`, pin: PIN },
        merchantA.headers
      );
      assert.equal(ord.status, 201);
      const p = await call('POST', `/merchants/me/bnpl/orders/${ord.body.order.id}/pay`, {}, merchantA.headers);
      assert.equal(p.status, 200);
      if (i === 3) {
        assert.equal(p.body.on_time_count, 3);
        assert.equal(p.body.new_grace_days, 2); // Escaló a 2 días a 0%!
      }
    }

    // Crear orden BNPL #4 (ahora con 2 días de gracia) y convertirla a crédito 5% bimensual
    const bnpl4 = await call(
      'POST',
      '/merchants/me/bnpl/orders',
      { supplier_id: merchantB.id, principal_cents: 10_000, description: 'Lote botones', pin: PIN },
      merchantA.headers
    );
    assert.equal(bnpl4.status, 201);
    assert.equal(bnpl4.body.order.grace_days, 2);

    const conv = await call('POST', `/merchants/me/bnpl/orders/${bnpl4.body.order.id}/convert`, {}, merchantA.headers);
    assert.equal(conv.status, 200);
    assert.equal(conv.body.order.status, 'CONVERTED_CREDIT');
    assert.equal(conv.body.order.interest_rate_bps, 500);
    assert.equal(conv.body.order.interest_cents, 500); // 5% de S/ 100
    assert.equal(conv.body.order.total_due_cents, 10_500);

    // Crédito por niveles comprando a Merchant B (comercio en network_suppliers; 3 cuotas quincenales bajo tope BCRP)
    const cred = await call(
      'POST',
      '/credit/purchases',
      {
        provider_id: merchantB.id,
        total_cents: 40_000,
        installments: 3,
        pin: PIN,
        idempotency_key: 'idem-v3-credit-network-001'
      },
      merchantA.headers
    );
    assert.equal(cred.status, 201);
    assert.ok(cred.body.purchase_id);

    // Resumen unificado Fase 4 + v2/products actualizado
    const summary = await call('GET', '/merchants/me/phase4/summary', undefined, merchantA.headers);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.bnpl.grace_days, 2);
    assert.equal(summary.body.store.active, true);

    const prods = await call('GET', '/merchants/me/v2/products', undefined, merchantA.headers);
    assert.equal(prods.status, 200);
    assert.equal(prods.body.products.find((p: Json) => p.code === 'AGENTIC_STORE').status, 'ACTIVE');
    assert.equal(prods.body.products.find((p: Json) => p.code === 'BNPL_DAILY').status, 'ACTIVE');
    assert.equal(prods.body.products.find((p: Json) => p.code === 'LEVEL_CREDIT').status, 'ACTIVE');
  });

  test('v3.1 · Agente WhatsApp Meta Cloud API multi-comercio: cifrado de token, webhook por phone_number_id, botones interactivos y estados READ', async () => {
    // 1. Activar suscripción del Agente de ventas
    const sub = await call(
      'POST',
      '/merchants/me/v2/subscriptions',
      { product_code: 'SALES_AGENT', plan_code: 'BASICO', billing_cycle: 'MONTHLY' },
      merchantA.headers
    );
    assert.equal(sub.status, 201);

    // 2. Guardar credenciales Meta Cloud API propias del comercio (token cifrado AES-256-GCM en BD)
    const metaPhoneId = '109876543210987';
    const saveMeta = await call(
      'PUT',
      '/agent/meta-cloud',
      {
        phone_number_id: metaPhoneId,
        waba_id: '209876543210111',
        access_token: 'EAATEST_super_secret_meta_cloud_token_001',
        display_phone: '987111222'
      },
      merchantA.headers
    );
    assert.equal(saveMeta.status, 200);
    assert.equal(saveMeta.body.connected, true);
    assert.equal(saveMeta.body.mode, 'MERCHANT_META_CLOUD');

    // Overview muestra estado Meta Cloud live pero NUNCA filtra el token
    const ov = await call('GET', '/agent/overview', undefined, merchantA.headers);
    assert.equal(ov.status, 200);
    assert.equal(ov.body.meta_cloud.mode, 'MERCHANT_META_CLOUD');
    assert.equal(ov.body.meta_cloud.live, true);
    assert.equal(ov.body.meta_cloud.phone_number_id, metaPhoneId);
    assert.equal(ov.body.meta_cloud.has_custom_token, true);
    assert.equal(JSON.stringify(ov.body).includes('EAATEST_super_secret'), false);

    // 3. Prueba de envío directo vía Meta Cloud API
    const testSend = await call('POST', '/agent/whatsapp/test', { to_phone: '987111222' }, merchantA.headers);
    assert.equal(testSend.status, 200);
    assert.equal(testSend.body.provider, 'META_WHATSAPP');
    assert.equal(testSend.body.delivered, true);
    assert.ok(String(testSend.body.message_id).startsWith('wamid.test_'));

    // 4. Webhook entrante oficial de Meta enrutado automáticamente por metadata.phone_number_id
    const inbound1 = await call('POST', '/agent/webhook/whatsapp', {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { display_phone_number: '51987111222', phone_number_id: metaPhoneId },
                contacts: [{ wa_id: '51944556677', profile: { name: 'Mateo WhatsApp' } }],
                messages: [
                  {
                    from: '51944556677',
                    id: 'wamid.in_0001',
                    type: 'text',
                    text: { body: 'Hola, cuánto cuesta la Casaca Denim Premium?' }
                  }
                ]
              }
            }
          ]
        }
      ]
    });
    assert.equal(inbound1.status, 200);
    assert.ok(Array.isArray(inbound1.body.processed));
    assert.equal(inbound1.body.processed.length, 1);
    const firstProcessed = inbound1.body.processed[0] as Json;
    assert.equal(firstProcessed.delivery_provider, 'META_WHATSAPP');
    assert.equal(firstProcessed.delivery_status, 'SENT');
    assert.ok(firstProcessed.conversation_id);
    assert.ok(Array.isArray(firstProcessed.buttons) && firstProcessed.buttons.length >= 2);
    const convId = firstProcessed.conversation_id as string;
    const replyWamid = firstProcessed.wamid as string;

    // 5. Webhook de botón interactivo nativo ORDER:<prodId> -> genera cobro pendiente en WhatsApp
    const inbound2 = await call('POST', '/agent/webhook/whatsapp', {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { display_phone_number: '51987111222', phone_number_id: metaPhoneId },
                contacts: [{ wa_id: '51944556677', profile: { name: 'Mateo WhatsApp' } }],
                messages: [
                  {
                    from: '51944556677',
                    id: 'wamid.in_0002',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: { id: `ORDER:${prodCasacaId}`, title: 'Pedir Casaca' }
                    }
                  }
                ]
              }
            }
          ]
        }
      ]
    });
    assert.equal(inbound2.status, 200);
    assert.ok(Array.isArray(inbound2.body.processed) && inbound2.body.processed.length === 1);
    assert.ok((inbound2.body.processed[0] as Json).payment_request_id);

    // 6. Webhook de estado READ desde Meta -> actualiza delivery_status del wamid a READ
    const statusUpdate = await call('POST', '/agent/webhook/whatsapp', {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { display_phone_number: '51987111222', phone_number_id: metaPhoneId },
                statuses: [{ id: replyWamid, status: 'read', recipient_id: '51944556677' }]
              }
            }
          ]
        }
      ]
    });
    assert.equal(statusUpdate.status, 200);
    assert.equal(statusUpdate.body.statuses_updated, 1);

    // 7. Consultar conversación G5: verifica whatsapp_chat_url, meta_cloud_live y tick READ
    const convDetail = await call('GET', `/agent/conversations/${convId}`, undefined, merchantA.headers);
    assert.equal(convDetail.status, 200);
    assert.equal(convDetail.body.meta_cloud_live, true);
    assert.ok(String(convDetail.body.whatsapp_chat_url).includes('https://wa.me/51944556677'));
    const readMsg = (convDetail.body.messages as Json[]).find((m) => m.wamid === replyWamid);
    assert.ok(readMsg);
    assert.equal(readMsg.delivery_status, 'READ');
    assert.equal(readMsg.delivery_provider, 'META_WHATSAPP');

    // 8. Simulador de mensaje entrante en Sandbox funciona sobre el mismo comercio
    const sim = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      { customer_name: 'Mateo WhatsApp', customer_phone: '944556677', text: 'catalogo' },
      merchantA.headers
    );
    assert.equal(sim.status, 201);
    assert.equal(sim.body.sandbox, true);
    assert.ok(sim.body.result?.conversation_id);
  });

  test('v3.1 · Biometría estilo Yape (Enclave Seguro / Keystore EC P-256 + PIN + OTP + login sin PIN + revocación)', async () => {
    const devId = 'dev_v3_merchant_a';

    // 1. Paso 1 con PIN incorrecto -> 401
    const badStart = await call(
      'POST',
      '/auth/biometric/enroll/start',
      { pin: '000000', channel: 'WHATSAPP' },
      merchantA.headers
    );
    assert.equal(badStart.status, 401);

    // 2. Paso 1 con PIN correcto -> genera OTP de 6 dígitos (en sandbox devuelve dev_code)
    const start = await call(
      'POST',
      '/auth/biometric/enroll/start',
      { pin: PIN, channel: 'WHATSAPP' },
      merchantA.headers
    );
    assert.equal(start.status, 201);
    assert.ok(start.body.otp_id);
    assert.ok(/^\d{6}$/.test(String(start.body.dev_code)));

    // 3. Simular Secure Enclave / Android Keystore: genera par EC P-256 (private key nunca sale del equipo)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spkiDerBase64 = (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');

    // Paso 2 con OTP incorrecto -> 401
    const badOtp = await call(
      'POST',
      '/auth/biometric/enroll/complete',
      { otp_id: start.body.otp_id, otp_code: '999999', publicKey: spkiDerBase64 },
      merchantA.headers
    );
    assert.equal(badOtp.status, 401);

    // Paso 2+3 con OTP válido + llave pública SPKI DER -> registrada
    const complete = await call(
      'POST',
      '/auth/biometric/enroll/complete',
      { otp_id: start.body.otp_id, otp_code: start.body.dev_code, publicKey: spkiDerBase64 },
      merchantA.headers
    );
    assert.equal(complete.status, 201);
    assert.equal(complete.body.enrolled, true);
    assert.equal(complete.body.algorithm, 'ECDSA_P256_SHA256');

    // 4. Login estilo Yape (sin PIN ni headers de sesión): pedir desafío aleatorio de 256 bits
    const ch = await call('POST', '/auth/biometric/login/challenge', {
      merchant_id: merchantA.id,
      device_id: devId
    });
    assert.equal(ch.status, 201);
    assert.ok(ch.body.challenge_id);
    assert.match(String(ch.body.challenge), /^[0-9a-f]{64}$/);

    // 5. Firma forjada con otra llave EC -> 401 BIOMETRIC_SIGNATURE_INVALID
    const attacker = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const fakeSig = crypto
      .createSign('SHA256')
      .update(Buffer.from(ch.body.challenge as string, 'hex'))
      .sign(attacker.privateKey)
      .toString('base64');
    const badVerify = await call('POST', '/auth/biometric/login/verify', {
      challenge_id: ch.body.challenge_id,
      signature: fakeSig,
      device_id: devId
    });
    assert.equal(badVerify.status, 401);
    assert.equal(badVerify.body.error?.code, 'BIOMETRIC_SIGNATURE_INVALID');

    // 6. Firma auténtica del Enclave Seguro -> emite tokens reales sin PIN!
    const ch2 = await call('POST', '/auth/biometric/login/challenge', {
      phone: '987111222',
      device_id: devId
    });
    assert.equal(ch2.status, 201);
    const realSig = crypto
      .createSign('SHA256')
      .update(Buffer.from(ch2.body.challenge as string, 'hex'))
      .sign(privateKey)
      .toString('base64');

    const okLogin = await call('POST', '/auth/biometric/login/verify', {
      challenge_id: ch2.body.challenge_id,
      signature: realSig,
      device_id: devId,
      device_label: 'Android Keystore Test'
    });
    assert.equal(okLogin.status, 201);
    assert.equal(okLogin.body.biometric_verified, true);
    assert.equal(okLogin.body.merchant_id, merchantA.id);
    assert.ok(okLogin.body.access_token);
    assert.ok(okLogin.body.identity_token);
    assert.ok(okLogin.body.refresh_token);
    merchantA.headers['X-Merchant-Token'] = okLogin.body.identity_token;

    // Verificar que el token emitido por biometría accede a rutas protegidas del comercio
    const bioHome = await call('GET', '/merchants/me/v2/home', undefined, {
      'X-Merchant-Id': okLogin.body.merchant_id,
      'X-Merchant-Token': okLogin.body.identity_token,
      'X-Device-Id': devId
    });
    assert.equal(bioHome.status, 200);
    assert.ok(typeof bioHome.body.business_name === 'string' && bioHome.body.business_name.length > 0);

    // 7. Reintento / replay del mismo challenge -> 409 CHALLENGE_USED
    const replay = await call('POST', '/auth/biometric/login/verify', {
      challenge_id: ch2.body.challenge_id,
      signature: realSig,
      device_id: devId
    });
    assert.equal(replay.status, 409);

    // 8. Revocar biometría del equipo -> próximos challenges devuelven 404 BIOMETRIC_NOT_ENROLLED
    const rev = await call('POST', '/auth/biometric/revoke', {}, {
      'X-Merchant-Id': okLogin.body.merchant_id,
      'X-Merchant-Token': okLogin.body.identity_token,
      'X-Device-Id': devId
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.body.revoked, true);

    const afterRev = await call('POST', '/auth/biometric/login/challenge', {
      merchant_id: merchantA.id,
      device_id: devId
    });
    assert.equal(afterRev.status, 404);
    assert.equal(afterRev.body.error?.code, 'BIOMETRIC_KEY_NOT_FOUND');
  });

  test('v3.2 ACTPRD Fase 3a · Tienda T1–T6, stock con reserva, entrega, 360 Pay Modo A, código entrega O2 y devolución O3 con Nota de Crédito', async () => {
    // T2: configurar stock finito = 3, categoría, descripción y sugerencia IA
    const sug = await call('POST', `/store/me/products/${prodCasacaId}/suggest-description`, { category: 'Ropa y moda' }, merchantA.headers);
    assert.equal(sug.status, 200);
    assert.ok(String(sug.body.suggestion).includes('Casaca Denim Premium'));

    const updProd = await call(
      'PUT',
      `/store/me/products/${prodCasacaId}`,
      {
        description: sug.body.suggestion,
        category: 'Ropa y moda',
        variants: [{ name: 'Talla', options: ['M', 'L'] }],
        stock: 3,
        visible: true,
        agent_excluded: false
      },
      merchantA.headers
    );
    assert.equal(updProd.status, 200);
    assert.equal(updProd.body.product.available_stock, 3);

    // T3: configurar métodos de entrega (Recojo gratis + Delivery local S/ 12)
    const delSave = await call(
      'PUT',
      '/store/me/delivery',
      {
        methods: [
          { type: 'PICKUP', label: 'Recojo en Gamarra', zones: ['La Victoria'], fee_cents: 0, eta_text: '1 h', active: true },
          { type: 'LOCAL', label: 'Delivery Lima', zones: ['Miraflores', 'Surco', 'San Isidro'], fee_cents: 1200, eta_text: 'Hoy 3 h', active: true }
        ]
      },
      merchantA.headers
    );
    assert.equal(delSave.status, 200);
    assert.equal(delSave.body.methods.length, 2);

    // T4: controles de agentes (ALL + tope S/ 1,500)
    const agCtrl = await call('PUT', '/store/me/agents', { agents_mode: 'ALL', agent_max_order_cents: 150_000 }, merchantA.headers);
    assert.equal(agCtrl.status, 200);

    // W1: página pública oficial /t/:slug (ACTPRD) contiene UCP, MCP y Libro de Reclamaciones
    const pageT = await fetch(`${origin}/t/${storeSlug}`);
    assert.equal(pageT.status, 200);
    const htmlT = await pageT.text();
    assert.ok(htmlT.includes('UCP + MCP'));
    assert.ok(htmlT.includes('Libro de Reclamaciones'));

    // W3/W4: pedido web con cupón 360 Pay (Modo A) x2 -> reserva 2 unidades (disponible pasa 3 -> 1)
    const ord = await call('POST', `/store/public/${storeSlug}/orders`, {
      items: [{ product_id: prodCasacaId, qty: 2 }],
      buyer_name: 'Sofía Web',
      buyer_phone: '922334455',
      delivery_type: 'LOCAL',
      delivery_address: 'Av. Larco 450, Miraflores',
      payment_method: 'PAY360_COUPON',
      channel: 'WEB'
    });
    assert.equal(ord.status, 201);
    assert.equal(ord.body.status, 'PENDING_PAYMENT');
    assert.equal(ord.body.shipping_cents, 1200);
    assert.equal(ord.body.total_cents, 25_200);
    assert.ok(ord.body.payment?.payment_code);

    const prodsAfterReserve = await call('GET', '/store/me/products', undefined, merchantA.headers);
    const casacaAfterReserve = prodsAfterReserve.body.items.find((p: Json) => p.product_id === prodCasacaId);
    assert.equal(casacaAfterReserve.reserved_stock, 2);
    assert.equal(casacaAfterReserve.available_stock, 1);

    // Webhook firmado 360 Pay (sandbox/360pay/pay-order) -> marca PAID, descuenta stock real, emite boleta y revela delivery_code
    const paid360 = await call('POST', '/sandbox/360pay/pay-order', { order_id: ord.body.id, method: 'YAPE' });
    assert.equal(paid360.status, 200);
    assert.equal(paid360.body.webhook.reason, 'ORDER_PAID');
    assert.ok(paid360.body.webhook.boleta_number);
    assert.match(String(paid360.body.webhook.delivery_code), /^[A-Z0-9]{6}$/);
    const delCode = String(paid360.body.webhook.delivery_code);

    const prodsAfterPay = await call('GET', '/store/me/products', undefined, merchantA.headers);
    const casacaAfterPay = prodsAfterPay.body.items.find((p: Json) => p.product_id === prodCasacaId);
    assert.equal(casacaAfterPay.stock, 1);
    assert.equal(casacaAfterPay.reserved_stock, 0);

    // O2: Aceptar -> En camino -> Código incorrecto rechazado (422) -> Código correcto marca DELIVERED
    const acc = await call('POST', `/store/me/orders/${ord.body.id}/accept`, {}, merchantA.headers);
    assert.equal(acc.status, 200);
    assert.equal(acc.body.status, 'ACCEPTED');

    const shp = await call('POST', `/store/me/orders/${ord.body.id}/ship`, {}, merchantA.headers);
    assert.equal(shp.status, 200);
    assert.equal(shp.body.status, 'SHIPPED');

    const badDel = await call('POST', `/store/me/orders/${ord.body.id}/deliver`, { delivery_code: '000000' }, merchantA.headers);
    assert.equal(badDel.status, 422);
    assert.equal(badDel.body.error?.code, 'DELIVERY_CODE_INVALID');

    const okDel = await call('POST', `/store/me/orders/${ord.body.id}/deliver`, { delivery_code: delCode }, merchantA.headers);
    assert.equal(okDel.status, 200);
    assert.equal(okDel.body.status, 'DELIVERED');
  });

  test('v3.2 ACTPRD Fase 3b · Protocolos UCP + servidor MCP (7 operaciones) y Comprador Presupuesto con PIN + Propuestas + Aprendizaje borrable', async () => {
    // 1. /.well-known/ucp
    const wk = await fetch(`${origin}/.well-known/ucp`);
    assert.equal(wk.status, 200);
    const wkJson = (await wk.json()) as Json;
    assert.equal(wkJson.protocol, 'ucp/2026-01');
    assert.equal(wkJson.custody, false);
    assert.equal(wkJson.operations.length, 28);

    // 2. Registrar agente externo UCP/MCP y probar las 28 herramientas vía servidor MCP JSON-RPC 2.0
    const regAg = await call('POST', '/ucp/agents/register', { name: 'ChatGPT Pilot', owner: 'openai-demo', protocol: 'MCP' });
    assert.equal(regAg.status, 201);
    assert.ok(String(regAg.body.api_key).startsWith('kag_'));
    const agHeaders = { 'X-Kuota-Agent-Key': String(regAg.body.api_key) };

    const mcpList = await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(mcpList.status, 200);
    assert.equal(mcpList.body.result.tools.length, 28);

    // MCP: store.describe + catalog.search + cart.quote + order.create + order.payment + order.status + order.cancel
    const mcpQuote = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'cart.quote', arguments: { slug: storeSlug, items: [{ product_id: prodCasacaId, qty: 1 }], delivery_type: 'PICKUP' } }
      },
      agHeaders
    );
    assert.equal(mcpQuote.status, 200);
    assert.equal(mcpQuote.body.result.isError, false);
    const quoteId = mcpQuote.body.result.structuredContent.quote_id as string;
    assert.ok(quoteId);

    const mcpOrder = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'order.create', arguments: { quote_id: quoteId, buyer_name: 'Usuario ChatGPT', buyer_phone: '933112233' } }
      },
      agHeaders
    );
    assert.equal(mcpOrder.status, 200);
    const extOrderId = mcpOrder.body.result.structuredContent.order.id as string;
    assert.equal(mcpOrder.body.result.structuredContent.order.channel, 'EXTERNAL_AGENT');
    assert.equal(mcpOrder.body.result.structuredContent.order.agent_name, 'ChatGPT Pilot');

    const mcpPayInfo = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'order.payment', arguments: { order_id: extOrderId } } },
      agHeaders
    );
    assert.ok(mcpPayInfo.body.result.structuredContent.payment_code);

    // Cancelar antes del pago vía MCP -> debe liberar la 1 unidad reservada de Casaca
    const mcpCancel = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'order.cancel', arguments: { order_id: extOrderId } } },
      agHeaders
    );
    assert.equal(mcpCancel.body.result.structuredContent.cancelled, true);

    // 3. Comprador B7: presupuesto autorizado exige PIN (cero custodia)
    const badBudget = await call('PUT', '/buyer/budget', { monthly_cents: 80_000, per_order_max_cents: 30_000, pin: '000000' }, buyerHeaders);
    assert.equal(badBudget.status, 401);

    const okBudget = await call('PUT', '/buyer/budget', { monthly_cents: 80_000, per_order_max_cents: 30_000, pin: PIN }, buyerHeaders);
    assert.equal(okBudget.status, 200);
    assert.equal(okBudget.body.monthly_cents, 80_000);
    assert.equal(okBudget.body.custody, false);

    // 4. B2/B3: Comprador pide al agente -> 1 a 3 propuestas explicadas -> elige -> genera cupón 360 Pay Modo A
    const chatRes = await call('POST', '/buyer/agent/messages', { body: 'Necesito una casaca denim', district: 'Miraflores' }, buyerHeaders);
    assert.equal(chatRes.status, 201);
    assert.ok(Array.isArray(chatRes.body.proposals) && chatRes.body.proposals.length >= 1);
    const chosenPropId = chatRes.body.proposals[0].id as string;

    const chosen = await call('POST', `/buyer/proposals/${chosenPropId}/choose`, { delivery_address: 'Av. Pardo 210' }, buyerHeaders);
    assert.equal(chosen.status, 201);
    assert.equal(chosen.body.mode, 'MODE_A_APPROVE_IN_BANK');
    assert.equal(chosen.body.order.status, 'PENDING_PAYMENT');
    assert.ok(chosen.body.payment?.payment_code);
    const bOrderId = chosen.body.order.id as string;

    // 5. Pagar cupón 360 Pay (B4) -> confirmar entrega (B6) -> valorar 5★ (entrena agente) -> devolución + Nota de Crédito (O3) -> borrar memoria (B8)
    const bPaid = await call('POST', '/sandbox/360pay/pay-order', { order_id: bOrderId, method: 'YAPE' });
    assert.equal(bPaid.status, 200);

    const bDeliv = await call('POST', `/buyer/orders/${bOrderId}/confirm-delivery`, {}, buyerHeaders);
    assert.equal(bDeliv.status, 200);
    assert.equal(bDeliv.body.status, 'DELIVERED');

    const bRate = await call('POST', `/buyer/orders/${bOrderId}/rate`, { rating: 5, comment: 'Excelente calidad y entrega rápida' }, buyerHeaders);
    assert.equal(bRate.status, 200);
    assert.equal(bRate.body.learned_preferences.length, 1);

    // B6 -> O3: comprador solicita devolución y comercio sube constancia Yape -> emite Nota de Crédito
    const bRef = await call('POST', `/buyer/orders/${bOrderId}/refunds`, { reason: 'Cambio de talla M a L' }, buyerHeaders);
    assert.equal(bRef.status, 201);

    const mResolve = await call(
      'POST',
      `/store/me/orders/${bOrderId}/refunds/${bRef.body.id}/resolve`,
      { decision: 'APPROVE', proof_ref: 'OP-YAPE-998877', proof_channel: 'YAPE' },
      merchantA.headers
    );
    assert.equal(mResolve.status, 200);
    assert.equal(mResolve.body.status, 'COMPLETED');
    assert.match(String(mResolve.body.credit_note_number), /^NC01-\d{6}$/);

    // B8: Ley 29733 — borrar todo lo que el agente aprendió
    const cleared = await call('DELETE', '/buyer/learned-preferences', undefined, buyerHeaders);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.items.length, 0);
  });

  test('v3.3 · Agente WhatsApp unificado con Tienda (/t/:slug, stock real + alternativas si agotado, pedidos O1 360 Pay) y Meta Embedded Signup', async () => {
    // Asegurar que accept_kuota_payments esté activo para crear pedidos O1 con cupón 360 Pay desde WhatsApp
    const cfgUpd = await call('PUT', '/agent/config', { accept_kuota_payments: true }, merchantA.headers);
    assert.equal(cfgUpd.status, 200);

    // 1. Poner stock = 0 en Casaca Denim (queda agotada) mientras Polo Pima sigue disponible
    const zeroStock = await call(
      'PUT',
      `/store/me/products/${prodCasacaId}`,
      { stock: 0, visible: true, agent_excluded: false },
      merchantA.headers
    );
    assert.equal(zeroStock.status, 200);
    assert.equal(zeroStock.body.product.available_stock, 0);

    // Cliente pregunta en WhatsApp por la Casaca agotada -> el agente avisa sin stock y ofrece alternativa con botón!
    const oosRes = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      { customer_name: 'Diego WA', customer_phone: '977889900', text: 'Quiero comprar la Casaca Denim Premium' },
      merchantA.headers
    );
    assert.equal(oosRes.status, 201);
    assert.equal(oosRes.body.result.out_of_stock, true);
    assert.ok(String(oosRes.body.result.reply).toLowerCase().includes('agotado'));
    assert.ok(String(oosRes.body.result.reply).includes(`/t/${storeSlug}`));
    assert.ok(Array.isArray(oosRes.body.result.buttons) && oosRes.body.result.buttons.some((b: Json) => String(b.id).startsWith('ORDER:')));

    // 2. Cliente pide el Polo Algodon Pima (con stock disponible) -> crea pedido real en store_orders (O1) con cupón 360 Pay!
    const orderWa = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      { customer_name: 'Diego WA', customer_phone: '977889900', text: 'Quiero comprar el Polo Algodon Pima' },
      merchantA.headers
    );
    assert.equal(orderWa.status, 201);
    assert.ok(orderWa.body.result.store_order_id);
    assert.ok(orderWa.body.result.pay360_code);
    assert.ok(String(orderWa.body.result.reply).includes('360pay'));

    // Verificar que el pedido de WhatsApp aparece en Ventas -> Pedidos (O1) con canal WHATSAPP
    const o1List = await call('GET', '/store/me/orders?channel=WHATSAPP', undefined, merchantA.headers);
    assert.equal(o1List.status, 200);
    const waOrd = (o1List.body.items as Json[]).find((o) => o.id === orderWa.body.result.store_order_id);
    assert.ok(waOrd);
    assert.equal(waOrd.channel, 'WHATSAPP');
    assert.equal(waOrd.status, 'PENDING_PAYMENT');

    // 3. Meta Embedded Signup (Tech Provider): config + exchange OAuth code
    const esCfg = await call('GET', '/agent/meta/embedded-signup/config', undefined, merchantA.headers);
    assert.equal(esCfg.status, 200);
    assert.ok(String(esCfg.body.webhook_url).includes('/api/v1/agent/webhook/whatsapp'));

    const esExch = await call(
      'POST',
      '/agent/meta/embedded-signup/exchange',
      { code: 'META_TEST_CODE_9911', display_phone: '51987111222' },
      merchantA.headers
    );
    assert.equal(esExch.status, 200);
    assert.equal(esExch.body.connected, true);
    assert.equal(esExch.body.mode, 'MERCHANT_META_CLOUD');
    assert.equal(esExch.body.webhook_subscribed, true);

    // 4. Hardening Meta Cloud: rechaza Verify Token / tokens sin prefijo EAA, limpia "Bearer ", y usa hello_world antes de ventana 24h
    const badVerifyTok = await call(
      'PUT',
      '/agent/meta-cloud',
      { phone_number_id: '109876543210987', access_token: 'kuota_meta_wa_2026' },
      merchantA.headers
    );
    assert.equal(badVerifyTok.status, 422);
    assert.equal(badVerifyTok.body.error?.code, 'META_TOKEN_IS_VERIFY_TOKEN');

    const badShortTok = await call(
      'PUT',
      '/agent/meta-cloud',
      { phone_number_id: '109876543210987', access_token: 'abc123_not_a_meta_token' },
      merchantA.headers
    );
    assert.equal(badShortTok.status, 422);
    assert.equal(badShortTok.body.error?.code, 'META_TOKEN_INVALID');

    // Acepta y sanitiza token con "Bearer ", comillas y espacios/saltos accidentales
    const bearerTok = await call(
      'PUT',
      '/agent/meta-cloud',
      { phone_number_id: '109876543210987', access_token: '  "Bearer EAATEST_sanitized_token_with_prefix_001"\n' },
      merchantA.headers
    );
    assert.equal(bearerTok.status, 200);
    assert.equal(bearerTok.body.connected, true);

    // Primer test a número sin ventana 24h -> usa plantilla hello_world
    const testTpl = await call('POST', '/agent/whatsapp/test', { to_phone: '933643445' }, merchantA.headers);
    assert.equal(testTpl.status, 200);
    assert.equal(testTpl.body.delivered, true);
    assert.equal(testTpl.body.used_template, 'hello_world');
    assert.ok(String(testTpl.body.note).includes('hello_world'));

    // Tras mensaje entrante de ese mismo número (ventana 24h abierta) -> usa texto directo
    const testText = await call('POST', '/agent/whatsapp/test', { to_phone: '977889900' }, merchantA.headers);
    assert.equal(testText.status, 200);
    assert.equal(testText.body.delivered, true);
    assert.equal(testText.body.used_template, null);

    // Desconectar Meta Cloud vuelve a SANDBOX
    const disc = await call('PUT', '/agent/meta-cloud', { disconnect: true }, merchantA.headers);
    assert.equal(disc.status, 200);
    assert.equal(disc.body.disconnected, true);
  });

  test('v5.15 · Conexión fácil de WhatsApp en backend (sin OpenWA): Quick Connect 1 toque, auto-verificación por webhook CONECTAR KQ-XXXX, estado en vivo y desconexión', async () => {
    // 1. Conexión rápida 1 toque por celular
    const qc = await call(
      'POST',
      '/agent/whatsapp/quick-connect',
      { whatsapp_phone: '933643445' },
      merchantA.headers
    );
    assert.equal(qc.status, 200);
    assert.equal(qc.body.connected, true);
    assert.equal(qc.body.provider, 'META_CLOUD');
    assert.equal(qc.body.whatsapp_phone, '+51933643445');
    assert.match(String(qc.body.verification_code), /^KQ-\d{4}$/);
    assert.ok(String(qc.body.whatsapp_verify_url).startsWith('https://wa.me/'));

    // 2. Estado en vivo GET /agent/whatsapp/status
    const st = await call('GET', '/agent/whatsapp/status', undefined, merchantA.headers);
    assert.equal(st.status, 200);
    assert.equal(st.body.connected, true);
    assert.equal(st.body.provider, 'META_CLOUD');

    // 3. Auto-verificación por webhook oficial cuando el comercio envía "CONECTAR KQ-XXXX"
    const whVerify = await call('POST', '/agent/webhook/whatsapp', {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { display_phone_number: '51919737886', phone_number_id: '999000111' },
                contacts: [{ wa_id: '51933643445', profile: { name: 'Modas Ana' } }],
                messages: [
                  {
                    id: 'wamid.connect_verify_001',
                    from: '51933643445',
                    type: 'text',
                    text: { body: `CONECTAR ${qc.body.verification_code}` }
                  }
                ]
              }
            }
          ]
        }
      ]
    });
    assert.equal(whVerify.status, 200);
    assert.equal(whVerify.body.processed?.[0]?.status, 'MERCHANT_WHATSAPP_VERIFIED');

    // 4. Overview ya no expone OpenWA y mantiene Meta Cloud / Direct Link limpio
    const ov = await call('GET', '/agent/overview', undefined, merchantA.headers);
    assert.equal(ov.status, 200);
    assert.equal(ov.body.openwa, undefined);
    assert.equal(ov.body.config.whatsapp_connected, true);

    // 5. Envío de confirmación vía /agent/whatsapp/test (sin credenciales Meta reales -> simulado honesto en SANDBOX)
    const testWa = await call('POST', '/agent/whatsapp/test', { to_phone: '933643445' }, merchantA.headers);
    assert.equal(testWa.status, 200);
    assert.equal(testWa.body.provider, 'SANDBOX');
    assert.equal(testWa.body.simulated, true);
    assert.equal(testWa.body.delivered, false);

    // 6. Desconectar limpiamente y reactivar para pruebas siguientes
    const disc = await call('POST', '/agent/whatsapp/disconnect', {}, merchantA.headers);
    assert.equal(disc.status, 200);
    assert.equal(disc.body.disconnected, true);

    const reconn = await call('POST', '/agent/whatsapp/quick-connect', { whatsapp_phone: '933643445' }, merchantA.headers);
    assert.equal(reconn.status, 200);
    assert.equal(reconn.body.connected, true);
  });

  test('v3.5 · Crédito por niveles (compra activa + TEA + promoción automática Nivel 1->2), Avatar Comprador (PNG/WebP/JPEG) y Cerebro IA Bot (horarios + personales vs clientes + pausa por dueño)', async () => {
    // 1. Crédito por niveles: verificar /credit/purchases/active (creada en Fase 4) y liquidar / pagar 3 cuotas -> sube a Nivel 2!
    const activeBefore = await call('GET', '/credit/purchases/active', undefined, merchantA.headers);
    assert.equal(activeBefore.status, 200);
    assert.ok(activeBefore.body?.id);
    assert.ok(typeof activeBefore.body?.tea_pct === 'number');
    assert.ok(Array.isArray(activeBefore.body?.installments) && activeBefore.body.installments.length === 3);

    for (let idx = 0; idx < activeBefore.body.installments.length; idx++) {
      const inst = activeBefore.body.installments[idx];
      const pay = await call('POST', `/credit/installments/${inst.id}/pay`, {}, merchantA.headers);
      assert.equal(pay.status, 200);
      assert.equal(pay.body.success, true);
      if (idx === 2) {
        assert.equal(pay.body.purchase_settled, true);
        assert.equal(pay.body.promoted, true);
        assert.equal(pay.body.level, 2);
      }
    }

    const lineAfter = await call('GET', '/credit/line', undefined, merchantA.headers);
    assert.equal(lineAfter.status, 200);
    assert.equal(lineAfter.body.level.level, 2);
    assert.equal(lineAfter.body.line.used_cents, 0);

    // 2. Avatar de Comprador (formato PNG válido > 500 bytes, servicio público con MIME correcto y borrado)
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakePng = Buffer.concat([pngHeader, Buffer.alloc(600, 0x22)]).toString('base64');
    const avPut = await call('PUT', '/buyer/avatar', { image: `data:image/png;base64,${fakePng}` }, buyerHeaders);
    assert.equal(avPut.status, 200);
    assert.ok(String(avPut.body.avatar_url).startsWith('/api/v1/public/avatar/'));

    const avFetch = await fetch(`${origin}${avPut.body.avatar_url}`);
    assert.equal(avFetch.status, 200);
    assert.equal(avFetch.headers.get('content-type'), 'image/png');

    const buyerMe = await call('GET', '/buyer/me', undefined, buyerHeaders);
    assert.equal(buyerMe.status, 200);
    assert.equal(buyerMe.body.avatar_url, avPut.body.avatar_url);

    const avDel = await call('DELETE', '/buyer/avatar', undefined, buyerHeaders);
    assert.equal(avDel.status, 200);
    assert.equal(avDel.body.avatar_url, null);

    // 3. Cerebro IA Bot: horarios + filtro personales vs clientes + probador en vivo
    const cfgRes = await call(
      'PUT',
      '/agent/config',
      {
        ai_enabled: true,
        business_instructions: 'Hacemos envíos a todo Lima en 24h y damos garantía de 7 días.',
        business_hours_enabled: true,
        business_hours: { tz: 'America/Lima', days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59' },
        after_hours_mode: 'AWAY_MESSAGE',
        after_hours_message: 'Estamos cerrados por hoy, compra en nuestra tienda 24/7.',
        contact_filter_mode: 'COMMERCIAL_ONLY',
        excluded_phones: ['999888777'],
        commercial_keywords: ['cotizacion', 'mayorista'],
        human_takeover_cooldown_min: 30
      },
      merchantA.headers
    );
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.body.contact_filter.mode, 'COMMERCIAL_ONLY');
    assert.deepEqual(cfgRes.body.contact_filter.excluded_phones, ['999888777']);

    // Mensaje de contacto excluido -> bloqueado
    const testExcl = await call(
      'POST',
      '/agent/brain/test',
      { customer_phone: '999888777', text: 'Hola quiero comprar un polo' },
      merchantA.headers
    );
    assert.equal(testExcl.status, 200);
    assert.equal(testExcl.body.would_reply, false);
    assert.equal(testExcl.body.reason, 'EXCLUDED_LIST');

    // Mensaje personal casual -> filtrado en COMMERCIAL_ONLY
    const testPersonal = await call(
      'POST',
      '/agent/brain/test',
      { customer_phone: '911334455', text: 'Hola mamá ya llegué a la casa' },
      merchantA.headers
    );
    assert.equal(testPersonal.status, 200);
    assert.equal(testPersonal.body.would_reply, false);
    assert.equal(testPersonal.body.reason, 'PERSONAL_CHAT_FILTERED');

    // Mensaje comercial con cantidad ("quiero 2 polos") -> detecta producto y qty=2
    const testOrder = await call(
      'POST',
      '/agent/brain/test',
      { customer_phone: '911334455', text: 'Hola, quiero 2 Polo Algodon Pima' },
      merchantA.headers
    );
    assert.equal(testOrder.status, 200);
    assert.equal(testOrder.body.would_reply, true);
    assert.equal(testOrder.body.would_create_order, true);
    assert.equal(testOrder.body.qty, 2);

    // Simulación fuera de horario -> devuelve mensaje de ausencia + link tienda
    const testAway = await call(
      'POST',
      '/agent/brain/test',
      { customer_phone: '911334455', text: 'Hola tienen catalogo?', simulate_after_hours: true },
      merchantA.headers
    );
    assert.equal(testAway.status, 200);
    assert.equal(testAway.body.would_reply, true);
    assert.equal(testAway.body.reason, 'AFTER_HOURS_AWAY');
    assert.ok(String(testAway.body.reply).includes('Estamos cerrados'));
  });

  test('v3.5.2 · Detector inteligente Yape/Plin/Bancos: distingue dinero recibido (INCOMING) vs yapeo de pago saliente (OUTGOING) vs promos/OTP (IGNORED)', async () => {
    // 1. Pruebas unitarias exhaustivas con textos reales de Yape, Plin y bancos peruanos
    const incomingCases = [
      {
        title: 'Confirmación de Pago',
        text: 'Yape! Juan Carlos Pérez te envió un pago por S/ 25.00. El cód. de seguridad es: 482',
        pkg: 'com.bcp.innovacxion.yapeapp',
        expectedChannel: 'YAPE',
        expectedCents: 2500,
        expectedPayer: 'Juan Carlos Pérez',
        expectedRef: 'SEG-482',
        expectedSec: '482'
      },
      {
        title: 'Yape',
        text: 'María López te yapeó S/ 1,250.50',
        pkg: 'com.bcp.innovacxion.yapeapp',
        expectedChannel: 'YAPE',
        expectedCents: 125050,
        expectedPayer: 'María López'
      },
      {
        title: 'Plin',
        text: '¡Recibiste un Plin! Sofía Ramos te plineó S/ 45.00',
        pkg: 'pe.com.interbank.mobilebanking',
        expectedChannel: 'PLIN',
        expectedCents: 4500,
        expectedPayer: 'Sofía Ramos'
      },
      {
        title: 'BBVA Perú',
        text: 'Plin recibido: S/ 60.00 de Andrea Silva',
        pkg: 'com.bbva.nxt_peru',
        expectedChannel: 'PLIN',
        expectedCents: 6000,
        expectedPayer: 'Andrea Silva'
      },
      {
        title: 'BCP',
        text: 'Recibiste una transferencia de S/ 350.00 de Empresa SAC. Nro Op: 00458921',
        pkg: 'com.bcp.bank.bcp',
        expectedChannel: 'BANK',
        expectedCents: 35000,
        expectedRef: '00458921'
      },
      {
        title: 'BBVA',
        text: 'Abono en tu cuenta por S/ 500.00. Op. 982341',
        pkg: 'com.bbva.nxt_peru',
        expectedChannel: 'BANK',
        expectedCents: 50000,
        expectedRef: '982341'
      },
      {
        title: 'Yape',
        text: 'Te yapeó Pedro Ruiz S/ 40.00',
        pkg: 'com.bcp.innovacxion.yapeapp',
        expectedChannel: 'YAPE',
        expectedCents: 4000,
        expectedPayer: 'Pedro Ruiz'
      }
    ];

    for (const c of incomingCases) {
      const r = classifyPaymentNotification(c.title, c.text, c.pkg);
      assert.equal(r.direction, 'INCOMING', `Debe ser INCOMING: ${c.title} | ${c.text} (fue ${r.direction}:${r.reason})`);
      assert.equal(r.channel, c.expectedChannel);
      assert.equal(r.amountCents, c.expectedCents);
      if (c.expectedPayer) assert.equal(r.payerName, c.expectedPayer);
      if (c.expectedRef) assert.equal(r.operationRef, c.expectedRef);
      if (c.expectedSec) assert.equal(r.securityCode, c.expectedSec);
    }

    const outgoingCases = [
      ['Yape', 'Yapeaste S/ 25.00 a Bodega Don Pepe', 'com.bcp.innovacxion.yapeapp'],
      ['Yapeo exitoso', 'Enviaste S/ 50.00 a Carlos Mendoza', 'com.bcp.innovacxion.yapeapp'],
      ['Confirmación de Pago', 'Realizaste un yapeo por S/ 30.00 a Tambo', 'com.bcp.innovacxion.yapeapp'],
      ['Confirmación de Pago', 'Yapeo exitoso a Pollería Rokys por S/ 65.00', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Tu yapeo de S/ 12.00 a Ana fue exitoso', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Pago de servicio exitoso: Luz del Sur por S/ 125.40', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Pagaste S/ 20.00 con QR en Plaza Vea', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Recarga exitosa de S/ 10.00 al 987654321', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Recibiste tu comprobante de pago por S/ 45.00 a Luz del Sur', 'com.bcp.innovacxion.yapeapp'],
      ['Plin', 'Plineaste S/ 40.00 a Juan Torres', 'pe.com.interbank.mobilebanking'],
      ['BCP', 'Consumo aprobado por S/ 89.90 en Wong', 'com.bcp.bank.bcp'],
      ['BBVA', 'Transferiste S/ 200.00 a Cuenta BCP', 'com.bbva.nxt_peru'],
      ['Scotiabank', 'Cargo en tu cuenta por S/ 49.90 - Netflix', 'pe.com.scotiabank.banca_movil'],
      ['BCP', 'Retiro en cajero por S/ 100.00', 'com.bcp.bank.bcp']
    ];

    for (const [title, text, pkg] of outgoingCases) {
      const r = classifyPaymentNotification(title, text, pkg);
      assert.equal(r.direction, 'OUTGOING', `Debe ser OUTGOING: ${title} | ${text} (fue ${r.direction}:${r.reason})`);
    }

    const ignoredCases = [
      ['Yape', '¡Gana S/ 50 yapeando tus servicios hoy!', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Pide tu crédito Yape hasta S/ 1,500 al instante', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Carlos te solicita un yapeo de S/ 30.00', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Tu código de aprobación es 482910 para tu operación de S/ 50.00', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Tu yapeo de S/ 25.00 no pudo realizarse', 'com.bcp.innovacxion.yapeapp'],
      ['Yape', 'Recordatorio: tu cuota de S/ 85.00 vence mañana', 'com.bcp.innovacxion.yapeapp']
    ];

    for (const [title, text, pkg] of ignoredCases) {
      const r = classifyPaymentNotification(title, text, pkg);
      assert.equal(r.direction, 'IGNORED', `Debe ser IGNORED: ${title} | ${text} (fue ${r.direction}:${r.reason})`);
    }

    // 2. Integración en POST /merchants/me/sales/ingest: solo registra INCOMING, rechaza OUTGOING y promos
    const batch = await call(
      'POST',
      '/merchants/me/sales/ingest',
      {
        events: [
          {
            client_id: 'cls_in_01',
            app_package: 'com.bcp.innovacxion.yapeapp',
            amount_cents: 2500,
            title: 'Confirmación de Pago',
            raw_text: 'Yape! Juan Carlos Pérez te envió un pago por S/ 25.00. El cód. de seguridad es: 482',
            device_timestamp: Date.now()
          },
          {
            client_id: 'cls_out_01',
            app_package: 'com.bcp.innovacxion.yapeapp',
            amount_cents: 1850,
            title: 'Yapeo exitoso',
            raw_text: 'Yapeaste S/ 18.50 a Bodega Don Pepe',
            device_timestamp: Date.now()
          },
          {
            client_id: 'cls_out_02',
            app_package: 'com.bcp.innovacxion.yapeapp',
            amount_cents: 6500,
            title: 'Confirmación de Pago',
            raw_text: 'Yapeo exitoso a Pollería Rokys por S/ 65.00',
            device_timestamp: Date.now()
          },
          {
            client_id: 'cls_promo_01',
            app_package: 'com.bcp.innovacxion.yapeapp',
            amount_cents: 5000,
            title: 'Yape',
            raw_text: '¡Gana S/ 50 yapeando tus servicios hoy!',
            device_timestamp: Date.now()
          }
        ]
      },
      merchantA.headers
    );
    assert.equal(batch.status, 201);
    assert.equal(batch.body.results[0].status, 'VALIDATED');
    assert.ok(batch.body.results[0].sale_id);
    assert.equal(batch.body.results[1].status, 'REJECTED');
    assert.equal(batch.body.results[1].reason, 'OUTGOING_PAYMENT');
    assert.equal(batch.body.results[2].status, 'REJECTED');
    assert.equal(batch.body.results[2].reason, 'OUTGOING_PAYMENT');
    assert.equal(batch.body.results[3].status, 'REJECTED');
    assert.equal(batch.body.results[3].reason, 'NOT_INCOMING_PAYMENT');

    // Verificar que la venta validada extrajo el pagador y el código de seguridad SEG-482
    const detail = await call('GET', `/merchants/me/sales/${batch.body.results[0].sale_id}`, undefined, merchantA.headers);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.payer_name, 'Juan Carlos Pérez');
    assert.equal(detail.body.operation_ref, 'SEG-482');
  });

  test('v3.6 · Registro de push tokens (FCM), bandeja ?unread=1 para WorkManager y Cierre de Caja Diario automático', async () => {
    // 1. Registrar token push del dispositivo Android
    const regPush = await call(
      'POST',
      '/merchants/me/devices/push-token',
      { token: 'fcm_test_token_android_0123456789abcdef', platform: 'android', device_id: 'dev_v3_merchant_a' },
      merchantA.headers
    );
    assert.equal(regPush.status, 201);
    assert.equal(regPush.body.registered, true);

    const pushStatus = await call('GET', '/merchants/me/devices/push-status', undefined, merchantA.headers);
    assert.equal(pushStatus.status, 200);
    assert.equal(pushStatus.body.active_devices, 1);

    // 2. Consultar reporte de Cierre de Caja de hoy (debe reflejar ventas validadas de merchantA)
    const closeReport = await call('GET', '/merchants/me/daily-close', undefined, merchantA.headers);
    assert.equal(closeReport.status, 200);
    assert.ok(closeReport.body.total_cents >= 2500);
    assert.ok(closeReport.body.count >= 1);
    assert.ok(closeReport.body.channels.yape.cents >= 2500);
    assert.ok(String(closeReport.body.whatsapp_text).includes('Cierre de caja'));

    // 3. Guardar horario personalizado del cierre diario (22:00 Lima)
    const updCfg = await call(
      'PUT',
      '/merchants/me/daily-close/settings',
      { enabled: true, close_hour: 22, send_whatsapp: true },
      merchantA.headers
    );
    assert.equal(updCfg.status, 200);
    assert.equal(updCfg.body.settings.close_hour, 22);

    // 4. Disparar cierre de caja ahora -> inserta notificación DAILY_CLOSE legible vía ?unread=1
    const sentClose = await call('POST', '/merchants/me/daily-close/send', {}, merchantA.headers);
    assert.equal(sentClose.status, 201);
    assert.equal(sentClose.body.sent, true);
    assert.ok(sentClose.body.notification_id);

    const unreadInbox = await call('GET', '/merchants/me/notifications/inbox?unread=1&limit=5', undefined, merchantA.headers);
    assert.equal(unreadInbox.status, 200);
    assert.ok(unreadInbox.body.unread_count >= 1);
    assert.ok((unreadInbox.body.items as Json[]).some((n) => n.id === sentClose.body.notification_id && n.kind === 'DAILY_CLOSE'));

    // 5. Desregistrar token push al cerrar sesión
    const unregPush = await call(
      'DELETE',
      '/merchants/me/devices/push-token',
      { device_id: 'dev_v3_merchant_a' },
      merchantA.headers
    );
    assert.equal(unregPush.status, 200);
    const pushStatusAfter = await call('GET', '/merchants/me/devices/push-status', undefined, merchantA.headers);
    assert.equal(pushStatusAfter.body.active_devices, 0);

    // 6. v3.7 · Analítica de tendencia 7 días y clientes frecuentes automáticos
    const insights = await call('GET', '/merchants/me/sales/insights?days=7', undefined, merchantA.headers);
    assert.equal(insights.status, 200);
    assert.equal(insights.body.days.length, 7);
    assert.equal(insights.body.days[6].is_today, true);
    assert.ok(insights.body.week_total_cents >= 2500);
    assert.ok(Array.isArray(insights.body.top_customers) && insights.body.top_customers.length >= 1);
    assert.ok((insights.body.top_customers as Json[]).some((c) => c.name === 'Juan Carlos Pérez'));
  });

  test('v3.8 · Health real de BD, compresión gzip, Caja en Vivo revocable y OpenGraph en /t y /pay', async () => {
    const originBase = base.replace(/\/api\/v1$/, '');

    // 1. Health con verificación real de Postgres + /health/deep
    const h = await call('GET', '/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.version, KUOTA_API_VERSION);
    assert.equal(h.body.latest_app_version_name, KUOTA_API_VERSION);
    assert.equal(h.body.latest_app_version_code, KUOTA_LATEST_APP_VERSION_CODE);
    assert.equal(h.body.db, 'ok');
    assert.equal(typeof h.body.db_latency_ms, 'number');

    const hd = await call('GET', '/health/deep');
    assert.equal(hd.status, 200);
    assert.equal(hd.body.checks.postgres.status, 'ok');

    // 2. Caja en Vivo multi-celular: crear, leer feed sin totales, HTML /caja/:token y revocar
    const createdLink = await call('POST', '/merchants/me/cashier-link', { label: 'Caja Turno Mañana' }, merchantA.headers);
    assert.equal(createdLink.status, 201);
    assert.ok(createdLink.body.link.token.length >= 16);
    assert.equal(createdLink.body.link.label, 'Caja Turno Mañana');

    const fetchedLink = await call('GET', '/merchants/me/cashier-link', undefined, merchantA.headers);
    assert.equal(fetchedLink.status, 200);
    assert.equal(fetchedLink.body.link.token, createdLink.body.link.token);

    const token = String(createdLink.body.link.token);
    const feed = await call('GET', `/public/cashier/${encodeURIComponent(token)}/feed`);
    assert.equal(feed.status, 200);
    assert.equal(feed.body.label, 'Caja Turno Mañana');
    assert.equal(feed.body.total_cents, undefined); // Privacidad estricta: nunca expone saldo ni total diario
    assert.ok(Array.isArray(feed.body.items) && feed.body.items.length >= 1);
    assert.ok((feed.body.items as Json[]).some((i) => i.payer_name === 'Juan Carlos Pérez' && i.security_code === '482'));

    const cajaRes = await fetch(`${originBase}/caja/${encodeURIComponent(token)}`, {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(cajaRes.status, 200);
    const cajaHtml = await cajaRes.text();
    assert.ok(cajaHtml.includes('Caja Turno Mañana'));
    assert.ok(cajaHtml.includes('Yape Parlante'));

    // Revocar enlace en 1 toque -> deja de funcionar al instante
    const revoked = await call('DELETE', '/merchants/me/cashier-link', undefined, merchantA.headers);
    assert.equal(revoked.status, 200);
    const afterRevoke = await call('GET', `/public/cashier/${encodeURIComponent(token)}/feed`);
    assert.equal(afterRevoke.status, 404);
    assert.equal(afterRevoke.body.error.code, 'CASHIER_LINK_REVOKED');

    // 3. OpenGraph dinámico en /t/:slug y /t/:slug/og.svg + /pay/:code/og.svg
    const storeRes = await fetch(`${originBase}/t/${storeSlug}`);
    assert.equal(storeRes.status, 200);
    const storeHtml = await storeRes.text();
    assert.ok(storeHtml.includes('property="og:title"'));
    assert.ok(storeHtml.includes('property="og:image"'));
    assert.ok(storeHtml.includes('twitter:card'));

    const ogSvgRes = await fetch(`${originBase}/t/${storeSlug}/og.svg`);
    assert.equal(ogSvgRes.status, 200);
    assert.ok((ogSvgRes.headers.get('content-type') || '').includes('image/svg+xml'));
    const ogSvg = await ogSvgRes.text();
    assert.ok(ogSvg.includes('TIENDA KUOTA'));

    const payRes = await fetch(`${originBase}/pay/codigo-inexistente`);
    assert.equal(payRes.status, 200);
    const payHtml = await payRes.text();
    assert.ok(payHtml.includes('property="og:title"'));
    assert.ok(payHtml.includes('/pay/codigo-inexistente/og.svg'));
  });

  test('v3.9 · X-Request-Id, Cuaderno de Fiado + recordatorio WA, Gastos + Utilidad Neta en Cierre de Caja y SSE en vivo', async () => {
    const originBase = base.replace(/\/api\/v1$/, '');

    // 1. Trazabilidad X-Request-Id en todas las respuestas
    const hRes = await fetch(`${base}/health`, { headers: { 'X-Request-Id': 'req_v39_trace_001' } });
    assert.equal(hRes.status, 200);
    assert.equal(hRes.headers.get('x-request-id'), 'req_v39_trace_001');
    const hJson = (await hRes.json()) as Json;
    assert.ok(hJson.latest_app_version_code >= 20);
    assert.ok(String(hJson.download_url).startsWith('http'));

    // 2. Cuaderno de Fiado: anotar, recordar por WhatsApp, abono parcial y cancelación total conciliada en Ventas
    const fiado = await call(
      'POST',
      '/merchants/me/receivables',
      {
        customer_name: 'Doña Rosa Quispe',
        customer_phone: '987654321',
        concept: 'Saco de arroz 50kg',
        total_cents: 12_000,
        due_date: '2026-12-10'
      },
      merchantA.headers
    );
    assert.equal(fiado.status, 201);
    const recId = fiado.body.receivable.id;

    const listOpen = await call('GET', '/merchants/me/receivables?status=open', undefined, merchantA.headers);
    assert.equal(listOpen.status, 200);
    assert.ok(listOpen.body.summary.total_pending_cents >= 12_000);

    const remind = await call('POST', `/merchants/me/receivables/${recId}/remind`, {}, merchantA.headers);
    assert.equal(remind.status, 200);
    assert.ok(String(remind.body.whatsapp_url).includes('wa.me/51987654321'));
    assert.ok(String(remind.body.whatsapp_text).includes('Doña Rosa Quispe'));

    // Abono parcial de S/ 50.00 -> pasa a PARTIAL y suma S/ 50.00 a ventas
    const payPart = await call(
      'POST',
      `/merchants/me/receivables/${recId}/payments`,
      { amount_cents: 5_000, channel: 'YAPE' },
      merchantA.headers
    );
    assert.equal(payPart.status, 201);
    assert.equal(payPart.body.status, 'PARTIAL');
    assert.equal(payPart.body.remaining_cents, 7_000);
    assert.ok(payPart.body.sale_id);

    // 3. Gastos diarios + etiquetas/nota/fecha + impacto en Utilidad Neta del Cierre de Caja
    const badExpDesc = await call(
      'POST',
      '/merchants/me/expenses',
      { category: 'MERCADERIA', description: 'a', amount_cents: 500, channel: 'CASH' },
      merchantA.headers
    );
    assert.equal(badExpDesc.status, 422);
    assert.equal(badExpDesc.body?.error?.code, 'DESCRIPTION_REQUIRED');

    const badExpAmt = await call(
      'POST',
      '/merchants/me/expenses',
      { category: 'MERCADERIA', description: 'Café', amount_cents: 9, channel: 'CASH' },
      merchantA.headers
    );
    assert.equal(badExpAmt.status, 422);
    assert.equal(badExpAmt.body?.error?.code, 'AMOUNT_INVALID');

    const exp = await call(
      'POST',
      '/merchants/me/expenses',
      {
        category: 'PROVEEDOR',
        description: 'Pago distribuidor gaseosas',
        amount_cents: 3_500,
        channel: 'CASH',
        tags: ['mayorista', 'Urgente', 'mayorista'],
        note: 'Factura F001-123'
      },
      merchantA.headers
    );
    assert.equal(exp.status, 201);
    assert.deepEqual(exp.body.expense.tags, ['mayorista', 'Urgente']);
    assert.equal(exp.body.expense.note, 'Factura F001-123');

    const expList = await call('GET', '/merchants/me/expenses?period=today', undefined, merchantA.headers);
    assert.equal(expList.status, 200);
    assert.ok(expList.body.total_cents >= 3_500);
    const savedExp = (expList.body.items as Array<Record<string, any>>).find((x) => x.id === exp.body.expense.id);
    assert.deepEqual(savedExp?.tags, ['mayorista', 'Urgente']);
    assert.equal(savedExp?.note, 'Factura F001-123');

    const closeWithNet = await call('GET', '/merchants/me/daily-close', undefined, merchantA.headers);
    assert.equal(closeWithNet.status, 200);
    assert.ok(closeWithNet.body.expenses_cents >= 3_500);
    assert.equal(closeWithNet.body.net_profit_cents, closeWithNet.body.total_cents - closeWithNet.body.expenses_cents);
    assert.ok(String(closeWithNet.body.whatsapp_text).includes('Utilidad neta'));

    // 4. Stream SSE en tiempo real (/api/v1/public/cashier/:token/stream) recibe evento < 100 ms al pagar fiado y cierra al revocar
    const liveLink = await call('POST', '/merchants/me/cashier-link', { label: 'Caja SSE' }, merchantA.headers);
    assert.equal(liveLink.status, 201);
    const liveToken = String(liveLink.body.link.token);

    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${originBase}/api/v1/public/cashier/${encodeURIComponent(liveToken)}/stream`, {
      signal: sseCtrl.signal
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const readUntil = async (needle: string) => {
      for (let i = 0; i < 12; i++) {
        if (sseBuf.includes(needle)) return;
        const { value, done } = await reader.read();
        if (value) sseBuf += decoder.decode(value, { stream: true });
        if (done) break;
      }
    };

    await readUntil('event: connected');
    assert.ok(sseBuf.includes('event: connected'));

    // Liquidar el resto del fiado (S/ 70.00) -> debe disparar evento SSE `event: payment` al instante
    const payRest = await call(
      'POST',
      `/merchants/me/receivables/${recId}/payments`,
      { amount_cents: 7_000, channel: 'PLIN' },
      merchantA.headers
    );
    assert.equal(payRest.status, 201);
    assert.equal(payRest.body.status, 'PAID');

    await readUntil('event: payment');
    assert.ok(sseBuf.includes('event: payment'));
    assert.ok(sseBuf.includes('Doña Rosa Quispe'));

    // Revocar enlace -> el stream recibe `event: revoked` y se cierra limpio
    await call('DELETE', '/merchants/me/cashier-link', undefined, merchantA.headers);
    await readUntil('event: revoked');
    assert.ok(sseBuf.includes('event: revoked'));
    sseCtrl.abort();
  });

  test('v4.0 · HDR-05 (413 en JSON >128KB), Metas + Stock bajo, CRM unificado, Contable Mensual (IGV), Barcode Quick-Sale y OpenWA health', async () => {
    // 1. HDR-05: cuerpo grande rechazado con 413 en endpoints normales
    const bigRes = await fetch(`${base}/payment-links/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 'a'.repeat(200_000) })
    });
    assert.equal(bigRes.status, 413);

    // 2. Producto con código de barras EAN-13 y stock bajo -> búsqueda barcode + Cobro Rápido descuenta stock
    const createdProd = await call(
      'POST',
      '/merchants/me/products',
      { name: 'Inca Kola 1.5L', price_cents: 650, barcode: '7750182001234', stock: 3 },
      merchantA.headers
    );
    assert.equal(createdProd.status, 201);
    assert.equal(createdProd.body.barcode, '7750182001234');
    assert.equal(createdProd.body.stock, 3);

    const byBar = await call('GET', '/merchants/me/products/by-barcode/7750182001234', undefined, merchantA.headers);
    assert.equal(byBar.status, 200);
    assert.equal(byBar.body.product.id, createdProd.body.id);

    const quick = await call(
      'POST',
      '/merchants/me/products/quick-sale',
      { items: [{ product_id: createdProd.body.id, qty: 2 }], channel: 'CASH' },
      merchantA.headers
    );
    assert.equal(quick.status, 201);
    assert.equal(quick.body.total_cents, 1300);

    // Stock bajó de 3 a 1 -> aparece en alertas de stock bajo
    const goalSaved = await call(
      'PUT',
      '/merchants/me/goals',
      { daily_goal_cents: 5000, monthly_goal_cents: 100000 },
      merchantA.headers
    );
    assert.equal(goalSaved.status, 200);
    assert.equal(goalSaved.body.daily_goal_cents, 5000);
    assert.ok(goalSaved.body.today_cents >= 1300);
    assert.ok((goalSaved.body.low_stock_products as Json[]).some((p) => p.id === createdProd.body.id && p.stock === 1));

    // 3. Directorio CRM unificado (cruza Yape + Fiado + WhatsApp)
    const crm = await call('GET', '/merchants/me/customers', undefined, merchantA.headers);
    assert.equal(crm.status, 200);
    assert.ok(crm.body.total_customers >= 1);
    assert.ok((crm.body.customers as Json[]).some((c) => c.name === 'Doña Rosa Quispe' || c.name === 'Juan Carlos Pérez'));

    // 4. Reporte Contable Mensual con Ingresos, Gastos, Utilidad Neta, IGV 18% y CSV fórmula-seguro
    const acc = await call('GET', '/merchants/me/accounting/monthly', undefined, merchantA.headers);
    assert.equal(acc.status, 200);
    assert.ok(acc.body.gross_sales_cents >= 1300);
    assert.ok(acc.body.total_expenses_cents >= 3500);
    assert.equal(acc.body.net_profit_cents, acc.body.gross_sales_cents - acc.body.total_expenses_cents);
    assert.equal(acc.body.tax_base_cents + acc.body.estimated_igv_cents, acc.body.gross_sales_cents);
    assert.ok(String(acc.body.csv).includes('INGRESO'));
    assert.ok(String(acc.body.csv).includes('EGRESO'));

    // 5. Estado del conector WhatsApp en backend (sin OpenWA)
    const waHealth = await call('GET', '/agent/whatsapp/status', undefined, merchantA.headers);
    assert.equal(waHealth.status, 200);
    assert.equal(typeof waHealth.body.connected, 'boolean');
  });

  test('v4.2 · Importación masiva CSV de catálogo (create + upsert) y Portabilidad ARCO Ley 29733', async () => {
    // 1. Bulk import: actualiza Inca Kola existente por barcode, crea 2 nuevos y omite 1 inválido
    const bulk = await call(
      'POST',
      '/merchants/me/products/bulk-import',
      {
        items: [
          { name: 'Inca Kola 1.5L Promo', price_cents: 600, barcode: '7750182001234', stock: 12 },
          { name: 'Arroz Costeño 1kg', price_cents: 480, barcode: '7750670000112', stock: 30 },
          { name: 'Aceite Primor 1L', price_cents: 950, stock: 15 },
          { name: 'X', price_cents: 10 } // inválido: nombre corto y precio < 50 cents
        ]
      },
      merchantA.headers
    );
    assert.equal(bulk.status, 201);
    assert.equal(bulk.body.created, 2);
    assert.equal(bulk.body.updated, 1);
    assert.equal(bulk.body.skipped, 1);
    assert.ok(bulk.body.total_catalog >= 4);

    // 2. Exportación ARCO Ley 29733: incluye datos propios, sin secretos ni hashes internos
    const arco = await call('GET', '/merchants/me/arco-export', undefined, merchantA.headers);
    assert.equal(arco.status, 200);
    assert.ok(String(arco.body.legal_basis).includes('29733'));
    assert.ok(String(arco.body.filename).endsWith('.json'));
    assert.equal(arco.body.merchant_profile.id, merchantA.id);
    assert.equal(arco.body.merchant_profile.pin_hash, undefined);
    assert.equal(arco.body.merchant_profile.settlement_cci, undefined);
    assert.ok(arco.body.summary.products_count >= 4);
    assert.ok(arco.body.summary.sales_count >= 1);
    assert.ok(arco.body.summary.receivables_count >= 1);
    assert.ok(arco.body.summary.expenses_count >= 1);
  });

  test('v4.3 · Anulación auditada de venta (VOIDED) excluida de totales + rechazo doble anulación', async () => {
    const beforeSum = await call('GET', '/merchants/me/sales/summary?period=month', undefined, merchantA.headers);
    assert.equal(beforeSum.status, 200);
    const beforeTotal = Number(beforeSum.body.total_revenue_cents || 0);

    const qs = await call(
      'POST',
      '/merchants/me/products/quick-sale',
      { items: [{ product_id: prodCasacaId, qty: 1 }], channel: 'CASH', payer_name: 'Cliente Error' },
      merchantA.headers
    );
    assert.equal(qs.status, 201);
    const saleId = String(qs.body.sale_id);
    const amt = Number(qs.body.total_cents);

    const midSum = await call('GET', '/merchants/me/sales/summary?period=month', undefined, merchantA.headers);
    assert.equal(Number(midSum.body.total_revenue_cents), beforeTotal + amt);

    const voided = await call(
      'POST',
      `/merchants/me/sales/${encodeURIComponent(saleId)}/void`,
      { reason: 'Monto digitado por error' },
      merchantA.headers
    );
    assert.equal(voided.status, 200);
    assert.equal(voided.body.status, 'VOIDED');
    assert.ok(String(voided.body.concept).startsWith('[ANULADA: Monto digitado por error]'));

    const doubleVoid = await call(
      'POST',
      `/merchants/me/sales/${encodeURIComponent(saleId)}/void`,
      { reason: 'Otro intento' },
      merchantA.headers
    );
    assert.equal(doubleVoid.status, 409);
    assert.equal(doubleVoid.body.error.code, 'SALE_ALREADY_VOIDED');

    const afterSum = await call('GET', '/merchants/me/sales/summary?period=month', undefined, merchantA.headers);
    assert.equal(Number(afterSum.body.total_revenue_cents), beforeTotal);
  });

  test('v4.9 · Kuota Store Studio de escritorio (/studio): colecciones, editor enriquecido, producto oculto por enlace directo y variables visuales en /t/:slug', async () => {
    // 1. La consola web de escritorio /studio responde 200 HTML con CSP estricta (sin unsafe-inline) y assets estáticos
    const studioRes = await fetch(`${origin}/studio`);
    assert.equal(studioRes.status, 200);
    const studioCsp = String(studioRes.headers.get('content-security-policy') || '');
    assert.ok(studioCsp.includes("script-src 'self'"), 'CSP debe usar script-src self');
    assert.ok(!studioCsp.includes('unsafe-inline'), 'CSP de /studio no debe permitir unsafe-inline');
    const studioHtml = await studioRes.text();
    assert.ok(studioHtml.includes('Kuota Studio'));
    assert.ok(studioHtml.includes('/studio/assets/studio.css'));
    assert.ok(studioHtml.includes('/studio/assets/studio.js'));

    const studioCssRes = await fetch(`${origin}/studio/assets/studio.css`);
    assert.equal(studioCssRes.status, 200);
    const studioCss = await studioCssRes.text();

    const studioJsRes = await fetch(`${origin}/studio/assets/studio.js`);
    assert.equal(studioJsRes.status, 200);
    const studioJs = await studioJsRes.text();
    assert.ok(studioJs.includes('/store/me'));
    assert.ok(studioJs.includes('/store/me/media'));
    assert.ok(studioJs.includes('/auth/token/refresh'));

    // 2. GET /robots.txt excluye /studio
    const robots = await (await fetch(`${origin}/robots.txt`)).text();
    assert.ok(robots.includes('Disallow: /studio'));

    // 3. Crear colección desde Studio
    const col = await call(
      'POST',
      '/store/me/collections',
      { name: 'Invierno Lima', description: 'Prendas abrigadoras de temporada' },
      merchantA.headers
    );
    assert.equal(col.status, 201);
    assert.equal(col.body.collection.slug, 'invierno-lima');

    // 4. Personalizar variables avanzadas de diseño y contenido de la web
    const design = await call(
      'PUT',
      '/store/me',
      {
        hero_title: 'Colección Oficial Invierno 2026',
        hero_subtitle: 'Envíos el mismo día en todo Lima Metropolitana',
        announcement_bar: 'Envío gratis por compras mayores a S/ 150',
        announcement_enabled: true,
        font_family: 'PLAYFAIR',
        layout_style: 'EDITORIAL',
        button_radius: 'FULL',
        accent_color: '#10b981',
        bg_color: '#fafaf9',
        footer_text: 'Modas Ana · Gamarra directo a tu puerta',
        instagram_url: 'https://instagram.com/modasana',
        seo_title: 'Modas Ana — Tienda Oficial Perú',
        seo_description: 'Compra ropa peruana con boleta electrónica inmediata.'
      },
      merchantA.headers
    );
    assert.equal(design.status, 200);
    assert.equal(design.body.store.hero_title, 'Colección Oficial Invierno 2026');
    assert.equal(design.body.store.announcement_enabled, true);
    assert.equal(design.body.store.font_family, 'PLAYFAIR');
    assert.equal(design.body.store.layout_style, 'EDITORIAL');
    assert.equal(design.body.store.button_radius, 'FULL');

    // 5. Crear producto enriquecido + verificar sanitización XSS en rich_description_html
    const createdProd = await call(
      'POST',
      '/store/me/products',
      {
        name: 'Abrigo Alpaca Edición Especial',
        price_cents: 19_900,
        compare_at_price_cents: 24_900,
        description: 'Abrigo tejido en fibra peruana',
        rich_description_html: '<h2>Detalles</h2><p>Hecho en <b>Perú</b></p><script>alert(1)</script><img src=x onerror=alert(2)>',
        collections: ['invierno-lima'],
        tags: ['alpaca', 'invierno', 'premium'],
        weight_grams: 850,
        weight_unit: 'g',
        sku: 'ANA-ALP-01',
        status: 'PUBLISHED',
        hidden_from_storefront: false
      },
      merchantA.headers
    );
    assert.equal(createdProd.status, 201);
    assert.equal(createdProd.body.product.compare_at_price_cents, 24_900);
    assert.equal(createdProd.body.product.sku, 'ANA-ALP-01');
    assert.equal(createdProd.body.product.weight_grams, 850);
    assert.ok(String(createdProd.body.product.rich_description_html).includes('<b>Perú</b>'));
    assert.ok(!String(createdProd.body.product.rich_description_html).includes('<script'));
    assert.ok(!String(createdProd.body.product.rich_description_html).includes('onerror'));

    // 6. Crear producto oculto solo accesible por enlace directo (?p=id)
    const hiddenProd = await call(
      'POST',
      '/store/me/products',
      {
        name: 'Pack VIP Privado',
        price_cents: 8_900,
        status: 'PUBLISHED',
        hidden_from_storefront: true,
        tags: ['vip']
      },
      merchantA.headers
    );
    assert.equal(hiddenProd.status, 201);
    const hiddenId = String(hiddenProd.body.product.product_id);

    // El catálogo público oculta el producto privado, pero /t/:slug?p=hiddenId lo expone
    const pubStore = await call('GET', `/store/public/${storeSlug}`);
    assert.equal(pubStore.status, 200);
    assert.ok(!pubStore.body.catalog.some((p: any) => p.product_id === hiddenId));

    // 7. La tienda pública /t/:slug renderiza anuncio, hero personalizado, colecciones, footer, SEO y CSP estricta (sin unsafe-inline)
    const pageRes = await fetch(`${origin}/t/${storeSlug}`);
    assert.equal(pageRes.status, 200);
    const pageCsp = String(pageRes.headers.get('content-security-policy') || '');
    assert.ok(pageCsp.includes("frame-ancestors 'self'"));
    assert.ok(pageCsp.includes("script-src 'self'"), 'CSP de /t/:slug debe usar script-src self');
    assert.ok(!pageCsp.includes('unsafe-inline'), 'CSP de /t/:slug no debe permitir unsafe-inline');
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('Colección Oficial Invierno 2026'));
    assert.ok(pageHtml.includes('Envío gratis por compras mayores a S/ 150'));
    assert.ok(pageHtml.includes('Modas Ana · Gamarra directo a tu puerta'));
    assert.ok(pageHtml.includes('Invierno Lima'));
    assert.ok(pageHtml.includes('ANA-ALP-01'));
    assert.ok(!pageHtml.includes('Pack VIP Privado'));
    assert.ok(pageHtml.includes('/t/assets/storefront.css'));
    assert.ok(pageHtml.includes('/t/assets/storefront.js'));
    assert.ok(pageHtml.includes(`/t/${storeSlug}/theme.css`));
    // Validar que studio.js y storefront.js compilan sin SyntaxError
    assert.doesNotThrow(() => new Function(studioJs), '/studio/assets/studio.js debe ser JS válido');
    assert.ok(!studioJs.includes('execCommand'), 'studio.js no debe usar API obsoleta document.execCommand');
    const sfJsRes = await fetch(`${origin}/t/assets/storefront.js`);
    assert.equal(sfJsRes.status, 200);
    const sfJs = await sfJsRes.text();
    assert.doesNotThrow(() => new Function(sfJs), '/t/assets/storefront.js debe ser JS válido');
    const sfThemeRes = await fetch(`${origin}/t/${storeSlug}/theme.css`);
    assert.equal(sfThemeRes.status, 200);
    assert.ok((await sfThemeRes.text()).includes('--accent:'));

    // Enlace directo ?p=hiddenId sí incluye el producto oculto
    const directRes = await fetch(`${origin}/t/${storeSlug}?p=${encodeURIComponent(hiddenId)}`);
    assert.equal(directRes.status, 200);
    const directHtml = await directRes.text();
    assert.ok(directHtml.includes('Pack VIP Privado'));

    // GET /store/me incluye studio_url y collections
    const meStore = await call('GET', '/store/me', undefined, merchantA.headers);
    assert.equal(meStore.status, 200);
    assert.ok(String(meStore.body.studio_url).endsWith('/studio'));
    assert.ok(Array.isArray(meStore.body.collections) && meStore.body.collections.length >= 1);

    // 8. Tipografía oficial Kuota (Plus Jakarta Sans + Inter servidas desde /fonts), paleta oficial Kuota (#00248b / #f9f9ff), animaciones y sin emojis en /studio
    assert.ok(studioHtml.includes('/fonts/kuota-fonts.css'));
    assert.ok(studioCss.includes('#00248b'));
    assert.ok(studioCss.includes('#f9f9ff'));
    assert.ok(studioCss.includes('Plus Jakarta Sans'));
    assert.ok(studioCss.includes('fadeSlideUp'));
    assert.ok(!studioCss.includes('#5b46f6'));
    assert.ok(!studioHtml.includes('👋') && !studioJs.includes('👋'));

    // Verificar que las fuentes oficiales de Kuota se sirven con HTTP 200 y font/woff2
    const fontCss = await fetch(`${origin}/fonts/kuota-fonts.css`);
    assert.equal(fontCss.status, 200);
    const fontBin = await fetch(`${origin}/fonts/plus-jakarta-sans-latin-700-normal.woff2`);
    assert.equal(fontBin.status, 200);
    assert.ok(String(fontBin.headers.get('content-type') || '').includes('font/woff2'));

    // 9. Sincronización bidireccional en tiempo real (SSE /merchants/me/sync/stream + stock atómico products ↔ store_products)
    const verBefore = await call('GET', '/merchants/me/sync/version', undefined, merchantA.headers);
    assert.equal(verBefore.status, 200);
    const startVer = Number(verBefore.body.version || 0);

    // Abrir stream SSE como app móvil y recibir evento en vivo al crear producto desde Studio
    const sseAc = new AbortController();
    try {
      const sseRes = await fetch(`${base}/merchants/me/sync/stream`, {
        headers: { ...merchantA.headers, Accept: 'text/event-stream' },
        signal: sseAc.signal
      });
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      let sseBuf = '';
      const waitSseFor = async (needle: string) => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (sseBuf.includes(needle)) return sseBuf;
          const chunk = await Promise.race([
            sseReader.read(),
            new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 400))
          ]);
          if (chunk.value) sseBuf += dec.decode(chunk.value, { stream: true });
        }
        return sseBuf;
      };

      await waitSseFor('event: connected');

      // Crear producto desde Desktop Studio con stock 15
      const studioHeaders = { ...merchantA.headers, 'X-Kuota-Client': 'studio' };
      const syncProd = await call(
        'POST',
        '/store/me/products',
        { name: 'Chompa Sincronizada', price_cents: 9_500, stock: 15, sku: 'SYNC-015' },
        studioHeaders
      );
      assert.equal(syncProd.status, 201);
      const syncPid = String(syncProd.body.product.product_id);

      // La app móvil recibe el evento SSE de Studio al instante (con el ID del nuevo producto)
      const gotStream = await waitSseFor(syncPid);
      assert.ok(gotStream.includes('event: sync'));
      assert.ok(gotStream.includes('"source":"studio"'));
      assert.ok(gotStream.includes(syncPid));

      // La lista de productos de la app móvil (/merchants/me/products) ya refleja stock = 15
      const appProds1 = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
      assert.equal(appProds1.status, 200);
      const inApp1 = (appProds1.body as any[]).find((x) => x.id === syncPid);
      assert.ok(inApp1);
      assert.equal(Number(inApp1.stock), 15);

      // Editar stock desde Studio -> 9 y confirmar reflejo inmediato en /merchants/me/products
      const updStudio = await call('PUT', `/store/me/products/${syncPid}`, { stock: 9 }, studioHeaders);
      assert.equal(updStudio.status, 200);
      const appProds2 = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
      assert.equal(Number((appProds2.body as any[]).find((x) => x.id === syncPid)?.stock), 9);

      // Editar stock desde la app móvil (PATCH /merchants/me/products/:id) -> 6 y confirmar reflejo en Studio (/store/me/products) + SSE
      sseBuf = '';
      const updApp = await call('PATCH', `/merchants/me/products/${syncPid}`, { stock: 6 }, merchantA.headers);
      assert.equal(updApp.status, 200);
      const gotAppSync = await waitSseFor('"source":"app"');
      assert.ok(gotAppSync.includes('"action":"product.updated"'));
      const studioProds = await call('GET', '/store/me/products', undefined, studioHeaders);
      assert.equal(Number(studioProds.body.items.find((x: any) => x.product_id === syncPid)?.stock), 6);

      // Eliminar desde Studio y confirmar borrado inmediato en app móvil
      const delStudio = await call('DELETE', `/store/me/products/${syncPid}`, undefined, studioHeaders);
      assert.equal(delStudio.status, 200);
      const appProds3 = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
      assert.ok(!(appProds3.body as any[]).some((x) => x.id === syncPid));

      const verAfter = await call('GET', '/merchants/me/sync/version', undefined, merchantA.headers);
      assert.ok(Number(verAfter.body.version) > startVer);
    } finally {
      sseAc.abort();
      closeAllPaymentStreams();
    }
  });

  test('v5.0 Agentic Commerce · 5 pilares (MCP 14 tools, checkout stateful, BYO-Agent kbm_, mandatos AP2 firmados, Naked Commerce WhatsApp y /agentic)', async () => {
    // Asegurar stock disponible de prodCasacaId (S/ 120.00) para el flujo completo v5.0
    const restock = await call('PUT', `/store/me/products/${prodCasacaId}`, { stock: 6, visible: true, agent_excluded: false }, merchantA.headers);
    assert.equal(restock.status, 200);

    // ── Pilar 5 · Landing interactiva /agentic + SEO + Lead Capture ──────────
    const landingRes = await fetch(`${origin}/agentic`);
    assert.equal(landingRes.status, 200);
    const landingHtml = await landingRes.text();
    assert.ok(landingHtml.includes('/fonts/kuota-fonts.css'));
    assert.ok(landingHtml.includes('/brand/KuotaLogotipo.png'));
    assert.ok(landingHtml.includes('/brand/Kuotafly1_1.png'));
    assert.ok(landingHtml.includes('#00248b'));
    assert.ok(landingHtml.includes('Plus Jakarta Sans'));
    assert.ok(landingHtml.includes('ap2/2026-01'));
    assert.ok(!landingHtml.includes('👋'));

    // Logotipos oficiales de Kuota servidos desde /brand/* y /kuota-icon.svg
    for (const [assetPath, expectedMime] of [
      ['/brand/KuotaLogotipo.png', 'image/png'],
      ['/brand/LogoKuota_.png', 'image/png'],
      ['/brand/Kuotafly1_1.png', 'image/png'],
      ['/brand/Kuotalogotiposvg.svg', 'image/svg+xml'],
      ['/kuota-icon.svg', 'image/svg+xml'],
      ['/apple-touch-icon.png', 'image/png']
    ] as const) {
      const aRes = await fetch(`${origin}${assetPath}`);
      assert.equal(aRes.status, 200, `${assetPath} debe responder 200`);
      assert.ok(String(aRes.headers.get('content-type') || '').includes(expectedMime), `${assetPath} MIME debe incluir ${expectedMime}`);
    }
    const landingScripts = [...landingHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(landingScripts.length >= 1, '/agentic debe incluir bloque script');
    for (const m of landingScripts) {
      assert.doesNotThrow(() => new Function(m[1]), '/agentic script debe compilar sin SyntaxError');
    }

    const robotsRes = await fetch(`${origin}/robots.txt`);
    assert.equal(robotsRes.status, 200);
    assert.ok((await robotsRes.text()).includes('Allow: /agentic'));

    const sitemapRes = await fetch(`${origin}/sitemap.xml`);
    assert.equal(sitemapRes.status, 200);
    assert.ok((await sitemapRes.text()).includes('/agentic</loc>'));

    const leadBad = await call('POST', '/public/agentic-leads', { business_name: 'X', whatsapp_phone: '123' });
    assert.equal(leadBad.status, 422);

    const leadOk = await call('POST', '/public/agentic-leads', {
      business_name: 'Bodega San Miguel Express',
      vertical: 'BODEGAS',
      whatsapp_phone: '988776655',
      city: 'Lima',
      catalog_channel: 'KUOTA_APP',
      notes: '100-500 pedidos/mes'
    });
    assert.equal(leadOk.status, 201);
    assert.ok(String(leadOk.body.id).startsWith('lead_'));

    // ── Pilar 1 · Descubrimiento UCP v5.0 + 14 herramientas MCP ──────────────
    const wk = await fetch(`${origin}/.well-known/ucp`);
    assert.equal(wk.status, 200);
    const wkJson = (await wk.json()) as Json;
    assert.equal(wkJson.version, KUOTA_API_VERSION);
    assert.equal(wkJson.capabilities?.ap2_delegated_mandates, true);
    assert.equal(wkJson.capabilities?.stateful_checkouts, true);
    assert.equal(wkJson.capabilities?.byo_agent_mcp, true);
    assert.equal(wkJson.capabilities?.merchant_admin_mcp, true);
    assert.equal(wkJson.capabilities?.mcp_oauth21_login, true);
    assert.equal(wkJson.capabilities?.mcp_bulk_catalog, true);
    assert.equal(wkJson.capabilities?.mcp_media_upload, true);
    assert.equal(wkJson.capabilities?.semantic_vector_search, true);
    assert.equal(wkJson.capabilities?.realtime_bank_reconciliation, true);
    assert.equal(wkJson.capabilities?.whatsapp_voucher_vision_ocr, true);
    assert.equal(wkJson.capabilities?.mcp_idempotency, true);
    assert.equal(wkJson.capabilities?.mcp_apps_ui, true);
    assert.equal(wkJson.capabilities?.universal_llm_payment_button, true);
    assert.equal(wkJson.operations.length, 28);

    // ── Pilar 2 · Conector personal BYO-Agent MCP (kbm_...) con PIN ──────────
    const badConn = await call('POST', '/buyer/mcp-connectors', { client_name: 'Claude Desktop', pin: '000000' }, buyerHeaders);
    assert.equal(badConn.status, 401);

    const okConn = await call('POST', '/buyer/mcp-connectors', { client_name: 'Claude Desktop', pin: PIN }, buyerHeaders);
    assert.equal(okConn.status, 201);
    const kbmToken = String(okConn.body.token || '');
    const connectorId = String(okConn.body.connector?.id || '');
    assert.ok(kbmToken.startsWith('kbm_'));
    assert.ok(connectorId.startsWith('bmcp_'));

    const listConn = await call('GET', '/buyer/mcp-connectors', undefined, buyerHeaders);
    assert.equal(listConn.status, 200);
    assert.ok(listConn.body.connectors.some((c: Json) => c.id === connectorId && c.status === 'ACTIVE'));

    const byoHeaders = { Authorization: `Bearer ${kbmToken}` };

    // ── Pilar 4 · Saldo + Mandato Delegado AP2 firmado criptográficamente ────
    const topup = await call('POST', '/buyer/wallet/topup', { amount_cents: 50_000, method: 'YAPE' }, buyerHeaders);
    assert.equal(topup.status, 201);
    const walletBefore = Number(topup.body.balance_cents);

    const badMandate = await call(
      'POST',
      '/buyer/mandates',
      { label: 'Almuerzos', max_per_order_cents: 15_000, monthly_limit_cents: 30_000, pin: '000000' },
      buyerHeaders
    );
    assert.equal(badMandate.status, 401);

    const okMandate = await call(
      'POST',
      '/buyer/mandates',
      {
        label: 'Compras moda con Claude',
        connector_id: connectorId,
        max_per_order_cents: 15_000,
        monthly_limit_cents: 30_000,
        payment_rail: 'KUOTA_BALANCE',
        pin: PIN
      },
      buyerHeaders
    );
    assert.equal(okMandate.status, 201);
    const mandateId = String(okMandate.body.mandate?.id || '');
    assert.ok(mandateId.length >= 6);
    assert.equal(String(okMandate.body.mandate?.signature_fingerprint || '').length, 16);

    // ── Pilar 1 + 2 + 4 · Flujo completo MCP con Bearer kbm_... y AP2 ────────
    const mcpSearchMerchants = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'search_merchants', arguments: { q: 'Modas Ana' } } },
      byoHeaders
    );
    assert.equal(mcpSearchMerchants.status, 200);
    assert.equal(mcpSearchMerchants.body.result.isError, false);
    assert.ok(mcpSearchMerchants.body.result.structuredContent.merchants.some((m: Json) => m.slug === storeSlug));

    const mcpSearchCatalog = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'search_catalog', arguments: { q: 'Casaca', presupuesto_max_soles: 200 } }
      },
      byoHeaders
    );
    assert.equal(mcpSearchCatalog.status, 200);
    assert.equal(mcpSearchCatalog.body.result.isError, false);
    assert.ok(mcpSearchCatalog.body.result.structuredContent.products.some((i: Json) => i.product_id === prodCasacaId));

    const mcpCreateChk = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: {
          name: 'create_checkout',
          arguments: {
            slug: storeSlug,
            items: [{ product_id: prodCasacaId, qty: 1 }],
            delivery_type: 'PICKUP',
            buyer_name: 'Comprador Claude MCP',
            buyer_phone: '944556677'
          }
        }
      },
      byoHeaders
    );
    assert.equal(mcpCreateChk.status, 200);
    assert.equal(mcpCreateChk.body.result.isError, false);
    const checkoutId = String(mcpCreateChk.body.result.structuredContent.checkout_id || '');
    assert.ok(checkoutId.startsWith('cses_'));
    assert.equal(mcpCreateChk.body.result.structuredContent.status, 'QUOTED');

    const mcpUpdChk = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: {
          name: 'update_checkout',
          arguments: {
            checkout_id: checkoutId,
            delivery_address: 'Tienda Gamarra Puesto 12'
          }
        }
      },
      byoHeaders
    );
    assert.equal(mcpUpdChk.status, 200);
    assert.equal(mcpUpdChk.body.result.isError, false);

    const mcpGetChk = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 105, method: 'tools/call', params: { name: 'get_checkout', arguments: { checkout_id: checkoutId } } },
      byoHeaders
    );
    assert.equal(mcpGetChk.status, 200);
    assert.equal(mcpGetChk.body.result.structuredContent.checkout_id, checkoutId);
    assert.equal(mcpGetChk.body.result.structuredContent.delivery_address, 'Tienda Gamarra Puesto 12');

    // Completar checkout usando el Mandato Delegado AP2 firmado -> paga atómicamente, emite boleta SUNAT y notifica por WhatsApp
    const mcpComplete = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 106,
        method: 'tools/call',
        params: { name: 'complete_checkout', arguments: { checkout_id: checkoutId, mandate_id: mandateId } }
      },
      byoHeaders
    );
    assert.equal(mcpComplete.status, 200);
    assert.equal(mcpComplete.body.result.isError, false);
    const ap2Res = mcpComplete.body.result.structuredContent;
    assert.equal(ap2Res.paid_via_ap2_mandate, true);
    assert.equal(ap2Res.order.status, 'PAID');
    assert.ok(ap2Res.order.boleta_number);
    const ap2OrderId = String(ap2Res.order.id);

    // Verificar débito atómico en billetera y gasto mensual actualizado en el mandato AP2
    const walletAfterRes = await call('GET', '/buyer/wallet/txns', undefined, buyerHeaders);
    assert.equal(walletAfterRes.status, 200);
    assert.equal(Number(walletAfterRes.body.wallet.balance_cents), walletBefore - Number(ap2Res.order.total_cents));

    const mandatesAfter = await call('GET', '/buyer/mandates', undefined, buyerHeaders);
    assert.equal(mandatesAfter.status, 200);
    const mAfter = mandatesAfter.body.items.find((x: Json) => x.id === mandateId);
    assert.equal(Number(mAfter.spent_this_month_cents), Number(ap2Res.order.total_cents));

    // Guardrail AP2: intentar comprar 2 casacas (S/ 240 > tope S/ 150) debe fallar con MANDATE_PER_ORDER_LIMIT
    const chkOver = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 107,
        method: 'tools/call',
        params: {
          name: 'create_checkout',
          arguments: { slug: storeSlug, items: [{ product_id: prodCasacaId, qty: 2 }], delivery_type: 'PICKUP' }
        }
      },
      byoHeaders
    );
    const overChkId = String(chkOver.body.result.structuredContent.checkout_id);
    const failOver = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 108,
        method: 'tools/call',
        params: { name: 'complete_checkout', arguments: { checkout_id: overChkId, mandate_id: mandateId } }
      },
      byoHeaders
    );
    assert.equal(failOver.status, 200);
    assert.equal(failOver.body.result.isError, true);
    assert.equal(failOver.body.result.structuredContent?.error?.code, 'MANDATE_PER_ORDER_LIMIT');

    // Cancelar el checkout excedido
    const cancelChk = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 109, method: 'tools/call', params: { name: 'cancel_checkout', arguments: { checkout_id: overChkId } } },
      byoHeaders
    );
    assert.equal(cancelChk.body.result.structuredContent.status, 'CANCELLED');

    // ── Pilar 3 · Naked Commerce: Comercio aprueba y despacha el pedido desde su WhatsApp ──
    const connWa = await call('POST', '/agent/connect', { whatsapp_phone: '987111222' }, merchantA.headers);
    assert.equal(connWa.status, 200);

    const waAccept = await processIncomingWhatsAppMessage(
      {
        businessPhone: '987111222',
        merchantIdHint: merchantA.id,
        customerPhone: '987111222',
        customerName: 'Ana Dueña',
        text: '1'
      },
      origin
    );
    assert.equal(waAccept.status, 'MERCHANT_ORDER_COMMAND');
    assert.equal(waAccept.action, 'accept');
    assert.equal(waAccept.ok, true);
    assert.equal(waAccept.order_id, ap2OrderId);
    assert.equal(waAccept.order_status, 'ACCEPTED');

    const waShip = await processIncomingWhatsAppMessage(
      {
        businessPhone: '987111222',
        merchantIdHint: merchantA.id,
        customerPhone: '987111222',
        customerName: 'Ana Dueña',
        text: `DESPACHAR ${ap2OrderId}`
      },
      origin
    );
    assert.equal(waShip.status, 'MERCHANT_ORDER_COMMAND');
    assert.equal(waShip.action, 'ship');
    assert.equal(waShip.ok, true);
    assert.equal(waShip.order_status, 'SHIPPED');

    // ── Revocación instantánea de Mandato AP2 y Conector BYO-Agent MCP ───────
    const revMandate = await call('POST', `/buyer/mandates/${mandateId}/revoke`, {}, buyerHeaders);
    assert.equal(revMandate.status, 200);
    assert.equal(revMandate.body.status, 'REVOKED');

    const revConn = await call('DELETE', `/buyer/mcp-connectors/${connectorId}`, undefined, buyerHeaders);
    assert.equal(revConn.status, 200);
    assert.equal(revConn.body.status, 'REVOKED');

    const deniedAfterRevoke = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 110, method: 'tools/call', params: { name: 'search_merchants', arguments: {} } },
      byoHeaders
    );
    assert.equal(deniedAfterRevoke.status, 401);

    // ── Handshake completo MCP Streamable HTTP (Claude.ai / ChatGPT) en /mcp y /api/v1/mcp ──
    const optRes = await fetch(`${origin}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai', 'Access-Control-Request-Method': 'POST' }
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://claude.ai');
    assert.ok(String(optRes.headers.get('access-control-expose-headers') || '').includes('Mcp-Session-Id'));

    const initRes = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1.0' } }
      })
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = initRes.headers.get('mcp-session-id') || '';
    assert.ok(mcpSessionId.startsWith('mcp_'));
    const initJson = (await initRes.json()) as Json;
    assert.equal(initJson.id, 0);
    assert.equal(initJson.result.protocolVersion, '2025-06-18');

    // notifications/initialized debe responder 202 Accepted (nunca 400)
    for (const mcpPath of ['/mcp', '/api/v1/mcp']) {
      const notifRes = await fetch(`${origin}${mcpPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': mcpSessionId },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
      });
      assert.equal(notifRes.status, 202, `${mcpPath} notifications/initialized debe devolver 202`);
    }

    // ping, resources/list, resources/read, prompts/list y lote JSON-RPC
    const batchRes = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': mcpSessionId },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'resources/list' },
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'kuota://ucp' } },
        { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
        { jsonrpc: '2.0', id: 5, method: 'tools/list' }
      ])
    });
    assert.equal(batchRes.status, 200);
    const batchJson = (await batchRes.json()) as Json[];
    assert.equal(batchJson.length, 5);
    assert.equal(batchJson[0].id, 1);
    assert.ok(batchJson[1].result.resources.some((r: Json) => r.uri === 'kuota://ucp'));
    assert.ok(batchJson[1].result.resources.some((r: Json) => r.uri === 'ui://kuota/checkout-card.html'));
    assert.ok(String(batchJson[2].result.contents[0].text).includes('ucp/2026-01'));
    assert.ok(batchJson[3].result.prompts.length >= 1);
    assert.equal(batchJson[4].result.tools.length, 28);

    // GET /mcp con Accept: text/event-stream abre canal SSE Streamable HTTP
    const mcpSseAc = new AbortController();
    try {
      const sseMcp = await fetch(`${origin}/mcp`, {
        headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': mcpSessionId },
        signal: mcpSseAc.signal
      });
      assert.equal(sseMcp.status, 200);
      assert.ok(String(sseMcp.headers.get('content-type') || '').includes('text/event-stream'));
      const reader = sseMcp.body!.getReader();
      const first = await reader.read();
      const chunkText = new TextDecoder().decode(first.value);
      assert.ok(chunkText.includes('kuota-mcp-streamable-http-ready'));
    } finally {
      mcpSseAc.abort();
      closeAllPaymentStreams();
    }

    // DELETE /mcp cierra sesión limpiamente con 204
    const delMcp = await fetch(`${origin}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': mcpSessionId } });
    assert.equal(delMcp.status, 204);
  });

  test('v5.1 Resiliencia, Escalabilidad y Admin MCP · Leader Lock, Cola Outbox/DLQ, Reaper stock expirado, Idempotencia MCP y Conector Comercio (kmc_)', async () => {
    // 1. Leader Lock distribuido (pg_try_advisory_xact_lock)
    const lk = await withLeaderLock('test:v5_1_leader', async () => 'acquired-ok');
    assert.equal(lk.acquired, true);
    assert.equal(lk.result, 'acquired-ok');

    // 2. Cola Outbox durable: deduplicación, reintento exponencial y Dead Letter Queue
    let flakyCalls = 0;
    registerOutboxHandler('TEST_FLAKY_JOB', async () => {
      flakyCalls++;
      if (flakyCalls === 1) throw new Error('Gateway timeout transitorio');
    });
    registerOutboxHandler('TEST_ALWAYS_FAIL', async () => {
      throw new Error('Error permanente de prueba');
    });

    const j1 = await enqueueOutboxJob({ jobType: 'TEST_FLAKY_JOB', dedupeKey: 'dedupe:flaky:1', payload: { ok: 1 }, maxAttempts: 3 });
    assert.equal(j1.enqueued, true);
    const j1Dup = await enqueueOutboxJob({ jobType: 'TEST_FLAKY_JOB', dedupeKey: 'dedupe:flaky:1', payload: { ok: 1 }, maxAttempts: 3 });
    assert.equal(j1Dup.enqueued, false);

    const run1 = await processPendingOutboxJobs(20);
    assert.ok(run1.retried >= 1);
    // Adelantar next_run_at del job en reintento y volver a procesar -> debe pasar a COMPLETED
    await db.prepare("UPDATE async_outbox_jobs SET next_run_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(j1.id);
    const run2 = await processPendingOutboxJobs(20);
    assert.ok(run2.completed >= 1);
    const j1Row = (await db.prepare('SELECT status, attempts FROM async_outbox_jobs WHERE id = ?').get(j1.id)) as Record<string, any>;
    assert.equal(j1Row.status, 'COMPLETED');
    assert.equal(Number(j1Row.attempts), 2);

    const jDead = await enqueueOutboxJob({ jobType: 'TEST_ALWAYS_FAIL', dedupeKey: 'dedupe:dead:1', payload: {}, maxAttempts: 1 });
    await processPendingOutboxJobs(20);
    const deadRow = (await db.prepare('SELECT status, last_error FROM async_outbox_jobs WHERE id = ?').get(jDead.id)) as Record<string, any>;
    assert.equal(deadRow.status, 'DEAD');
    assert.ok(String(deadRow.last_error).includes('permanente'));

    // 3. Reaper automático de pedidos abandonados: libera reserved_stock atómicamente
    await call('PUT', `/store/me/products/${prodCasacaId}`, { stock: 10, visible: true, agent_excluded: false }, merchantA.headers);
    const abandonedOrd = await call('POST', `/store/public/${storeSlug}/orders`, {
      items: [{ product_id: prodCasacaId, qty: 3 }],
      buyer_name: 'Cliente Abandonado',
      buyer_phone: '911223344',
      delivery_type: 'PICKUP',
      payment_method: 'PAY360_COUPON',
      channel: 'WEB'
    });
    assert.equal(abandonedOrd.status, 201);
    const beforeReap = await call('GET', '/store/me/products', undefined, merchantA.headers);
    const reservedBefore = Number(beforeReap.body.items.find((p: Json) => p.product_id === prodCasacaId)?.reserved_stock || 0);
    assert.ok(reservedBefore >= 3);

    // Simular vencimiento del pedido
    await db.prepare("UPDATE store_orders SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(abandonedOrd.body.id);
    const reaped = await reapExpiredAgenticCheckoutsAndOrders();
    assert.ok(reaped.expired_orders >= 1);
    assert.ok(reaped.released_units >= 3);

    const afterReap = await call('GET', '/store/me/products', undefined, merchantA.headers);
    const reservedAfter = Number(afterReap.body.items.find((p: Json) => p.product_id === prodCasacaId)?.reserved_stock || 0);
    assert.equal(reservedAfter, reservedBefore - 3);

    // 4. Conector personal MCP de comercio (kmc_...) con PIN + 4 herramientas Admin MCP + Idempotencia persistente
    const badMcpConn = await call('POST', '/store/me/mcp-connectors', { client_name: 'Claude Comercio', pin: '000000' }, merchantA.headers);
    assert.equal(badMcpConn.status, 401);

    const okMcpConn = await call('POST', '/store/me/mcp-connectors', { client_name: 'Claude Comercio', pin: PIN }, merchantA.headers);
    assert.equal(okMcpConn.status, 201);
    const kmcToken = String(okMcpConn.body.token || '');
    const kmcId = String(okMcpConn.body.connector?.id || '');
    assert.ok(kmcToken.startsWith('kmc_'));
    const kmcHeaders = { Authorization: `Bearer ${kmcToken}` };

    const getSt = await call('POST', '/mcp', { jsonrpc: '2.0', id: 201, method: 'tools/call', params: { name: 'merchant_get_store', arguments: {} } }, kmcHeaders);
    assert.equal(getSt.status, 200);
    assert.equal(getSt.body.result.isError, false);
    assert.equal(getSt.body.result.structuredContent.store.slug, storeSlug);

    const updSt = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'merchant_upsert_store', arguments: { tagline: 'Actualizado directo desde Claude MCP' } } },
      kmcHeaders
    );
    assert.equal(updSt.status, 200);
    assert.equal(updSt.body.result.structuredContent.synced_to_app_and_studio, true);

    // Crear producto vía MCP con idempotency_key -> reintento devuelve idempotent_replayed: true con el mismo product_id
    const mkProd1 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: {
          name: 'merchant_create_product',
          arguments: {
            name: 'Polo Pima MCP',
            price_soles: 59.9,
            stock: 20,
            category: 'Ropa y moda',
            sku: 'MCP-PIMA-01',
            idempotency_key: 'idem-mcp-pima-01'
          }
        }
      },
      kmcHeaders
    );
    assert.equal(mkProd1.status, 200);
    assert.equal(mkProd1.body.result.isError, false);
    const mcpProdId = String(mkProd1.body.result.structuredContent.product_id || '');
    assert.ok(mcpProdId.startsWith('prod_'));
    assert.equal(mkProd1.body.result.structuredContent.price_cents, 5990);

    const mkProdReplay = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 204,
        method: 'tools/call',
        params: {
          name: 'merchant_create_product',
          arguments: { name: 'Polo Pima MCP', price_soles: 59.9, stock: 20, idempotency_key: 'idem-mcp-pima-01' }
        }
      },
      kmcHeaders
    );
    assert.equal(mkProdReplay.body.result.structuredContent.idempotent_replayed, true);
    assert.equal(mkProdReplay.body.result.structuredContent.product_id, mcpProdId);

    // Actualizar stock/precio vía MCP -> refleja al instante en /merchants/me/products
    const updProd = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 205,
        method: 'tools/call',
        params: { name: 'merchant_update_product', arguments: { product_id: mcpProdId, price_soles: 64.5, stock: 14 } }
      },
      kmcHeaders
    );
    assert.equal(updProd.body.result.structuredContent.price_cents, 6450);
    const appProds = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
    const syncedInApp = (appProds.body as any[]).find((x) => x.id === mcpProdId);
    assert.equal(Number(syncedInApp?.stock), 14);
    assert.equal(Number(syncedInApp?.price_cents), 6450);

    // Revocar conector de comercio -> bloquea inmediatamente con 401
    const revKmc = await call('DELETE', `/store/me/mcp-connectors/${kmcId}`, undefined, merchantA.headers);
    assert.equal(revKmc.status, 200);
    const deniedKmc = await call('POST', '/mcp', { jsonrpc: '2.0', id: 206, method: 'tools/call', params: { name: 'merchant_get_store', arguments: {} } }, kmcHeaders);
    assert.equal(deniedKmc.status, 401);

    // 5. Telemetría profunda en /api/v1/health/deep
    const deep = await call('GET', '/health/deep');
    assert.equal(deep.status, 200);
    assert.equal(deep.body.version, KUOTA_API_VERSION);
    assert.ok(deep.body.checks?.realtime_bus?.mode);
    assert.equal(typeof deep.body.checks?.outbox_queue?.pending, 'number');
    assert.equal(deep.body.checks?.mcp?.tools, 28);
    assert.equal(deep.body.checks?.mcp?.oauth21, true);
    assert.equal(deep.body.checks?.mcp?.semantic_search, 'hybrid_vector_fts');
    assert.equal(deep.body.checks?.mcp?.realtime_reconciliation, true);
    assert.equal(deep.body.checks?.mcp?.voucher_vision_ocr, true);
  });

  test('v5.2 MCP OAuth 2.1 Login + PKCE + /mcp/store · Flujo completo de registro dinámico, login comercio (Celular+PIN), alta/edición/borrado de productos y gestión de pedidos desde cualquier LLM', async () => {
    // 1. Reto OAuth 2.1 (RFC 9728) al conectar /mcp/store o /mcp/merchant sin token
    const unauthStore = await fetch(`${origin}/mcp/store`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    });
    assert.equal(unauthStore.status, 401);
    const wwwAuth = unauthStore.headers.get('www-authenticate') || '';
    assert.ok(wwwAuth.includes('Bearer'));
    assert.ok(wwwAuth.includes('/.well-known/oauth-protected-resource/mcp/store'));

    // 2. Descubrimiento RFC 9728 (Protected Resource) y RFC 8414 (Authorization Server)
    const prRes = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp/store`);
    assert.equal(prRes.status, 200);
    const prJson = (await prRes.json()) as Json;
    assert.equal(prJson.resource, `${origin}/mcp/store`);
    assert.deepEqual(prJson.authorization_servers, [origin]);

    const asRes = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asJson = (await asRes.json()) as Json;
    assert.equal(asJson.authorization_endpoint, `${origin}/oauth/authorize`);
    assert.equal(asJson.token_endpoint, `${origin}/oauth/token`);
    assert.equal(asJson.registration_endpoint, `${origin}/oauth/register`);
    assert.ok(asJson.code_challenge_methods_supported.includes('S256'));

    // 3. Registro dinámico de cliente OAuth (RFC 7591) simulando Claude.ai + app nativa Cursor
    const dcrRes = await fetch(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude.ai Test',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 'cursor://anysphere.cursor-retrieval/oauth/callback'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(dcrRes.status, 201);
    const dcrJson = (await dcrRes.json()) as Json;
    const clientId = String(dcrJson.client_id || '');
    assert.ok(clientId.startsWith('mcpcli_'));

    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const authorizeWithPkce = async (stateTag: string) => {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
      const authGet = await fetch(
        `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(stateTag)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=store_read+store_write+catalog_write+orders_manage`
      );
      assert.equal(authGet.status, 200);
      const csp = authGet.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assert.ok(!csp.includes('form-action'), 'No bloquear redirects OAuth cross-origin en Chromium');
      const html = await authGet.text();
      assert.ok(html.includes('/brand/KuotaLogotipo.png'));
      assert.ok(html.includes('Claude.ai Test'));
      const m = html.match(/name="csrf_token"\s+value="([^"]+)"/);
      assert.ok(m && m[1], 'csrf_token presente en formulario de login Kuota');
      return { verifier, csrfToken: m[1] };
    };

    // 4. Pantalla de login: PIN incorrecto -> 401; Cancelar -> 302 access_denied; Celular+PIN válidos -> 302 con código PKCE
    const flow1 = await authorizeWithPkce('st_pkce_check');
    const wrongPinPost = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf_token: flow1.csrfToken, phone: '987111222', pin: '000000', decision: 'allow' }),
      redirect: 'manual'
    });
    assert.equal(wrongPinPost.status, 401);

    const denyPost = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf_token: flow1.csrfToken, decision: 'deny' }),
      redirect: 'manual'
    });
    assert.equal(denyPost.status, 302);
    assert.ok((denyPost.headers.get('location') || '').includes('error=access_denied'));

    // Código 1 para verificar rechazo estricto de PKCE (code_verifier incorrecto)
    const okPost1 = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf_token: flow1.csrfToken, phone: '987111222', pin: PIN, decision: 'allow' }),
      redirect: 'manual'
    });
    assert.equal(okPost1.status, 302);
    const loc1 = new URL(okPost1.headers.get('location') || '');
    assert.equal(loc1.origin + loc1.pathname, redirectUri);
    assert.equal(loc1.searchParams.get('state'), 'st_pkce_check');
    const code1 = loc1.searchParams.get('code') || '';
    assert.ok(code1.startsWith('kmac_'));

    const badPkceTok = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: code1,
        redirect_uri: redirectUri,
        code_verifier: 'wrong_verifier_000000000000000000000000000000'
      })
    });
    assert.equal(badPkceTok.status, 400);
    const badPkceJson = (await badPkceTok.json()) as Json;
    assert.equal(badPkceJson.error, 'invalid_grant');

    // 5. Código 2 + PKCE válido -> emite access_token (kmc_...) + refresh_token (kmr_...) y rechaza reuso
    const flow2 = await authorizeWithPkce('st_ok_login');
    const okPost2 = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf_token: flow2.csrfToken, phone: '+51 987 111 222', pin: PIN, decision: 'allow' }),
      redirect: 'manual'
    });
    assert.equal(okPost2.status, 302);
    const loc2 = new URL(okPost2.headers.get('location') || '');
    const code2 = loc2.searchParams.get('code') || '';
    assert.ok(code2.startsWith('kmac_'));

    const tokRes = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: code2,
        redirect_uri: redirectUri,
        code_verifier: flow2.verifier
      })
    });
    assert.equal(tokRes.status, 200);
    const tokJson = (await tokRes.json()) as Json;
    const accessToken = String(tokJson.access_token || '');
    const refreshToken = String(tokJson.refresh_token || '');
    assert.equal(tokJson.token_type, 'Bearer');
    assert.ok(accessToken.startsWith('kmc_'));
    assert.ok(refreshToken.startsWith('kmr_'));

    // Reutilizar el mismo código debe fallar con 400 invalid_grant
    const replayCode = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: code2,
        redirect_uri: redirectUri,
        code_verifier: flow2.verifier
      })
    });
    assert.equal(replayCode.status, 400);

    // 6. Sesión MCP Streamable HTTP completa en /mcp/store con el Bearer OAuth del comercio
    const oauthMcpCall = async (payload: unknown, token = accessToken) => {
      const r = await fetch(`${origin}/mcp/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
      });
      const text = await r.text();
      return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json };
    };

    const initStore = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1.0' } }
    });
    assert.equal(initStore.status, 200);
    assert.equal(initStore.body.result.serverInfo.version, KUOTA_API_VERSION);

    const notifStore = await oauthMcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notifStore.status, 202);

    const listTools = await oauthMcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listTools.status, 200);
    assert.equal(listTools.body.result.tools.length, 28);

    // 7. Agregar producto a la tienda desde cualquier LLM vía OAuth + foto + variantes -> aparece en App y Tienda web
    const addItem = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'merchant_create_product',
        arguments: {
          name: 'Chompa Alpaca OAuth',
          price_soles: 149.9,
          stock: 8,
          category: 'Ropa y moda',
          description: 'Tejida a mano en Cusco, agregada desde Claude OAuth MCP.',
          photo_url: 'https://cdn.kuota.pe/demo/chompa-alpaca.jpg',
          variants: [{ label: 'Talla', options: ['S', 'M', 'L'] }],
          idempotency_key: 'idem-oauth-chompa-01'
        }
      }
    });
    assert.equal(addItem.status, 200);
    assert.equal(addItem.body.result.isError, false);
    const oauthProdId = String(addItem.body.result.structuredContent.product_id || '');
    assert.ok(oauthProdId.startsWith('prod_'));
    assert.equal(addItem.body.result.structuredContent.photo_url, 'https://cdn.kuota.pe/demo/chompa-alpaca.jpg');

    // Verificar visibilidad inmediata en /merchants/me/products y en /store/public/:slug
    const appCatalog = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
    assert.ok((appCatalog.body as any[]).some((p) => p.id === oauthProdId && Number(p.price_cents) === 14990));
    const webStore = await call('GET', `/store/public/${storeSlug}`);
    assert.ok((webStore.body.products as any[]).some((p) => p.product_id === oauthProdId));

    // 8. Crear y pagar pedido de ese producto -> listar pedidos y avanzar estado (accept -> ship) desde MCP OAuth
    const ordOauth = await call('POST', `/store/public/${storeSlug}/orders`, {
      items: [{ product_id: oauthProdId, qty: 1 }],
      buyer_name: 'Cliente OAuth MCP',
      buyer_phone: '922334455',
      delivery_type: 'PICKUP',
      payment_method: 'PAY360_COUPON',
      channel: 'WEB'
    });
    assert.equal(ordOauth.status, 201);
    const payOrdOauth = await call('POST', '/sandbox/360pay/pay-order', { order_id: ordOauth.body.id, method: 'YAPE' });
    assert.equal(payOrdOauth.status, 200);

    const listOrdersMcp = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'merchant_list_orders', arguments: { status: 'PAID', limit: 10 } }
    });
    assert.equal(listOrdersMcp.status, 200);
    assert.equal(listOrdersMcp.body.result.isError, false);
    assert.ok((listOrdersMcp.body.result.structuredContent.orders as Json[]).some((o) => o.id === ordOauth.body.id));

    const acceptOrdMcp = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'merchant_update_order_status', arguments: { order_id: ordOauth.body.id, action: 'accept' } }
    });
    assert.equal(acceptOrdMcp.status, 200);
    assert.equal(acceptOrdMcp.body.result.structuredContent.order.status, 'ACCEPTED');

    const shipOrdMcp = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'merchant_update_order_status', arguments: { order_id: ordOauth.body.id, action: 'ship' } }
    });
    assert.equal(shipOrdMcp.status, 200);
    assert.equal(shipOrdMcp.body.result.structuredContent.order.status, 'SHIPPED');

    // 9. Eliminar producto desde MCP OAuth -> desaparece del catálogo móvil
    const delProdMcp = await oauthMcpCall({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'merchant_delete_product', arguments: { product_id: oauthProdId } }
    });
    assert.equal(delProdMcp.status, 200);
    assert.equal(delProdMcp.body.result.structuredContent.deleted, true);
    const appCatalogAfterDel = await call('GET', '/merchants/me/products', undefined, merchantA.headers);
    assert.ok(!(appCatalogAfterDel.body as any[]).some((p) => p.id === oauthProdId));

    // 10. Rotación de refresh_token (invalida access_token anterior y activa el nuevo) + RFC 7009 revoke
    const rotRes = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken })
    });
    assert.equal(rotRes.status, 200);
    const rotJson = (await rotRes.json()) as Json;
    const newAccessToken = String(rotJson.access_token || '');
    assert.ok(newAccessToken.startsWith('kmc_') && newAccessToken !== accessToken);

    const oldDenied = await oauthMcpCall({ jsonrpc: '2.0', id: 8, method: 'ping' }, accessToken);
    assert.equal(oldDenied.status, 401);

    const newOk = await oauthMcpCall({ jsonrpc: '2.0', id: 9, method: 'ping' }, newAccessToken);
    assert.equal(newOk.status, 200);

    const revRes = await fetch(`${origin}/oauth/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: newAccessToken })
    });
    assert.equal(revRes.status, 200);

    const afterRevokeDenied = await oauthMcpCall({ jsonrpc: '2.0', id: 10, method: 'ping' }, newAccessToken);
    assert.equal(afterRevokeDenied.status, 401);
  });

  test('v5.3 Centro de Control MCP + Carga Masiva (merchant_bulk_upsert_products) + Fotos alojadas (merchant_upload_product_photo) + Revocación en cascada de refresh_token', async () => {
    // 1. Iniciar sesión OAuth 2.1 fresca para probar bulk upsert, subida de foto y revocación en cascada
    const dcr = await fetch(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Bulk Test',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(dcr.status, 201);
    const { client_id: clientId } = (await dcr.json()) as Json;
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');

    const authPage = await fetch(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st_v53&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
    );
    assert.equal(authPage.status, 200);
    const csrfMatch = (await authPage.text()).match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch && csrfMatch[1]);

    const authPost = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf_token: csrfMatch[1], phone: '987111222', pin: PIN, decision: 'allow' }),
      redirect: 'manual'
    });
    assert.equal(authPost.status, 302);
    const authCode = new URL(authPost.headers.get('location') || '').searchParams.get('code') || '';
    assert.ok(authCode.startsWith('kmac_'));

    const tokRes = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: verifier
      })
    });
    assert.equal(tokRes.status, 200);
    const tokJson = (await tokRes.json()) as Json;
    const accessToken = String(tokJson.access_token);
    const refreshToken = String(tokJson.refresh_token);

    const mcpCall = async (payload: unknown, token = accessToken) => {
      const r = await fetch(`${origin}/mcp/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload)
      });
      const text = await r.text();
      return { status: r.status, body: (text ? JSON.parse(text) : {}) as Json };
    };

    // 2. Carga masiva transaccional (merchant_bulk_upsert_products): crea 3 válidos y reporta 1 inválido sin abortar el lote
    const bulk1 = await mcpCall({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'merchant_bulk_upsert_products',
        arguments: {
          mode: 'upsert',
          idempotency_key: 'idem-bulk-v53-01',
          items: [
            { name: 'Jean Slim Azul', price_soles: 89.9, stock: 15, sku: 'BULK-JEAN-01', category: 'Ropa y moda' },
            { name: 'Camisa Lino Blanca', price_soles: 79.0, stock: 10, sku: 'BULK-CAM-02', category: 'Ropa y moda' },
            { name: 'Gorra Algodón Negra', price_soles: 35.0, stock: 25, category: 'Accesorios' },
            { name: 'X', price_soles: 0.2 } // inválido: nombre muy corto y precio < S/ 1
          ]
        }
      }
    });
    assert.equal(bulk1.status, 200);
    assert.equal(bulk1.body.result.isError, false);
    const b1 = bulk1.body.result.structuredContent;
    assert.equal(b1.created_count, 3);
    assert.equal(b1.updated_count, 0);
    assert.equal(b1.error_count, 1);
    const jeanProdId = String(b1.items[0].product_id);
    assert.ok(jeanProdId.startsWith('prod_'));

    // Re-ejecutar upsert por SKU y por nombre actualiza sin duplicar
    const bulk2 = await mcpCall({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'merchant_bulk_upsert_products',
        arguments: {
          mode: 'upsert',
          items: [
            { name: 'Jean Slim Azul Indigo', price_soles: 95.0, stock: 12, sku: 'BULK-JEAN-01', category: 'Ropa y moda' },
            { name: 'Gorra Algodón Negra', price_soles: 39.0, stock: 30, category: 'Accesorios' }
          ]
        }
      }
    });
    assert.equal(bulk2.status, 200);
    assert.equal(bulk2.body.result.structuredContent.created_count, 0);
    assert.equal(bulk2.body.result.structuredContent.updated_count, 2);
    assert.equal(bulk2.body.result.structuredContent.items[0].product_id, jeanProdId);
    assert.equal(bulk2.body.result.structuredContent.items[0].price_cents, 9500);

    // 3. Alojamiento propio de fotos (merchant_upload_product_photo): rechaza bytes falsos y aloja PNG real adjuntándolo al producto
    const fakeImg = await mcpCall({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'merchant_upload_product_photo',
        arguments: { image_base64: Buffer.from('not-an-image-payload-definitely-text-1234567890').toString('base64') }
      }
    });
    assert.equal(fakeImg.status, 200);
    assert.equal(fakeImg.body.result.isError, true);
    assert.equal(fakeImg.body.result.structuredContent.error.code, 'IMAGE_FORMAT_UNSUPPORTED');

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const validPngB64 = Buffer.concat([pngHeader, Buffer.alloc(640, 0x33)]).toString('base64');
    const upPhoto = await mcpCall({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'merchant_upload_product_photo',
        arguments: { image_base64: `data:image/png;base64,${validPngB64}`, product_id: jeanProdId }
      }
    });
    assert.equal(upPhoto.status, 200);
    assert.equal(upPhoto.body.result.isError, false);
    const hostedUrl = String(upPhoto.body.result.structuredContent.media_url);
    assert.ok(hostedUrl.includes('/api/v1/public/product-media/'));
    assert.equal(upPhoto.body.result.structuredContent.attached_product_id, jeanProdId);

    // Verificar descarga pública con MIME e inmutabilidad + presencia en catálogo público /store/public/:slug
    const mediaFetch = await fetch(hostedUrl);
    assert.equal(mediaFetch.status, 200);
    assert.equal(mediaFetch.headers.get('content-type'), 'image/png');
    assert.ok((mediaFetch.headers.get('cache-control') || '').includes('immutable'));

    const pubStore = await call('GET', `/store/public/${storeSlug}`);
    const jeanInWeb = (pubStore.body.products as Json[]).find((p) => p.product_id === jeanProdId);
    assert.ok(jeanInWeb && Array.isArray(jeanInWeb.photos) && jeanInWeb.photos.includes(hostedUrl));

    // Endpoint REST /store/me/media para Studio y App móvil
    const restMedia = await call('POST', '/store/me/media', { image_base64: validPngB64 }, merchantA.headers);
    assert.equal(restMedia.status, 201);
    assert.ok(String(restMedia.body.media_url).includes('/api/v1/public/product-media/'));

    // 4. Centro de Control MCP (/store/me/mcp-connectors): lista sesiones OAuth 2.1 + bitácora reciente
    const ctrl = await call('GET', '/store/me/mcp-connectors', undefined, merchantA.headers);
    assert.equal(ctrl.status, 200);
    assert.equal(ctrl.body.tools_count, 25);
    assert.equal(ctrl.body.mcp_store_oauth_url, `${origin}/mcp/store`);
    const oauthConn = (ctrl.body.connectors as Json[]).find((c) => c.client_name.includes('ChatGPT Bulk Test') && c.status === 'ACTIVE');
    assert.ok(oauthConn, 'Sesión OAuth activa debe listarse en el Centro de Control');
    assert.equal(oauthConn.auth_method, 'OAUTH_2_1');
    assert.ok(oauthConn.active_refresh_tokens >= 1);
    assert.ok((ctrl.body.recent_activity as Json[]).some((a) => a.tool_name === 'merchant_bulk_upsert_products'));
    assert.ok((ctrl.body.recent_activity as Json[]).some((a) => a.tool_name === 'merchant_upload_product_photo'));

    // 5. Revocación en cascada: DELETE /store/me/mcp-connectors/:id revoca TANTO el access_token como su refresh_token OAuth 2.1
    const delOauth = await call('DELETE', `/store/me/mcp-connectors/${oauthConn.id}`, undefined, merchantA.headers);
    assert.equal(delOauth.status, 200);
    assert.equal(delOauth.body.revoked_refresh_tokens, 1);

    const deniedAccess = await mcpCall({ jsonrpc: '2.0', id: 5, method: 'ping' }, accessToken);
    assert.equal(deniedAccess.status, 401);

    const deniedRefresh = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken })
    });
    assert.equal(deniedRefresh.status, 400);
    assert.equal(((await deniedRefresh.json()) as Json).error, 'invalid_grant');

    // 6. Revocación total de emergencia (POST /store/me/mcp-connectors/revoke-all) exige PIN válido
    const manualC = await call('POST', '/store/me/mcp-connectors', { client_name: 'Script Emergencia', pin: PIN }, merchantA.headers);
    assert.equal(manualC.status, 201);
    const badRevAll = await call('POST', '/store/me/mcp-connectors/revoke-all', { pin: '000000' }, merchantA.headers);
    assert.equal(badRevAll.status, 401);
    const okRevAll = await call('POST', '/store/me/mcp-connectors/revoke-all', { pin: PIN }, merchantA.headers);
    assert.equal(okRevAll.status, 200);
    assert.ok(okRevAll.body.revoked_count >= 1);

    // 7. Kuota Studio (/studio) incluye el Centro de Control Agentes IA · MCP en su bundle estático
    const studioJs = await (await fetch(`${origin}/studio/assets/studio.js`)).text();
    assert.ok(studioJs.includes('data-nav="mcp_agents"'));
    assert.ok(studioJs.includes('merchant_bulk_upsert_products'));
    assert.ok(studioJs.includes('btnRevokeAllMcp'));
  });

  test('v5.4 · Sesiones concurrentes App móvil + Kuota Studio, refresh con access_token, exención 426 y GET /delivery sin evento fantasma', async () => {
    const prevReqTok = process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
    process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';
    try {
    const mobileDev1 = `mobile_conc_1_${Date.now()}`;
    const mobileDev2 = `mobile_conc_2_${Date.now()}`;
    const studioDev1 = `studio-conc1-${Date.now().toString(36)}`;
    const studioDev2 = `studio-conc2-${Date.now().toString(36)}`;
    const concPhone = '948811223';

    const concMerchant = await createMerchant({
      dni: '74881122',
      phone: concPhone,
      fullName: 'Lucia Concurrente',
      businessName: 'Tienda Sync Lima',
      deviceId: mobileDev1,
      pin: PIN
    });

    // 1. Login móvil #1
    const m1 = await call('POST', '/auth/sessions', {
      phone: `+51${concPhone}`,
      pin: PIN,
      device_id: mobileDev1,
      device_label: 'Android POS 1'
    });
    assert.equal(m1.status, 201);
    assert.equal(m1.body.merchant_id, concMerchant.id);
    const m1Headers = {
      'X-Merchant-Id': m1.body.merchant_id,
      'X-Merchant-Token': m1.body.identity_token,
      'X-Device-Id': mobileDev1,
      Authorization: `Bearer ${m1.body.access_token}`
    };

    // 2. Login Studio #1: NO debe cerrar la sesión del móvil #1
    const s1 = await call(
      'POST',
      '/auth/sessions',
      { phone: `+51${concPhone}`, pin: PIN, device_id: studioDev1, device_label: 'Kuota Studio Desktop' },
      { 'X-Kuota-Client': 'studio' }
    );
    assert.equal(s1.status, 201);
    const s1Headers = {
      'X-Merchant-Id': s1.body.merchant_id,
      'X-Merchant-Token': s1.body.identity_token,
      'X-Device-Id': studioDev1,
      'X-Kuota-Client': 'studio',
      Authorization: `Bearer ${s1.body.access_token}`
    };

    // Ambos siguen activos simultáneamente (Studio ↔ App móvil sync en vivo)
    assert.equal((await call('GET', '/auth/me', undefined, m1Headers)).status, 200);
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, m1Headers)).status, 200);
    assert.equal((await call('GET', '/store/me', undefined, s1Headers)).status, 200);

    // 3. Un segundo Studio cierra al Studio #1 pero mantiene vivo al móvil #1
    const s2 = await call(
      'POST',
      '/auth/sessions',
      { phone: `+51${concPhone}`, pin: PIN, device_id: studioDev2, device_label: 'Kuota Studio Laptop' },
      { 'X-Kuota-Client': 'studio' }
    );
    assert.equal(s2.status, 201);
    assert.equal((await call('GET', '/auth/me', undefined, m1Headers)).status, 200);
    assert.equal((await call('GET', '/auth/me', undefined, s1Headers)).status, 401);
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, s1Headers)).status, 401);

    // 4. Un segundo móvil cierra al móvil #1 pero mantiene vivo al Studio #2
    const s2Headers = {
      'X-Merchant-Id': s2.body.merchant_id,
      'X-Merchant-Token': s2.body.identity_token,
      'X-Device-Id': studioDev2,
      'X-Kuota-Client': 'studio',
      Authorization: `Bearer ${s2.body.access_token}`
    };
    const m2 = await call('POST', '/auth/sessions', {
      phone: `+51${concPhone}`,
      pin: PIN,
      device_id: mobileDev2,
      device_label: 'Android POS 2'
    });
    assert.equal(m2.status, 201);
    assert.equal((await call('GET', '/auth/me', undefined, m1Headers)).status, 401);
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, m1Headers)).status, 401);
    assert.equal((await call('GET', '/auth/me', undefined, s2Headers)).status, 200);

    // 5. POST /auth/token/refresh devuelve identity_token + refresh_token + access_token fresco (y rota el anterior)
    const ref = await call('POST', '/auth/token/refresh', { refresh_token: s2.body.refresh_token });
    assert.equal(ref.status, 200);
    assert.ok(ref.body.identity_token && ref.body.refresh_token && ref.body.access_token);
    const s2FreshHeaders = {
      ...s2Headers,
      'X-Merchant-Token': ref.body.identity_token as string,
      Authorization: `Bearer ${ref.body.access_token as string}`
    };

    // 6. GET /store/me/delivery NO debe emitir evento fantasma de sincronización
    const ver1 = await call('GET', '/merchants/me/sync/version', undefined, s2FreshHeaders);
    assert.equal(ver1.status, 200);
    const delGet = await call('GET', '/store/me/delivery', undefined, s2FreshHeaders);
    assert.equal(delGet.status, 200);
    const ver2 = await call('GET', '/merchants/me/sync/version', undefined, s2FreshHeaders);
    assert.equal(ver2.body.version, ver1.body.version);

    // 7. /api/v1/health unificado en la versión vigente
    const health = await call('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.version, KUOTA_API_VERSION);
    assert.equal(health.body.latest_app_version_name, KUOTA_API_VERSION);

    // 8. KUOTA_MIN_APP_VERSION_CODE no bloquea a Studio web con 426
    const prevMin = process.env.KUOTA_MIN_APP_VERSION_CODE;
    process.env.KUOTA_MIN_APP_VERSION_CODE = '99';
    try {
      const apkBlocked = await call('GET', '/store/me', undefined, { ...s2FreshHeaders, 'X-Kuota-Client': 'app', 'X-App-Version-Code': '28' });
      assert.equal(apkBlocked.status, 426);
      const studioAllowed = await call('GET', '/store/me', undefined, { ...s2FreshHeaders, 'X-Kuota-Client': 'studio', 'X-App-Version-Code': '28' });
      assert.equal(studioAllowed.status, 200);
    } finally {
      if (prevMin === undefined) delete process.env.KUOTA_MIN_APP_VERSION_CODE;
      else process.env.KUOTA_MIN_APP_VERSION_CODE = prevMin;
    }
    } finally {
      if (prevReqTok === undefined) delete process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
      else process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = prevReqTok;
    }
  });

  test('v5.4 Búsqueda Semántica Vectorial Híbrida en PostgreSQL + Motor de Conciliación Bancaria en Tiempo Real (WhatsApp ↔ CSV Bancario / Android Yape-Plin + Anti-Fraude)', async () => {
    // 1. Crear conector MCP de comercio para probar búsqueda semántica y herramientas de conciliación
    const conn = await call('POST', '/store/me/mcp-connectors', { client_name: 'Claude v5.4 Test', pin: PIN }, merchantA.headers);
    assert.equal(conn.status, 201);
    const mcpHeaders = { Authorization: `Bearer ${conn.body.token}` };

    // Crear producto "Chompa Tejida Cusco" vía MCP (se auto-indexa su vector de 128 dims en PostgreSQL)
    const mkChompa = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'merchant_create_product',
          arguments: {
            name: 'Chompa Tejida Cusco',
            price_soles: 155.0,
            stock: 6,
            category: 'Ropa y moda',
            description: 'Prenda de alpaca hecha a mano ideal para temporada fría.'
          }
        }
      },
      mcpHeaders
    );
    assert.equal(mkChompa.status, 200);
    const chompaId = String(mkChompa.body.result.structuredContent.product_id);
    assert.ok(chompaId.startsWith('prod_'));

    // Reindexar catálogo completo del comercio vía REST
    const reidx = await call('POST', '/store/me/search/reindex', {}, merchantA.headers);
    assert.equal(reidx.status, 200);
    assert.ok(reidx.body.indexed_count >= 3);
    assert.equal(reidx.body.model, 'kuota-es-pe-hybrid-128');

    // 2. Búsqueda semántica por intención SIN coincidencia léxica literal ("sueter abrigador para el frio de invierno")
    const semCold = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_catalog', arguments: { q: 'sueter abrigador para el frio de invierno' } }
      },
      mcpHeaders
    );
    assert.equal(semCold.status, 200);
    const coldRes = semCold.body.result.structuredContent;
    assert.equal(coldRes.search_mode, 'hybrid_vector_fts');
    assert.ok((coldRes.query_concepts as string[]).includes('abrigo_invierno'));
    assert.ok((coldRes.products as Json[]).some((p) => p.product_id === chompaId && p.semantic_score > 0.25));

    // Búsqueda por sinónimo peruano: "camiseta fresca" encuentra "Polo Algodon Pima" aunque no contenga la palabra "camiseta"
    const semPolo = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_catalog', arguments: { slug: storeSlug, q: 'camiseta fresca de algodon' } }
      },
      mcpHeaders
    );
    assert.equal(semPolo.status, 200);
    const poloRes = semPolo.body.result.structuredContent;
    assert.equal(poloRes.search_mode, 'hybrid_vector_fts');
    assert.ok((poloRes.products as Json[]).some((p) => String(p.name).toLowerCase().includes('polo')));

    // 3. Conciliación Bancaria en Tiempo Real: Pedido PENDING_PAYMENT -> Voucher por WhatsApp -> Bloqueo de fraude duplicado -> CSV BCP vía MCP liquida pedido y emite boleta SUNAT
    const ordRec = await call('POST', `/store/public/${storeSlug}/orders`, {
      items: [{ product_id: chompaId, qty: 1 }],
      buyer_name: 'Sofía Vargas',
      buyer_phone: '955443322',
      delivery_type: 'PICKUP',
      payment_method: 'PAY360_COUPON',
      channel: 'WEB'
    });
    assert.equal(ordRec.status, 201);
    assert.equal(ordRec.body.status, 'PENDING_PAYMENT');
    const recOrderId = String(ordRec.body.id);

    // Cliente envía comprobante por WhatsApp -> motor captura voucher y responde estado pendiente de abono
    const waVch1 = await processIncomingWhatsAppMessage(
      {
        businessPhone: '987111222',
        merchantIdHint: merchantA.id,
        customerPhone: '955443322',
        customerName: 'Sofía Vargas',
        text: `Hola, ya te yapeé S/ 155.00 por mi pedido ${recOrderId}, cód. de seguridad 739, op 88776655`
      },
      origin
    );
    assert.equal(waVch1.status, 'WHATSAPP_VOUCHER_PROCESSED');
    assert.equal(waVch1.duplicate_fraud_alert, false);
    assert.equal((waVch1.voucher as Json).status, 'UNMATCHED');
    assert.equal((waVch1.voucher as Json).operation_ref, '88776655');

    // Intento de estafa: reenviar el mismo voucher/número de operación -> alerta DUPLICATE_SUSPECT inmediata
    const waVchDup = await processIncomingWhatsAppMessage(
      {
        businessPhone: '987111222',
        merchantIdHint: merchantA.id,
        customerPhone: '955443322',
        customerName: 'Sofía Vargas',
        text: 'Ya te yapeé S/ 155.00 op 88776655 otra vez'
      },
      origin
    );
    assert.equal(waVchDup.status, 'WHATSAPP_VOUCHER_PROCESSED');
    assert.equal(waVchDup.duplicate_fraud_alert, true);
    assert.equal((waVchDup.voucher as Json).status, 'DUPLICATE_SUSPECT');

    // Importar extracto CSV bancario BCP/Yape desde Claude/ChatGPT MCP (`merchant_import_bank_statement`)
    // Incluye un cargo negativo (-40.00) que debe omitirse y el abono real de 155.00 con op 88776655
    const csvBank = [
      'Fecha;Descripcion;Abono;Operacion;Pagador',
      '04/12/2026;Cargo comision mantenimiento;-40.00;CARGO-01;BCP',
      '04/12/2026;Yape recibido de Sofia Vargas;S/ 155.00;88776655;Sofía Vargas'
    ].join('\n');

    const impMcp = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'merchant_import_bank_statement', arguments: { csv: csvBank, default_bank: 'YAPE', idempotency_key: 'idem-csv-v54-1' } }
      },
      mcpHeaders
    );
    assert.equal(impMcp.status, 200);
    assert.equal(impMcp.body.result.isError, false);
    const impOut = impMcp.body.result.structuredContent;
    assert.equal(impOut.imported, 1);
    assert.equal(impOut.skipped_rows, 1);
    assert.equal(impOut.reconciliation.auto_matched, 1);
    assert.ok((impOut.reconciliation.settled_orders as string[]).includes(recOrderId));

    // Verificar que el pedido PENDING_PAYMENT pasó automáticamente a PAID y emitió boleta electrónica SUNAT
    const ordCheck = await call('GET', `/store/public/${storeSlug}/orders/${recOrderId}`);
    assert.equal(ordCheck.status, 200);
    assert.equal(ordCheck.body.order.status, 'PAID');
    assert.match(String(ordCheck.body.order.boleta_number), /^B001-\d{6}$/);

    // 4. Cruce en tiempo real con notificación Android (`POST /merchants/me/sales/ingest`):
    // Voucher Plin llega primero -> queda UNMATCHED -> notificación Plin Android lo concilia en tiempo real
    const vchPlin = await call(
      'POST',
      '/merchants/me/reconciliation/vouchers',
      { source: 'WHATSAPP', channel: 'PLIN', amount_soles: 68.5, operation_ref: 'PLIN-554433', payer_name: 'Luis Torres' },
      merchantA.headers
    );
    assert.equal(vchPlin.status, 201);
    assert.equal(vchPlin.body.voucher.status, 'UNMATCHED');

    const ingestPlin = await call(
      'POST',
      '/merchants/me/sales/ingest',
      {
        events: [
          {
            client_id: 'rec_plin_live_01',
            app_package: 'pe.com.interbank.mobilebanking',
            amount_cents: 6850,
            title: 'Plin',
            raw_text: '¡Recibiste un Plin! Luis Torres te plineó S/ 68.50. Op: PLIN-554433',
            operation_ref: 'PLIN-554433',
            payer_name: 'Luis Torres',
            device_timestamp: Date.now()
          }
        ]
      },
      merchantA.headers
    );
    assert.equal(ingestPlin.status, 201);
    assert.equal(ingestPlin.body.results[0].status, 'VALIDATED');

    // Consultar estado global vía MCP `merchant_reconcile_status` -> debe mostrar ambos cruces automáticos y la alerta de duplicado
    const recMcp = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'merchant_reconcile_status', arguments: {} } },
      mcpHeaders
    );
    assert.equal(recMcp.status, 200);
    const recSummary = recMcp.body.result.structuredContent.summary;
    assert.ok(recSummary.auto_matched_count >= 2);
    assert.ok(recSummary.duplicate_alerts_count >= 1);
    assert.ok(recSummary.reconciled_cents >= 22350);

    // Verificar pestaña Conciliación en Kuota Studio (/studio -> bundle estático)
    const studioJs2 = await (await fetch(`${origin}/studio/assets/studio.js`)).text();
    assert.ok(studioJs2.includes('data-nav="reconciliation"'));
    assert.ok(studioJs2.includes('btnImportBankCsv'));
    assert.ok(studioJs2.includes('btnRunReconcile'));
  });

  test('v5.5 OCR Multimodal (Visión IA) para capturas de vouchers WhatsApp + Anti-fraude binario image_sha256 + POST /vouchers/scan', async () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const shot1 = Buffer.concat([pngHeader, Buffer.alloc(700, 0x41)]).toString('base64');
    const shot2 = Buffer.concat([pngHeader, Buffer.alloc(700, 0x52)]).toString('base64');
    const shot3 = Buffer.concat([pngHeader, Buffer.alloc(700, 0x63)]).toString('base64');

    // 1. Cliente envía captura de pantalla Yape por WhatsApp (simulador con image_base64 + pie de foto)
    const waShot = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      {
        customer_name: 'Carlos Foto',
        customer_phone: '966554433',
        text: 'Adjunto captura de mi Yape por S/ 92.00 cód. de seguridad 614',
        image_base64: `data:image/png;base64,${shot1}`
      },
      merchantA.headers
    );
    assert.equal(waShot.status, 201);
    assert.equal(waShot.body.result.status, 'WHATSAPP_VOUCHER_IMAGE_PROCESSED');
    assert.equal(waShot.body.result.duplicate_fraud_alert, false);
    assert.ok(String(waShot.body.result.image_sha256).length === 64);
    assert.ok(String(waShot.body.result.image_url).includes('/api/v1/public/product-media/'));
    assert.equal(waShot.body.result.voucher.amount_cents, 9200);
    assert.equal(waShot.body.result.voucher.operation_ref, 'SEG-614');

    // Verificar que la captura alojada es visible en Studio / App con 200 image/png
    const shotFetch = await fetch(String(waShot.body.result.image_url));
    assert.equal(shotFetch.status, 200);
    assert.equal(shotFetch.headers.get('content-type'), 'image/png');

    // 2. Anti-fraude binario image_sha256: reenviar EXACTAMENTE la misma captura con texto y nro. operación DIFERENTES -> bloqueado como DUPLICATE_SUSPECT
    const waShotFraud = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      {
        customer_name: 'Estafador Foto',
        customer_phone: '911998877',
        text: 'Te yapeé S/ 92.00 op FAKE-99999',
        image_base64: `data:image/png;base64,${shot1}`
      },
      merchantA.headers
    );
    assert.equal(waShotFraud.status, 201);
    assert.equal(waShotFraud.body.result.status, 'WHATSAPP_VOUCHER_IMAGE_PROCESSED');
    assert.equal(waShotFraud.body.result.duplicate_fraud_alert, true);
    assert.equal(waShotFraud.body.result.voucher.status, 'DUPLICATE_SUSPECT');
    assert.ok(String(waShotFraud.body.result.voucher.match_reason).toLowerCase().includes('captura'));

    // 3. Imagen enviada SIN ningún texto ni caption -> ya no se ignora; solicita monto/código con amabilidad
    const waNoCaption = await call(
      'POST',
      '/agent/webhook/whatsapp/simulate',
      {
        customer_name: 'Lucía SinTexto',
        customer_phone: '944112200',
        text: '',
        image_base64: `data:image/png;base64,${shot2}`
      },
      merchantA.headers
    );
    assert.equal(waNoCaption.status, 201);
    assert.equal(waNoCaption.body.result.status, 'WHATSAPP_IMAGE_NEEDS_DETAILS');
    assert.ok(String(waNoCaption.body.result.image_sha256).length === 64);

    // 4. Escaneo directo desde la App Android / Studio (POST /merchants/me/reconciliation/vouchers/scan) + cruce automático con extracto BCP
    const scanRes = await call(
      'POST',
      '/merchants/me/reconciliation/vouchers/scan',
      {
        image_base64: `data:image/png;base64,${shot3}`,
        caption: 'Transferencia BCP por S/ 118.00 op BCP-772211 de Pedro Quispe'
      },
      merchantA.headers
    );
    assert.equal(scanRes.status, 201);
    assert.equal(scanRes.body.duplicate_fraud_alert, false);
    assert.equal(scanRes.body.voucher.amount_cents, 11800);
    assert.equal(scanRes.body.voucher.operation_ref, 'BCP-772211');
    assert.ok(String(scanRes.body.image_url).includes('/api/v1/public/product-media/'));

    const bcpImport = await call(
      'POST',
      '/merchants/me/reconciliation/statements/import',
      {
        default_bank: 'BCP',
        csv: 'Fecha,Descripcion,Abono,Operacion,Pagador\n04/12/2026,Transferencia BCP,118.00,BCP-772211,Pedro Quispe'
      },
      merchantA.headers
    );
    assert.equal(bcpImport.status, 201);
    assert.equal(bcpImport.body.reconciliation.auto_matched, 1);

    const overviewAfter = await call('GET', '/merchants/me/reconciliation/overview', undefined, merchantA.headers);
    const matchedScanned = (overviewAfter.body.vouchers as Json[]).find((v) => v.id === scanRes.body.voucher.id);
    assert.equal(matchedScanned?.status, 'AUTO_MATCHED');
    assert.ok(matchedScanned?.image_url);

    // Kuota Studio muestra enlace "Ver captura" en su bundle estático
    const studioJs3 = await (await fetch(`${origin}/studio/assets/studio.js`)).text();
    assert.ok(studioJs3.includes('Ver captura'));
  });

  test('v5.6 · Kuota Studio modular, cookies HttpOnly, carga masiva transaccional, paginación, analítica, custom_sections y limpieza media huérfana', async () => {
    // 1. Cookies HttpOnly para Kuota Studio (persistencia entre pestañas sin tokens en sessionStorage)
    const cookieMerchantPhone = '988776556';
    const cookieMerchant = await createMerchant({
      dni: '44556677',
      phone: cookieMerchantPhone,
      fullName: 'Lucia Cookie Studio',
      businessName: 'Atelier V56',
      deviceId: 'android-v56-init-0001',
      pin: PIN
    });
    const prevRequireToken = process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
    process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';
    try {
      const studioDeviceId = `studio-v56-cookie-${Date.now().toString(36)}`;
      const loginRes = await fetch(`${origin}/api/v1/auth/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kuota-Client': 'studio' },
        body: JSON.stringify({
          phone: cookieMerchantPhone,
          pin: PIN,
          device_id: studioDeviceId,
          device_label: 'Kuota Studio v5.6 Test'
        })
      });
      assert.equal(loginRes.status, 201);
      const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [];
      assert.ok(setCookies.some((c) => c.startsWith('kuota_st_tok=') && c.includes('HttpOnly') && c.includes('SameSite=Strict')));
      assert.ok(setCookies.some((c) => c.startsWith('kuota_st_at=') && c.includes('HttpOnly')));
      assert.ok(setCookies.some((c) => c.startsWith('kuota_st_rt=') && c.includes('HttpOnly')));

      const cookieHeader = setCookies.map((c) => c.split(';')[0]).join('; ');
      // GET /auth/me y GET /store/me funcionan SOLO con Cookie HttpOnly + X-Kuota-Client: studio
      const meRes = await fetch(`${origin}/api/v1/auth/me`, {
        headers: { Cookie: cookieHeader, 'X-Kuota-Client': 'studio' }
      });
      assert.equal(meRes.status, 200);
      const meJson = (await meRes.json()) as any;
      assert.equal(meJson.merchant_id, cookieMerchant.id);

      const storeByCookie = await fetch(`${origin}/api/v1/store/me`, {
        headers: { Cookie: cookieHeader, 'X-Kuota-Client': 'studio' }
      });
      assert.equal(storeByCookie.status, 200);

      // POST /auth/token/refresh rota usando la cookie kuota_st_rt sin body
      const refRes = await fetch(`${origin}/api/v1/auth/token/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'X-Kuota-Client': 'studio' },
        body: '{}'
      });
      assert.equal(refRes.status, 200);
      const rotatedCookies = refRes.headers.getSetCookie ? refRes.headers.getSetCookie() : [];
      assert.ok(rotatedCookies.some((c) => c.startsWith('kuota_st_tok=')));
      const nextCookieHeader = rotatedCookies.map((c) => c.split(';')[0]).join('; ');

      // Logout limpia cookies HttpOnly
      const outRes = await fetch(`${origin}/api/v1/auth/sessions/studio-logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: nextCookieHeader, 'X-Kuota-Client': 'studio' },
        body: '{}'
      });
      assert.equal(outRes.status, 204);
      const cleared = outRes.headers.getSetCookie ? outRes.headers.getSetCookie() : [];
      assert.ok(cleared.some((c) => c.startsWith('kuota_st_tok=') && c.includes('Max-Age=0')));
    } finally {
      if (prevRequireToken === undefined) delete process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
      else process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = prevRequireToken;
    }

    // 2. Carga masiva transaccional de productos (POST /store/me/products/bulk) + upsert por SKU
    const bulk1 = await call(
      'POST',
      '/store/me/products/bulk',
      {
        upsert: true,
        items: [
          { name: 'Polera Algodón V56', price_soles: 79.9, stock: 12, category: 'Ropa', sku: 'V56-POL-01' },
          { name: 'Gorra Urbana V56', price_soles: 35.0, stock: 25, category: 'Accesorios', sku: 'V56-GOR-02' }
        ]
      },
      merchantA.headers
    );
    assert.equal(bulk1.status, 201);
    assert.equal(bulk1.body.created, 2);
    assert.equal(bulk1.body.updated, 0);

    const bulk2 = await call(
      'POST',
      '/store/me/products/bulk',
      {
        upsert: true,
        items: [{ name: 'Polera Algodón V56 Pro', price_soles: 85.0, stock: 18, category: 'Ropa', sku: 'V56-POL-01' }]
      },
      merchantA.headers
    );
    assert.equal(bulk2.status, 201);
    assert.equal(bulk2.body.created, 0);
    assert.equal(bulk2.body.updated, 1);

    // 3. Inventario masivo (PUT /store/me/inventory/bulk)
    const catAfterBulk = await call('GET', '/store/me/products', undefined, merchantA.headers);
    const gorra = (catAfterBulk.body.items as any[]).find((p) => p.sku === 'V56-GOR-02');
    assert.ok(gorra);
    const invBulk = await call(
      'PUT',
      '/store/me/inventory/bulk',
      { updates: [{ product_id: gorra.product_id, stock: 42 }] },
      merchantA.headers
    );
    assert.equal(invBulk.status, 200);
    assert.equal(invBulk.body.updated, 1);

    // 4. Paginación de pedidos (GET /store/me/orders) y analítica por rango (GET /store/me/analytics)
    const pagedOrders = await call('GET', '/store/me/orders?limit=2&offset=0', undefined, merchantA.headers);
    assert.equal(pagedOrders.status, 200);
    assert.equal(typeof pagedOrders.body.total, 'number');
    assert.equal(typeof pagedOrders.body.has_more, 'boolean');
    assert.equal(pagedOrders.body.limit, 2);

    const analytics = await call('GET', '/store/me/analytics?days=30', undefined, merchantA.headers);
    assert.equal(analytics.status, 200);
    assert.equal(analytics.body.days, 30);
    assert.equal(Array.isArray(analytics.body.series), true);
    assert.equal(analytics.body.series.length, 30);

    // 5. Secciones personalizadas (custom_sections) sanitizadas y reflejadas en /t/:slug
    const secSave = await call(
      'PUT',
      '/store/me',
      {
        custom_sections: [
          {
            id: 'sec_faq_1',
            kind: 'FAQ',
            title: 'Preguntas frecuentes v56',
            body: 'Resolvemos tus dudas',
            items: [{ title: '¿Emiten boleta?', text: 'Sí, automáticamente con SUNAT.' }]
          }
        ]
      },
      merchantA.headers
    );
    assert.equal(secSave.status, 200);
    assert.equal(secSave.body.store.custom_sections.length, 1);
    const sfHtml = await (await fetch(`${origin}/t/${storeSlug}`)).text();
    assert.ok(sfHtml.includes('Preguntas frecuentes v56'));

    // 6. Media ETag 304 + limpieza automática al eliminar producto
    const pngHdr = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imgB64 = Buffer.concat([pngHdr, Buffer.alloc(64, 0x33)]).toString('base64');
    const upMedia = await call('POST', '/store/me/media', { image_base64: `data:image/png;base64,${imgB64}` }, merchantA.headers);
    assert.equal(upMedia.status, 201);
    const mRes1 = await fetch(String(upMedia.body.media_url));
    assert.equal(mRes1.status, 200);
    const mEtag = String(mRes1.headers.get('etag') || '');
    assert.ok(mEtag.length > 4);
    const mRes304 = await fetch(String(upMedia.body.media_url), { headers: { 'If-None-Match': mEtag } });
    assert.equal(mRes304.status, 304);

    // 7. Health deep expone media_storage y Studio modular expone todas las nuevas capacidades
    const deep = await call('GET', '/health/deep');
    assert.equal(deep.status, 200);
    assert.ok(['s3', 'postgres'].includes(deep.body.checks.media_storage.provider));

    const studioBundle = await (await fetch(`${origin}/studio/assets/studio.js`)).text();
    assert.ok(studioBundle.includes('/store/me/products/bulk'));
    assert.ok(studioBundle.includes('/store/me/inventory/bulk'));
    assert.ok(studioBundle.includes('/store/me/analytics'));
    assert.ok(studioBundle.includes('openRucVerificationModal'));
    assert.ok(studioBundle.includes('createPayLinkForm'));
    assert.ok(studioBundle.includes('btnSuggestDesc'));
    assert.ok(studioBundle.includes('btnAddCustomSection'));
    assert.ok(studioBundle.includes('btnMenuToggle'));
    assert.ok(!studioBundle.includes('sessionStorage'));
  });

  test('v5.6 · Agente WhatsApp inteligente con personalización automática, memoria multi-turno, cotizador, ofertas, seguimiento y anti-sobreventa', async () => {
    // 0. Corrección crítica de extractQuantity: no confundir tallas, precios ni horarios con cantidades
    assert.equal(extractQuantity('¿Tienes zapatillas talla 38 a las 5 pm por S/ 80?'), 1);
    assert.equal(extractQuantity('Quiero algo de menos de 50 soles'), 1);
    assert.equal(extractQuantity('Dame 3 polos talla 40 por favor'), 3);
    assert.equal(extractQuantity('Necesito media docena'), 6);

    // 1. Configurar anuncio, política de cambios y producto con variantes + precio tachado (oferta) + stock limitado (4)
    const updStore = await call(
      'PUT',
      '/store/me',
      {
        tagline: 'Moda peruana premium con despacho hoy',
        announcement_enabled: true,
        announcement_bar: 'Envío gratis en compras mayores a S/ 150',
        return_window_days: 15,
        return_policy_text: 'Cambios sin costo hasta 15 días con boleta Kuota.'
      },
      merchantA.headers
    );
    assert.equal(updStore.status, 200);

    const createJacket = await call(
      'POST',
      '/store/me/products',
      {
        name: 'Casaca Bomber Lima',
        price_cents: 8900,
        compare_at_price_cents: 12900,
        description: 'Casaca bomber impermeable con forro térmico',
        category: 'Ropa y moda',
        tags: ['chompa', 'abrigo', 'invierno'],
        variants: [
          { name: 'Talla', options: ['S', 'M', 'L'] },
          { name: 'Color', options: ['Negro', 'Verde'] }
        ],
        stock: 4,
        status: 'PUBLISHED',
        visible: true
      },
      merchantA.headers
    );
    assert.equal(createJacket.status, 201);

    // Helper directo del motor entrante (misma lógica WhatsApp/OpenWA sin agotar el rate-limit compartido de pruebas)
    const simWa = (customerName: string, customerPhone: string, text: string) =>
      processIncomingWhatsAppMessage(
        {
          businessPhone: '987111222',
          merchantIdHint: merchantA.id,
          customerPhone,
          customerName,
          text
        },
        origin
      );

    // 2. Consulta de ofertas -> detecta precio tachado (% descuento) y anuncio vigente automáticamente
    const offersRes = await simWa('Valeria Smart', '977881122', 'Hola, qué ofertas o promociones tienen hoy?');
    assert.ok(String(offersRes.reply).includes('Casaca Bomber Lima'));
    assert.ok(String(offersRes.reply).includes('Envío gratis'));

    // 3. Consulta de política de cambios y devoluciones -> lee los 15 días reales configurados del comercio
    const retRes = await simWa('Valeria Smart', '977881122', 'Hacen cambios o devoluciones si no me queda?');
    assert.ok(String(retRes.reply).includes('15 días'));

    // 4. Turno 1 sobre producto (variantes) -> Turno 2 cotizador con memoria conversacional -> Turno 3 anti-sobreventa -> Turno 4 pedido con memoria y variante!
    const prodAsk = await simWa('Diego Memoria', '977881133', 'Tienen la Casaca Bomber Lima? Qué tallas hay?');
    assert.ok(String(prodAsk.reply).includes('S, M, L'));

    // Turno 2: NO repite el nombre del producto; pregunta cotización de 2 unidades con envío -> memoria lo resuelve y suma!
    const quoteAsk = await simWa('Diego Memoria', '977881133', 'Cuánto salen 2 con delivery?');
    assert.ok(String(quoteAsk.reply).includes('Casaca Bomber Lima'));
    assert.ok(String(quoteAsk.reply).includes('178.00'));

    // Turno 3: Guardia anti-sobreventa -> pedir 10 cuando solo quedan 4 NO debe crear pedido ni sobrevender
    const oversellAsk = await simWa('Diego Memoria', '977881133', 'Quiero 10 unidades ahora mismo');
    assert.equal(oversellAsk.store_order_id, null);
    assert.ok(String(oversellAsk.reply).includes('4'));

    // Turno 4: Confirmar compra usando solo memoria + variante ("Quiero 2 en talla M negro") -> crea pedido real con stock reservado!
    const orderFromMem = await simWa('Diego Memoria', '977881133', 'Entonces quiero 2 en talla M negro');
    const createdOrderId = String(orderFromMem.store_order_id || '');
    assert.ok(createdOrderId.startsWith('ord_'), `Expected order created from history memory, got: ${JSON.stringify(orderFromMem)}`);
    assert.ok(String(orderFromMem.reply).includes('2x Casaca Bomber Lima'));
    assert.ok(String(orderFromMem.reply).includes('Talla: M'));

    // Turno 5: Seguimiento real de pedido ("¿Cómo va mi pedido?") -> responde con el ID real, estado y código 360 Pay!
    const trackAsk = await simWa('Diego Memoria', '977881133', '¿Cómo va mi pedido?');
    assert.ok(String(trackAsk.reply).includes(createdOrderId));
    assert.ok(String(trackAsk.reply).includes('Pendiente de pago'));
  });

  test('v5.8 · Planes Freemium/Basic/Pro, promo Early Adopter, límite 3/día, Multi-POS (pos_label), Sandbox embebible y Studio simplificado', async () => {
    const merchantFree = await createMerchant({
      dni: '48192058',
      phone: '988580123',
      fullName: 'Lucía Vargas Freemium',
      businessName: 'Bodega Lucía v58',
      deviceId: 'dev_v58_freemium_01',
      pin: PIN
    });

    // Registrar RUC 10 válido para habilitar ventas KuotaPay
    const addRuc = await call('POST', '/merchants/me/ruc', { ruc: validRuc10ForDni('48192058') }, merchantFree.headers);
    assert.equal(addRuc.status, 200);
    assert.equal(addRuc.body.ruc_verified, true);

    // 1. Verificar catálogo de 3 planes + promo Early Adopter
    const planInit = await call('GET', '/merchants/me/plan', undefined, merchantFree.headers);
    assert.equal(planInit.status, 200);
    const planById = Object.fromEntries((planInit.body.plans as Json[]).map((p) => [p.id, p]));
    assert.ok(planById.FREEMIUM);
    assert.ok(planById.BASIC);
    assert.ok(planById.PRO);
    assert.equal(planById.FREEMIUM.max_daily_sales, 3);
    assert.equal(planById.FREEMIUM.price_cents, 0);
    assert.equal(planById.PRO.multi_pos_qr, true);
    assert.equal(typeof planInit.body.early_adopter_promo?.active, 'boolean');

    // 2. Activar ventas en plan FREEMIUM y abrir sesión Bearer para cobros
    const actFree = await call('POST', '/merchants/me/sales/activate', { plan: 'FREEMIUM' }, merchantFree.headers);
    assert.equal(actFree.status, 200);
    assert.equal(actFree.body.current, 'FREEMIUM');

    await db.prepare('UPDATE merchant_profiles SET identity_level = 1 WHERE id = ?').run(merchantFree.id);
    const sessFree = await call(
      'POST',
      '/auth/sessions',
      { pin: PIN, phone: '988580123', device_id: 'dev_v58_freemium_01' },
      merchantFree.headers
    );
    assert.equal(sessFree.status, 201);
    const bearerFree: Record<string, string> = {
      ...merchantFree.headers,
      'X-Merchant-Token': sessFree.body.identity_token,
      Authorization: `Bearer ${sessFree.body.access_token}`
    };

    for (let i = 1; i <= 3; i++) {
      const okLink = await call(
        'POST',
        '/payment-links',
        { amount_cents: 2500 + i * 100, concept: `Venta Free #${i}`, pos_label: 'Caja Principal' },
        { ...bearerFree, 'Idempotency-Key': `idem-v58-free-000${i}` }
      );
      assert.equal(okLink.status, 201, `Link #${i} debería crearse en FREEMIUM: ${JSON.stringify(okLink.body)}`);
      assert.equal(okLink.body.pos_label, 'Caja Principal');
    }

    const fourthBlocked = await call(
      'POST',
      '/payment-links',
      { amount_cents: 3000, concept: 'Venta Free #4 bloqueada' },
      { ...bearerFree, 'Idempotency-Key': 'idem-v58-free-0004' }
    );
    assert.equal(fourthBlocked.status, 422);
    assert.equal(fourthBlocked.body.error?.code, 'PLAN_DAILY_LIMIT');

    // 3. Upgrade a PRO -> desbloquea 4to cobro y soporta múltiples puntos POS (pos_label) + agregado GET /payment-links/pos-points
    const upPro = await call('POST', '/merchants/me/plan', { plan: 'PRO' }, bearerFree);
    assert.equal(upPro.status, 200);
    assert.equal(upPro.body.current, 'PRO');

    const branchLink = await call(
      'POST',
      '/payment-links',
      { amount_cents: 8500, concept: 'Venta Miraflores', pos_label: 'Sede Miraflores' },
      { ...bearerFree, 'Idempotency-Key': 'idem-v58-pro-0001' }
    );
    assert.equal(branchLink.status, 201);
    assert.equal(branchLink.body.pos_label, 'Sede Miraflores');

    const posPoints = await call('GET', '/payment-links/pos-points', undefined, bearerFree);
    assert.equal(posPoints.status, 200);
    const labels = (posPoints.body.points as Json[]).map((p) => p.pos_label);
    assert.ok(labels.includes('Caja Principal'));
    assert.ok(labels.includes('Sede Miraflores'));

    // 4. Sandbox interactivo embebible (/agentic/sandbox) con CSP frame-ancestors * y sin X-Frame-Options
    const sandboxRes = await fetch(`${origin}/agentic/sandbox`);
    assert.equal(sandboxRes.status, 200);
    assert.equal(sandboxRes.headers.get('x-frame-options'), null);
    assert.ok((sandboxRes.headers.get('content-security-policy') || '').includes('frame-ancestors *'));
    const sandboxHtml = await sandboxRes.text();
    assert.ok(sandboxHtml.includes('Freemium'));
    assert.ok(sandboxHtml.includes('Basic'));
    assert.ok(sandboxHtml.includes('Pro'));
    assert.ok(sandboxHtml.includes('Early Adopter'));

    // 5. Kuota Studio expone modo simplificado y enlace directo al Sandbox
    const studioBundle = await (await fetch(`${origin}/studio/assets/studio.js`)).text();
    assert.ok(studioBundle.includes('btnToggleSimpleMode'));
    assert.ok(studioBundle.includes('/agentic/sandbox'));
    assert.ok(studioBundle.includes('kuota.studio.simple_mode'));
  });

  test('v5.9 Fase 1 Agentic Commerce: límites obligatorios hard-gate, idempotencia 360 Pay, red de comercios y activación Comercio->Comprador', async () => {
    const f1Pin = '591482';
    const f1Dni = '75901112';
    // 1. Crear un comercio formal con tienda publicada y 2 productos para la Red de Comercios
    const f1Merchant = await createMerchant({
      dni: f1Dni,
      phone: '977590111',
      fullName: 'CARLOS FASE UNO',
      businessName: 'Bodega Fase 1 Gamarra',
      deviceId: 'dev_v59_merchant_f1',
      pin: PIN
    });
    const formF1 = await call(
      'POST',
      '/merchants/me/formalize',
      {
        ruc: validRuc10ForDni(f1Dni),
        fiscal_address: 'Jr. Gamarra 590, La Victoria',
        bank: 'BCP',
        account_type: 'Ahorros Soles',
        cci: '00219100999888777666',
        pin: PIN
      },
      f1Merchant.headers
    );
    assert.equal(formF1.status, 200);

    const f1Prod1 = await call(
      'POST',
      '/merchants/me/products',
      { name: 'Polo Pima Blanco', price_cents: 4500 },
      f1Merchant.headers
    );
    assert.equal(f1Prod1.status, 201);
    const f1Prod1Id = String(f1Prod1.body.id);

    const f1Prod2 = await call(
      'POST',
      '/merchants/me/products',
      { name: 'Casaca Cuero Premium', price_cents: 22_000 },
      f1Merchant.headers
    );
    assert.equal(f1Prod2.status, 201);
    const f1Prod2Id = String(f1Prod2.body.id);

    const f1StoreRes = await call(
      'PUT',
      '/store/me',
      {
        slug: 'bodega-fase1-gamarra',
        title: 'Bodega Fase 1 Gamarra',
        tagline: 'Polos y casacas al por mayor',
        active: true,
        status: 'LIVE',
        accept_ai_agents: true,
        agents_mode: 'ALL',
        agent_max_order_cents: 50_000
      },
      f1Merchant.headers
    );
    assert.equal(f1StoreRes.status, 200);
    const f1Slug = String(f1StoreRes.body.store.slug);

    // 2. Registrar comprador SIN presupuesto -> hard-gate 412 BUYER_LIMITS_REQUIRED activo
    const regNoLim = await call('POST', '/buyer/register', {
      phone: '977590222',
      full_name: 'Mateo Comprador F1',
      pin: f1Pin
    });
    assert.equal(regNoLim.status, 201);
    assert.equal(regNoLim.body.buyer.budget.limits_configured, false);
    const f1BuyerHeaders: Record<string, string> = {
      'X-Buyer-Id': regNoLim.body.buyer_id,
      'X-Buyer-Token': regNoLim.body.buyer_token
    };

    const blockedMsg = await call('POST', '/buyer/agent/messages', { body: 'Busco polo pima' }, f1BuyerHeaders);
    assert.equal(blockedMsg.status, 412);
    assert.equal(blockedMsg.body.error?.code, 'BUYER_LIMITS_REQUIRED');

    const blockedConn = await call('POST', '/buyer/mcp-connectors', { client_name: 'Claude', pin: f1Pin }, f1BuyerHeaders);
    assert.equal(blockedConn.status, 412);
    assert.equal(blockedConn.body.error?.code, 'BUYER_LIMITS_REQUIRED');

    const blockedMand = await call(
      'POST',
      '/buyer/mandates',
      { label: 'Mi agente', max_per_order_cents: 10_000, monthly_limit_cents: 30_000, pin: f1Pin },
      f1BuyerHeaders
    );
    assert.equal(blockedMand.status, 412);
    assert.equal(blockedMand.body.error?.code, 'BUYER_LIMITS_REQUIRED');

    // 3. Configurar límites obligatorios (máx S/ 150 por compra, S/ 200 por día, S/ 400 al mes) -> desbloquea todo
    const setBudget = await call(
      'PUT',
      '/buyer/budget',
      { monthly_cents: 40_000, per_order_max_cents: 15_000, daily_cents: 20_000, pin: f1Pin },
      f1BuyerHeaders
    );
    assert.equal(setBudget.status, 200);
    assert.equal(setBudget.body.limits_configured, true);
    assert.equal(setBudget.body.daily_cents, 20_000);
    assert.equal(setBudget.body.per_order_max_cents, 15_000);

    // 4. Explorar Red de Comercios Kuota Commerce desde la app del comprador
    const netRes = await call('GET', '/buyer/network/stores?q=Bodega%20Fase%201', undefined, f1BuyerHeaders);
    assert.equal(netRes.status, 200);
    const foundStore = (netRes.body.stores as Json[]).find((s) => s.slug === f1Slug);
    assert.ok(foundStore, 'La tienda publicada debe aparecer en /buyer/network/stores');
    assert.equal(foundStore.pay360_ready, true);
    assert.ok(Array.isArray(foundStore.featured_products) && foundStore.featured_products.length >= 2);
    assert.ok(Array.isArray(netRes.body.categories));

    // 5. Crear conector BYO-Agent MCP + Mandato AP2 por defecto (debe ser PAY360_COUPON sin recarga de saldo)
    const f1Conn = await call('POST', '/buyer/mcp-connectors', { client_name: 'Claude Desktop F1', pin: f1Pin }, f1BuyerHeaders);
    assert.equal(f1Conn.status, 201);
    const f1McpHeaders = { Authorization: `Bearer ${f1Conn.body.token}` };

    const f1Mand = await call(
      'POST',
      '/buyer/mandates',
      { label: 'Mandato 360 Pay F1', connector_id: f1Conn.body.connector.id, max_per_order_cents: 15_000, monthly_limit_cents: 40_000, pin: f1Pin },
      f1BuyerHeaders
    );
    assert.equal(f1Mand.status, 201);
    assert.equal(f1Mand.body.mandate.payment_rail, 'PAY360_COUPON');

    // 6. Guardrail por compra en MCP: create_checkout y update_checkout sobre tope S/ 150 deben fallar
    const overOrderRes = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 901,
        method: 'tools/call',
        params: {
          name: 'create_checkout',
          arguments: { slug: f1Slug, items: [{ product_id: f1Prod2Id, qty: 1 }], delivery_type: 'PICKUP' }
        }
      },
      f1McpHeaders
    );
    assert.equal(overOrderRes.status, 200);
    assert.equal(overOrderRes.body.result.isError, true);
    assert.equal(overOrderRes.body.result.structuredContent?.error?.code, 'BUYER_PER_ORDER_LIMIT_EXCEEDED');

    // Crear checkout pequeño (1 polo = S/ 45) y luego intentar inflar cantidad a 4 (= S/ 180 > S/ 150) vía update_checkout
    const smallChk = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 9011,
        method: 'tools/call',
        params: {
          name: 'create_checkout',
          arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 1 }], delivery_type: 'PICKUP' }
        }
      },
      f1McpHeaders
    );
    assert.equal(smallChk.body.result.isError, false);
    const smallChkId = String(smallChk.body.result.structuredContent.checkout_id);

    const inflatedUpd = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 9012,
        method: 'tools/call',
        params: {
          name: 'update_checkout',
          arguments: { checkout_id: smallChkId, items: [{ product_id: f1Prod1Id, qty: 4 }] }
        }
      },
      f1McpHeaders
    );
    assert.equal(inflatedUpd.status, 200);
    assert.equal(inflatedUpd.body.result.isError, true);
    assert.equal(inflatedUpd.body.result.structuredContent?.error?.code, 'BUYER_PER_ORDER_LIMIT_EXCEEDED');

    // 7. Orden 360 Pay válida vía MCP + deduplicación idempotente automática (anti-loop IA en 5 min) + sin doble conteo en mandato AP2
    const ord1 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 902,
        method: 'tools/call',
        params: {
          name: 'order.create',
          arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 1 }], delivery_type: 'PICKUP', idempotency_key: 'ai-retry-key-1' }
        }
      },
      f1McpHeaders
    );
    assert.equal(ord1.status, 200);
    assert.equal(ord1.body.result.isError, false);
    const createdOrd1 = ord1.body.result.structuredContent.order;
    assert.equal(createdOrd1.status, 'PENDING_PAYMENT');
    assert.ok(createdOrd1.payment?.payment_code || ord1.body.result.structuredContent.payment?.payment_code);
    const ord1PayCode = createdOrd1.payment?.payment_code || ord1.body.result.structuredContent.payment?.payment_code;

    const ord1Retry = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 903,
        method: 'tools/call',
        params: {
          name: 'order.create',
          arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 1 }], delivery_type: 'PICKUP', idempotency_key: 'ai-retry-key-1' }
        }
      },
      f1McpHeaders
    );
    assert.equal(ord1Retry.status, 200);
    assert.equal(ord1Retry.body.result.isError, false);
    assert.equal(ord1Retry.body.result.structuredContent.idempotent_replayed, true);
    assert.equal(ord1Retry.body.result.structuredContent.order.id, createdOrd1.id);
    const ord1RetryPayCode =
      ord1Retry.body.result.structuredContent.order.payment?.payment_code || ord1Retry.body.result.structuredContent.payment?.payment_code;
    assert.equal(ord1RetryPayCode, ord1PayCode);

    // Completar smallChk (misma intención 1x Polo PICKUP) con mandato AP2 PAY360_COUPON debe rejugar idempotente SIN consumir spent_this_month_cents del mandato
    const replayViaMandate = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 9031,
        method: 'tools/call',
        params: { name: 'complete_checkout', arguments: { checkout_id: smallChkId, mandate_id: f1Mand.body.mandate.id } }
      },
      f1McpHeaders
    );
    assert.equal(replayViaMandate.status, 200);
    assert.equal(replayViaMandate.body.result.isError, false);
    assert.equal(replayViaMandate.body.result.structuredContent.idempotent_replayed, true);
    assert.equal(replayViaMandate.body.result.structuredContent.order.id, createdOrd1.id);

    const mandatesCheck = await call('GET', '/buyer/mandates', undefined, f1BuyerHeaders);
    const mF1AfterReplay = (mandatesCheck.body.items as Json[]).find((x) => x.id === f1Mand.body.mandate.id);
    assert.equal(Number(mF1AfterReplay.spent_this_month_cents), 0, 'Replay idempotente no debe mutar spent_this_month_cents del mandato');

    // Verificar que la orden pendiente descuenta del cupo mensual/diario y cuenta como 1/3 pendientes
    const budgetAfterOrd1 = await call('GET', '/buyer/budget', undefined, f1BuyerHeaders);
    assert.equal(budgetAfterOrd1.status, 200);
    assert.equal(budgetAfterOrd1.body.pending_orders_count, 1);
    assert.equal(budgetAfterOrd1.body.pending_orders_cents, 4500);
    assert.equal(budgetAfterOrd1.body.remaining_today_cents, 15_500);

    // 7b. Tope de 3 órdenes pendientes simultáneas (4ta orden bloqueada con 429 BUYER_TOO_MANY_PENDING_ORDERS)
    const ord2 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 904,
        method: 'tools/call',
        params: { name: 'order.create', arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 2 }], delivery_type: 'PICKUP' } }
      },
      f1McpHeaders
    );
    assert.equal(ord2.body.result.isError, false);
    const ord3 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 905,
        method: 'tools/call',
        params: { name: 'order.create', arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 1 }], delivery_type: 'LOCAL', delivery_district: 'Miraflores' } }
      },
      f1McpHeaders
    );
    assert.equal(ord3.body.result.isError, false);
    // Ampliar tope diario para aislar el guardrail de 3 órdenes pendientes simultáneas
    const bumpDaily = await call(
      'PUT',
      '/buyer/budget',
      { monthly_cents: 50_000, per_order_max_cents: 15_000, daily_cents: 40_000, pin: f1Pin },
      f1BuyerHeaders
    );
    assert.equal(bumpDaily.status, 200);
    const ord4Blocked = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 906,
        method: 'tools/call',
        params: { name: 'order.create', arguments: { slug: f1Slug, items: [{ product_id: f1Prod1Id, qty: 1 }], delivery_type: 'LOCAL', delivery_district: 'Surco' } }
      },
      f1McpHeaders
    );
    assert.equal(ord4Blocked.status, 200);
    assert.equal(ord4Blocked.body.result.isError, true);
    assert.equal(ord4Blocked.body.result.structuredContent?.error?.code, 'BUYER_TOO_MANY_PENDING_ORDERS');

    // 8. Activación 1-toque Comercio -> Comprador (sin headers debe fallar 401; con comercio autenticado crea comprador reutilizando celular y PIN)
    const noAuthAct = await call('POST', '/buyer/activate-from-merchant', {});
    assert.equal(noAuthAct.status, 401);

    const act1 = await call('POST', '/buyer/activate-from-merchant', { device_id: 'dev_v59_merchant_f1' }, f1Merchant.headers);
    assert.equal(act1.status, 201);
    assert.equal(act1.body.created, true);
    assert.equal(act1.body.buyer.phone, '+51977590111');
    assert.equal(act1.body.buyer.budget.limits_configured, false);

    // Segunda llamada reutiliza el mismo perfil comprador (created: false)
    const act2 = await call('POST', '/buyer/activate-from-merchant', { device_id: 'dev_v59_merchant_f1' }, f1Merchant.headers);
    assert.equal(act2.status, 200);
    assert.equal(act2.body.created, false);
    assert.equal(act2.body.buyer_id, act1.body.buyer_id);

    // Login directo de comprador funciona con el MISMO celular y PIN del comercio (sin repetir OTP)
    const buyerLoginSamePin = await call('POST', '/buyer/login', {
      phone: '977590111',
      pin: PIN,
      device_id: 'dev_v59_merchant_f1'
    });
    assert.ok([200, 201].includes(buyerLoginSamePin.status));
    assert.equal(buyerLoginSamePin.body.buyer_id, act1.body.buyer_id);
    assert.ok(buyerLoginSamePin.body.buyer_token);
  });

  test('v5.16 · Tienda Agentic #1 en Mis Productos, Escáner Cámara IA (ai-scan + ai-confirm + foto alojada), Cobrar sin PIN (sessions/from-device) y Catálogo In-App Comercios Comprador', async () => {
    // 1. Tienda Agentic Commerce aparece #1 de primero en Mis productos
    const prodsRes = await call('GET', '/merchants/me/v2/products', undefined, merchantA.headers);
    assert.equal(prodsRes.status, 200);
    assert.equal(prodsRes.body.products[0]?.code, 'AGENTIC_STORE');

    // 2. Apertura silenciosa de sesión de cobros desde dispositivo autenticado (sin pedir PIN)
    const noAuthFromDev = await call('POST', '/auth/sessions/from-device', {});
    assert.equal(noAuthFromDev.status, 401);

    const silentPos = await call('POST', '/auth/sessions/from-device', {}, merchantA.headers);
    assert.equal(silentPos.status, 200);
    assert.ok(silentPos.body.access_token);
    assert.equal(silentPos.body.token_type, 'Bearer');

    // Con ese access_token silencioso se puede consultar cobros POS sin pedir PIN
    const posOv = await call('GET', '/payment-links/overview', undefined, {
      ...merchantA.headers,
      Authorization: `Bearer ${silentPos.body.access_token}`
    });
    assert.equal(posOv.status, 200);

    // 3. Escáner de cámara con Visión IA Multimodal (PNG válido real >= 32 bytes)
    const samplePngB64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const scan1 = await call(
      'POST',
      '/store/me/products/ai-scan',
      { image_base64: samplePngB64, hint: 'Polera Algodón Pima Azul.png' },
      merchantA.headers
    );
    assert.equal(scan1.status, 200);
    assert.ok(scan1.body.scan?.name);
    assert.ok(scan1.body.scan?.suggested_price_cents > 0);
    assert.equal(scan1.body.scan?.image_meta?.mime_type, 'image/png');

    // Confirmar producto reconocido -> aloja foto real + agrega a Mi catálogo + store_products
    const conf1 = await call(
      'POST',
      '/store/me/products/ai-confirm',
      {
        name: 'Polera Algodón Pima Azul IA',
        price_cents: 8900,
        category: 'Ropa y moda',
        description: 'Polera oversize reconocida con cámara IA lista para 360 Pay.',
        stock: 15,
        sku: scan1.body.scan.sku,
        tags: ['polera', 'pima', 'azul'],
        image_base64: samplePngB64
      },
      merchantA.headers
    );
    assert.equal(conf1.status, 201);
    assert.equal(conf1.body.updated_existing, false);
    assert.ok(String(conf1.body.media_url).includes('/api/v1/public/product-media/'));
    assert.equal(conf1.body.product?.name, 'Polera Algodón Pima Azul IA');
    assert.equal(conf1.body.product?.price_cents, 8900);

    // Re-escaneo del mismo producto detecta coincidencia duplicada en el catálogo
    const scanDup = await call(
      'POST',
      '/store/me/products/ai-scan',
      { image_base64: samplePngB64, hint: 'Polera Algodón Pima Azul IA' },
      merchantA.headers
    );
    assert.equal(scanDup.status, 200);
    if (!process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY) {
      assert.equal(scanDup.body.scan?.duplicate_match?.name, 'Polera Algodón Pima Azul IA');
    }

    // 4. Red de Comercios del Comprador: búsqueda por producto escaneado + detalle completo in-app sin objetos rotos
    const netSearch = await call('GET', '/buyer/network/stores?q=Polera%20Pima', undefined, buyerHeaders);
    assert.equal(netSearch.status, 200);
    const foundStore = (netSearch.body.stores as any[]).find((s) => s.slug === storeSlug);
    assert.ok(foundStore, 'La búsqueda en Comercios debe encontrar la tienda por el producto escaneado con IA');
    assert.equal(foundStore.featured_products[0]?.name, 'Polera Algodón Pima Azul IA');
    assert.ok(foundStore.featured_products[0]?.photo_url);

    const storeDet = await call('GET', `/buyer/network/stores/${encodeURIComponent(storeSlug)}`, undefined, buyerHeaders);
    assert.equal(storeDet.status, 200);
    assert.equal(storeDet.body.store.slug, storeSlug);
    assert.ok((storeDet.body.products as any[]).some((p) => p.name === 'Polera Algodón Pima Azul IA'));
  });

  test('v5.17 · Kuota Lens AI (thought-safe Gemini JSON + box_2d + EAN) + Agente Conversacional Comprador + Subida de Audio de Voz Multimodal (>128KB)', async () => {
    // 1. Parser anti-thought de Gemini 2.5 Flash y sanitización espacial box_2d
    const simulatedGemini25Payload = {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: 'Let me examine the bottle label carefully: it says Inca Kola Sin Azucar 500 ml...' },
              {
                text: '```json\n{"recognized":true,"name":"Gaseosa Inca Kola Sin Azúcar 500 ml","brand":"Inca Kola","box_2d":[110,220,890,780]}\n```'
              }
            ]
          }
        }
      ]
    };
    const extracted = extractFirstJsonObject(extractGeminiResponseText(simulatedGemini25Payload));
    assert.equal(extracted?.name, 'Gaseosa Inca Kola Sin Azúcar 500 ml');
    assert.deepEqual(sanitizeBox2D(extracted?.box_2d), [110, 220, 890, 780]);

    // 2. Escáner Lens con código EAN detectado en vivo + coordenadas box_2d y detected_objects
    const samplePngB64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const lensScan = await call(
      'POST',
      '/store/me/products/ai-scan',
      {
        image_base64: samplePngB64,
        hint: 'Leche Evaporada Gloria Azul 390g',
        detected_barcode: '7751271000017'
      },
      merchantA.headers
    );
    assert.equal(lensScan.status, 200);
    assert.equal(lensScan.body.scan?.barcode, '7751271000017');
    assert.ok(Array.isArray(lensScan.body.scan?.box_2d) && lensScan.body.scan.box_2d.length === 4);
    assert.ok(Array.isArray(lensScan.body.scan?.detected_objects) && lensScan.body.scan.detected_objects.length >= 1);

    // 3. Agente Conversacional del Comprador: saludos, consulta de tiendas, presupuesto y pedido real
    const greetChat = await call(
      'POST',
      '/buyer/agent/messages',
      { body: 'Hola, ¿qué tiendas hay disponibles?' },
      buyerHeaders
    );
    assert.equal(greetChat.status, 201);
    assert.equal(greetChat.body.intent, 'STORE_DISCOVERY');
    assert.ok(Array.isArray(greetChat.body.suggested_replies) && greetChat.body.suggested_replies.length >= 2);
    assert.ok(!String(greetChat.body.reply).includes('No encontré productos disponibles que coincidan exactamente'));

    const budgetChat = await call(
      'POST',
      '/buyer/agent/messages',
      { body: '¿Cuánto cupo me queda este mes?' },
      buyerHeaders
    );
    assert.equal(budgetChat.status, 201);
    assert.equal(budgetChat.body.intent, 'BUDGET_INFO');

    // 4. Subida de Audio de Voz Multimodal (>128KB para verificar bypass de strictJson en /api/v1/buyer/agent/voice)
    const badAudio = await call(
      'POST',
      '/buyer/agent/voice',
      { audio_base64: Buffer.alloc(128, 0x21).toString('base64') },
      buyerHeaders
    );
    assert.equal(badAudio.status, 422);
    assert.equal(badAudio.body.error?.code, 'AUDIO_FORMAT_UNSUPPORTED');

    // Construir contenedor RIFF/WAVE PCM válido de ~150 KB
    const pcmBytes = Buffer.alloc(148_000, 0x00);
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + pcmBytes.length, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20); // PCM
    wavHeader.writeUInt16LE(1, 22); // Mono
    wavHeader.writeUInt32LE(16000, 24); // 16 kHz
    wavHeader.writeUInt32LE(32000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(pcmBytes.length, 40);
    const wavBuf = Buffer.concat([wavHeader, pcmBytes]);
    assert.equal(detectAudioMimeType(wavBuf), 'audio/wav');

    const voiceRes = await call(
      'POST',
      '/buyer/agent/voice',
      {
        audio_base64: `data:audio/wav;base64,${wavBuf.toString('base64')}`,
        mime_type: 'audio/wav',
        transcript_hint: 'Necesito una polera algodón pima azul'
      },
      buyerHeaders
    );
    assert.equal(voiceRes.status, 201);
    assert.equal(voiceRes.body.audio_mime_type, 'audio/wav');
    assert.ok(String(voiceRes.body.transcript).toLowerCase().includes('polera'));
    assert.ok(Array.isArray(voiceRes.body.proposals) && voiceRes.body.proposals.length >= 1);
  });

  test('v5.18 · Cumplimiento Legal RNPDP/Flujo Transfronterizo + Libro Reclamaciones CORS + Rocki Aviso IA + Flujo MCP Unificado con Botón de Pago Universal', async () => {
    // 1. Páginas legales públicas v2026.3, RNPDP, Flujo Transfronterizo y manifiesto JSON
    const privHtml = await fetch(`${origin}/legal/privacidad`);
    assert.equal(privHtml.status, 200);
    const privText = await privHtml.text();
    assert.ok(privText.includes('2026.3'));
    assert.ok(privText.includes('BD-KUOTA-01'));
    assert.ok(privText.includes('Transferencia Internacional de Datos') || privText.includes('Flujo Transfronterizo'));

    const termsHtml = await fetch(`${origin}/legal/terminos`);
    assert.equal(termsHtml.status, 200);
    assert.ok((await termsHtml.text()).includes('2026.3'));

    const crossHtml = await fetch(`${origin}/legal/transferencias-internacionales`);
    assert.equal(crossHtml.status, 200);
    assert.ok((await crossHtml.text()).includes('Vercel Inc.'));

    const rnpdpHtml = await fetch(`${origin}/legal/rnpdp`);
    assert.equal(rnpdpHtml.status, 200);
    assert.ok((await rnpdpHtml.text()).includes('BD-KUOTA-05'));

    const manifestRes = await call('GET', '/legal/compliance-manifest');
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.body.version, '2026.3');
    assert.equal(manifestRes.body.rnpdp_data_banks.length, 5);
    assert.ok(manifestRes.body.cross_border_processors.length >= 7);

    // 2. Registro de consentimiento auditable + Libro de Reclamaciones Virtual con CORS desde https://kuota.pro
    const cnsRes = await call('POST', '/legal/consents', {
      accepted: true,
      actor_type: 'VISITOR',
      phone: '944112233',
      cross_border_accepted: true,
      marketing_opt_in: false,
      source: 'TEST_V518'
    });
    assert.equal(cnsRes.status, 201);
    assert.equal(cnsRes.body.version, '2026.3');

    const compCorsRes = await fetch(`${origin}/api/v1/complaints`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://kuota.pro'
      },
      body: JSON.stringify({
        kind: 'RECLAMO',
        doc_type: 'DNI',
        doc_number: '46889911',
        full_name: 'Lucía Paredes Quispe',
        phone: '944112233',
        email: 'lucia@ejemplo.pe',
        address: 'Av. Arequipa 1420, Lince, Lima',
        good_type: 'SERVICIO',
        good_description: 'Consulta sobre liquidación 360 Pay en app Kuota',
        detail: 'Solicito detalle del estado de mi orden generada en modo comprador.',
        consumer_request: 'Confirmación del número de operación por correo electrónico.'
      })
    });
    assert.equal(compCorsRes.status, 201);
    assert.equal(compCorsRes.headers.get('access-control-allow-origin'), 'https://kuota.pro');
    const compJson = (await compCorsRes.json()) as Json;
    assert.ok(String(compJson.number || '').startsWith('HR-'));

    // 3. Rocki SIEMPRE avisa en el primer mensaje que el usuario habla con una IA (App Comprador + WhatsApp)
    const freshBuyerReg = await call('POST', '/buyer/register', {
      phone: '955889900',
      full_name: 'Valeria Mendoza',
      email: 'valeria.v518@kuota.pe',
      pin: '482915',
      whatsapp_authorized: true,
      marketing_opt_in: false,
      preferences: { categories: ['Ropa y moda'], brands_or_tastes: 'Algodón pima', restrictions: '', frequency: 'WEEKLY' },
      budget: { monthly_cents: 90_000, per_order_max_cents: 25_000, daily_cents: null }
    });
    assert.equal(freshBuyerReg.status, 201);
    const v518BuyerHeaders = {
      'X-Buyer-Id': String(freshBuyerReg.body.buyer_id),
      'X-Buyer-Token': String(freshBuyerReg.body.buyer_token)
    };

    const firstRockiTurn = await call(
      'POST',
      '/buyer/agent/messages',
      { body: '¿Qué opciones tienes hoy para mí?' },
      v518BuyerHeaders
    );
    assert.equal(firstRockiTurn.status, 201);
    assert.match(String(firstRockiTurn.body.reply), /inteligencia artificial|\bIA\b/i);
    assert.match(String(firstRockiTurn.body.reply), /rocki/i);

    // También en WhatsApp: el primer mensaje a un cliente nuevo lleva aviso explícito de Inteligencia Artificial (IA)
    const storesDir = await call('GET', '/ucp/stores');
    assert.equal(storesDir.status, 200);
    const activeStore = storesDir.body.stores[0];
    assert.ok(activeStore?.slug);
    const storeRow = (await db
      .prepare('SELECT merchant_id FROM merchant_stores WHERE slug = ? LIMIT 1')
      .get(activeStore.slug)) as { merchant_id: string };

    const waFirstMsg = await processIncomingWhatsAppMessage(
      {
        wamid: 'wamid.v518.first.1',
        businessPhone: '987111222',
        merchantIdHint: storeRow.merchant_id,
        customerPhone: '933774411',
        customerName: 'Diego Salas',
        text: 'Hola, qué productos venden y precios por favor'
      },
      origin
    );
    assert.match(String(waFirstMsg.reply || ''), /Inteligencia Artificial \(IA\)/i);

    // 4. Pedido directo en 1 toque desde Red de Comercios del Comprador -> Cupón + Hosted Checkout /pay/order/:id
    const storeCat = await call('GET', `/ucp/stores/${activeStore.slug}/catalog`);
    assert.equal(storeCat.status, 200);
    const targetProd = storeCat.body.products.find((p: Json) => Number(p.price_cents) <= 20_000) || storeCat.body.products[0];
    assert.ok(targetProd?.product_id);

    const directOrd = await call(
      'POST',
      '/buyer/orders/direct',
      {
        store_slug: activeStore.slug,
        items: [{ product_id: targetProd.product_id, qty: 1 }],
        delivery_type: 'PICKUP'
      },
      v518BuyerHeaders
    );
    assert.equal(directOrd.status, 201);
    assert.equal(Number(directOrd.body.order.shipping_cents || 0), 0);
    assert.ok(String(directOrd.body.checkout_url || '').includes(`/pay/order/${directOrd.body.order.id}`));

    // 4b. Checkout directo 2 pasos con delivery LOCAL + dirección + distrito + desglose exacto e idempotencia 5 min
    const directLocal = await call(
      'POST',
      '/buyer/orders/direct',
      {
        store_slug: activeStore.slug,
        items: [{ product_id: targetProd.product_id, qty: 1 }],
        delivery_type: 'LOCAL',
        delivery_address: 'Av. Larco 450, Dpto. 302',
        delivery_district: 'Miraflores'
      },
      v518BuyerHeaders
    );
    assert.equal(directLocal.status, 201);
    assert.equal(directLocal.body.order.delivery_type, 'LOCAL');
    assert.equal(directLocal.body.order.delivery_address, 'Av. Larco 450, Dpto. 302');
    assert.equal(directLocal.body.order.delivery_district, 'Miraflores');
    assert.equal(
      Number(directLocal.body.order.subtotal_cents) + Number(directLocal.body.order.shipping_cents),
      Number(directLocal.body.order.total_cents)
    );
    // Reintento inmediato devuelve la misma orden (idempotencia anti-doble cobro)
    const directLocalReplay = await call(
      'POST',
      '/buyer/orders/direct',
      {
        store_slug: activeStore.slug,
        items: [{ product_id: targetProd.product_id, qty: 1 }],
        delivery_type: 'LOCAL',
        delivery_address: 'Av. Larco 450, Dpto. 302',
        delivery_district: 'Miraflores'
      },
      v518BuyerHeaders
    );
    assert.equal(directLocalReplay.status, 200);
    assert.equal(directLocalReplay.body.idempotent_replayed, true);
    assert.equal(directLocalReplay.body.order.id, directLocal.body.order.id);
    // Cancelar ambas órdenes de prueba para dejar el tope libre para los pasos MCP siguientes
    await call('POST', `/buyer/orders/${directOrd.body.order.id}/cancel`, {}, v518BuyerHeaders);
    await call('POST', `/buyer/orders/${directLocal.body.order.id}/cancel`, {}, v518BuyerHeaders);

    // 5. Flujo MCP Unificado en 2 pasos (Claude / cualquier LLM): kuota_search_products -> kuota_confirm_order -> Botón de Pago Universal
    const mcpConn = await call('POST', '/buyer/mcp-connectors', { client_name: 'Claude Unified v5.18', pin: '482915' }, v518BuyerHeaders);
    assert.equal(mcpConn.status, 201);
    const mcpAuth = { Authorization: `Bearer ${mcpConn.body.token}` };

    // Leer recurso MCP App ui://kuota/checkout-card.html (SEP-1865)
    const mcpAppRead = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 5180, method: 'resources/read', params: { uri: 'ui://kuota/checkout-card.html' } },
      mcpAuth
    );
    assert.equal(mcpAppRead.status, 200);
    assert.equal(mcpAppRead.body.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(String(mcpAppRead.body.result.contents[0].text).includes('ui/notifications/tool-result'));
    assert.ok(String(mcpAppRead.body.result.contents[0].text).includes('#1A3BB0'));

    // Paso 1: kuota_search_products
    const step1Search = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5181,
        method: 'tools/call',
        params: {
          name: 'kuota_search_products',
          arguments: { query: targetProd.name.split(' ')[0], store_slug: activeStore.slug, max_price_soles: 250 }
        }
      },
      mcpAuth
    );
    assert.equal(step1Search.status, 200);
    assert.equal(step1Search.body.result.isError, false);
    assert.equal(step1Search.body.result.structuredContent.flow, 'KUOTA_UNIFIED_STEP_1_SEARCH');
    assert.ok(step1Search.body.result.structuredContent.options.length >= 1);

    // Paso 2: kuota_confirm_order -> devuelve checkout_url, payment_button_markdown y segundo bloque Markdown clicable
    const step2Confirm = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5182,
        method: 'tools/call',
        params: {
          name: 'kuota_confirm_order',
          arguments: {
            store_slug: activeStore.slug,
            product_id: targetProd.product_id,
            qty: 1,
            delivery_type: 'PICKUP',
            idempotency_key: 'claude-unified-5182'
          }
        }
      },
      mcpAuth
    );
    assert.equal(step2Confirm.status, 200);
    assert.equal(step2Confirm.body.result.isError, false);
    const sc2 = step2Confirm.body.result.structuredContent;
    const mcpOrderId = String(sc2.order.id);
    assert.equal(sc2.flow, 'KUOTA_UNIFIED_STEP_2_PAYMENT_READY');
    assert.ok(String(sc2.checkout_url).endsWith(`/pay/order/${mcpOrderId}`));
    assert.ok(String(sc2.payment_button_markdown).includes(`/pay/order/${mcpOrderId}`));
    assert.equal(step2Confirm.body.result.content.length, 2);
    assert.ok(String(step2Confirm.body.result.content[1].text).includes('Pagar'));

    // Verificar página pública /pay/order/:orderId y API pública sanitizada (cero exposición de PII)
    const payPageHtml = await fetch(`${origin}/pay/order/${mcpOrderId}`);
    assert.equal(payPageHtml.status, 200);
    assert.ok((await payPageHtml.text()).includes('360 Pay'));

    const payInfoRes = await call('GET', `/public/orders/${mcpOrderId}/pay-info`);
    assert.equal(payInfoRes.status, 200);
    assert.equal(payInfoRes.body.order_id, mcpOrderId);
    assert.equal(payInfoRes.body.buyer_phone, undefined);
    assert.equal(payInfoRes.body.delivery_code, null); // Oculto mientras no esté pagada

    // Pagar la orden desde el botón 360 Pay Sandbox -> emite boleta SUNAT y habilita código de entrega
    const payExec = await call('POST', '/sandbox/360pay/pay-order', {
      order_id: mcpOrderId,
      payment_code: sc2.payment.payment_code,
      method: 'YAPE'
    });
    assert.equal(payExec.status, 200);

    // Paso 3: kuota_order_status confirma PAID + boleta electrónica SUNAT
    const step3Status = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5183,
        method: 'tools/call',
        params: { name: 'kuota_order_status', arguments: { order_id: mcpOrderId } }
      },
      mcpAuth
    );
    assert.equal(step3Status.status, 200);
    assert.equal(step3Status.body.result.structuredContent.is_paid, true);
    assert.equal(step3Status.body.result.structuredContent.order.status, 'PAID');
    assert.ok(step3Status.body.result.structuredContent.order.boleta_number);
  });

  test('v5.19 · Estándar Global Kuota Lens v2: Validación GS1 Mod-10 (anti-RUC), Grafo Compartido PostgreSQL GTIN, Dual-Scale ROI y Duplicados Sensibles a Presentación', async () => {
    // 1. Validación matemática GS1 GTIN Mod-10: aprueba EAN-13 Perú (775) y rechaza RUCs (11 dígitos), celulares (9 dígitos) y check digit corrupto
    const gs1Peru = validateGs1Gtin('7751271000017');
    assert.ok(gs1Peru);
    assert.equal(gs1Peru.gs1_origin, 'GS1 Perú');
    assert.equal(gs1Peru.is_peru_775, true);
    assert.equal(gs1Peru.gtin14, '07751271000017');
    assert.equal(validateGs1Gtin('20100190797'), null); // RUC Gloria S.A. (11 dígitos) -> jamás se confunde con EAN
    assert.equal(validateGs1Gtin('987654321'), null); // Celular (9 dígitos)
    assert.equal(validateGs1Gtin('7751271000019'), null); // Check digit inválido

    // 2. Similitud comercial sensible a presentaciones: no fusiona 500 ml con 1.5 L, pero sí equivale 1.5 L === 1500 ml
    assert.ok(
      computeCatalogDuplicateScore('Gaseosa Inca Kola Original 500 ml', 'Gaseosa Inca Kola Original 1.5 L') < 0.35,
      'No debe marcar como duplicado presentaciones con distinto volumen'
    );
    assert.ok(
      computeCatalogDuplicateScore('Gaseosa Inca Kola Original 1.5 L', 'Gaseosa Inca Kola Original 1500 ml') >= 0.72,
      'Debe reconocer equivalencia métrica 1.5 L === 1500 ml'
    );

    // 3. Efecto de red del Grafo GS1 Kuota (`global_product_gtins`) + Pirámide Dual-Scale (`roi_crop_base64` + `focus_box_2d`)
    const samplePngB64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    // Comercio A confirma un producto con código GS1 Perú verificado (7751271000017) a S/ 4.50
    const confirmGs1 = await call(
      'POST',
      '/store/me/products/ai-confirm',
      {
        name: 'Leche Evaporada Gloria Azul 390 g',
        brand: 'Gloria',
        presentation: '390 g',
        price_cents: 450,
        category: 'Bodega y alimentos',
        description: 'Leche evaporada entera tarro azul 390 g.',
        stock: 24,
        sku: '7751271000017',
        barcode: '7751271000017',
        tags: ['gloria', 'leche', '390g'],
        image_base64: samplePngB64
      },
      merchantA.headers
    );
    assert.equal(confirmGs1.status, 201);

    // Un nuevo escaneo Dual-Scale con ese GTIN (sin pista manual) resuelve instantáneamente desde KUOTA_GTIN_GRAPH con precio real S/ 4.50
    const graphScan = await call(
      'POST',
      '/store/me/products/ai-scan',
      {
        image_base64: samplePngB64,
        roi_crop_base64: samplePngB64,
        focus_box_2d: [220, 240, 780, 760],
        detected_barcode: '7751271000017'
      },
      merchantA.headers
    );
    assert.equal(graphScan.status, 200);
    assert.equal(graphScan.body.scan?.provider, 'KUOTA_GTIN_GRAPH');
    assert.equal(graphScan.body.scan?.name, 'Leche Evaporada Gloria Azul 390 g');
    assert.equal(graphScan.body.scan?.suggested_price_cents, 450);
    assert.equal(graphScan.body.scan?.confidence, 0.99);
    assert.equal(graphScan.body.scan?.evidence?.gs1_verified, true);
    assert.equal(graphScan.body.scan?.evidence?.gs1_origin, 'GS1 Perú');
    assert.equal(graphScan.body.scan?.evidence?.dual_scale_used, true);
    assert.ok(Array.isArray(graphScan.body.scan?.candidates) && graphScan.body.scan.candidates.length >= 1);
    assert.equal(graphScan.body.scan?.duplicate_match?.name, 'Leche Evaporada Gloria Azul 390 g');

    // 4. Remapeo automático de modelos retirados (gemini-2.0-flash / gemini-2.5-flash -> gemini-3.5-flash-lite)
    assert.equal(normalizeActiveGeminiModel('gemini-2.5-flash'), 'gemini-3.5-flash-lite');
    assert.equal(normalizeActiveGeminiModel('gemini-2.0-flash'), 'gemini-3.5-flash-lite');
    assert.equal(normalizeActiveGeminiModel('models/gemini-2.5-flash-lite'), 'gemini-3.5-flash-lite');
    const cascade = buildGeminiModelCascade('gemini-2.5-flash');
    assert.equal(cascade[0], 'gemini-3.5-flash-lite');
    assert.ok(cascade.includes('gemini-3.1-flash-lite'));
  });

  test('v5.21 · MCP Claude.ai / ChatGPT Zero-Header & OAuth 2.1 Comprador (/mcp/buyer + /mcp/c/:token + /mcp guest) + Web App /app 24/7', async () => {
    // 1. Todas las 28 herramientas en tools/list cumplen el regex estricto de Anthropic/OpenAI ^[a-zA-Z0-9_-]{1,64}$ (cero puntos '.')
    const fullList = await call('POST', '/mcp', { jsonrpc: '2.0', id: 5210, method: 'tools/list' });
    assert.equal(fullList.status, 200);
    assert.equal(fullList.body.result.tools.length, 28);
    for (const t of fullList.body.result.tools as Array<{ name: string }>) {
      assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/, `Tool MCP inválida para Claude/OpenAI: ${t.name}`);
    }

    // 2. Flujo Invitado cero custodia en /mcp (cuando se pega https://kuota.pro/mcp en Claude.ai sin cabeceras ni OAuth):
    //    kuota_search_products -> kuota_confirm_order -> Botón de Pago 360 Pay + deduplicación idempotente + kuota_order_status
    const guestSearch = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 5211, method: 'tools/call', params: { name: 'kuota_search_products', arguments: { query: '' } } },
      { 'Mcp-Session-Id': 'mcp_guest_claude_session_v521' }
    );
    assert.equal(guestSearch.status, 200);
    assert.equal(guestSearch.body.result.isError, false);
    const opt = guestSearch.body.result.structuredContent.options.find((o: Json) => Number(o.price_cents) <= 40_000) || guestSearch.body.result.structuredContent.options[0];
    assert.ok(opt?.store_slug && opt?.product_id);

    const guestConfirm1 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5212,
        method: 'tools/call',
        params: {
          name: 'kuota_confirm_order',
          arguments: { store_slug: opt.store_slug, product_id: opt.product_id, qty: 1, delivery_type: 'PICKUP' }
        }
      },
      { 'Mcp-Session-Id': 'mcp_guest_claude_session_v521' }
    );
    assert.equal(guestConfirm1.status, 200);
    assert.equal(guestConfirm1.body.result.isError, false);
    const gSc1 = guestConfirm1.body.result.structuredContent;
    assert.equal(gSc1.flow, 'KUOTA_UNIFIED_STEP_2_PAYMENT_READY');
    assert.ok(String(gSc1.checkout_url).includes(`/pay/order/${gSc1.order.id}`));
    assert.ok(String(gSc1.payment_button?.url).includes(`/pay/order/${gSc1.order.id}`));

    // Reintento inmediato de la IA en la misma sesión devuelve la misma orden (idempotent_replayed: true)
    const guestConfirm2 = await call(
      'POST',
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 5213,
        method: 'tools/call',
        params: {
          name: 'kuota_confirm_order',
          arguments: { store_slug: opt.store_slug, product_id: opt.product_id, qty: 1, delivery_type: 'PICKUP' }
        }
      },
      { 'Mcp-Session-Id': 'mcp_guest_claude_session_v521' }
    );
    assert.equal(guestConfirm2.body.result.structuredContent.idempotent_replayed, true);
    assert.equal(guestConfirm2.body.result.structuredContent.order.id, gSc1.order.id);

    const guestStatus = await call(
      'POST',
      '/mcp',
      { jsonrpc: '2.0', id: 5214, method: 'tools/call', params: { name: 'kuota_order_status', arguments: { order_id: gSc1.order.id } } },
      { 'Mcp-Session-Id': 'mcp_guest_claude_session_v521' }
    );
    assert.equal(guestStatus.status, 200);
    assert.equal(guestStatus.body.result.isError, false);
    assert.equal(guestStatus.body.result.structuredContent.order.id, gSc1.order.id);

    // 3. OAuth 2.1 Comprador en /mcp/buyer + RFC 9728 con dominio reescrito __kuota_host=kuota.pro
    const unauthBuyer = await fetch(`${origin}/mcp/buyer?__kuota_host=kuota.pro`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    assert.equal(unauthBuyer.status, 401);
    const wwwAuth = unauthBuyer.headers.get('www-authenticate') || '';
    assert.ok(wwwAuth.includes('https://kuota.pro/.well-known/oauth-protected-resource/mcp/buyer'));

    const prmBuyer = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp/buyer?__kuota_host=kuota.pro`);
    assert.equal(prmBuyer.status, 200);
    const prmBuyerJson = (await prmBuyer.json()) as Json;
    assert.equal(prmBuyerJson.resource, 'https://kuota.pro/mcp/buyer');
    assert.deepEqual(prmBuyerJson.authorization_servers, ['https://kuota.pro']);

    const dcrBuyer = await fetch(`${origin}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude.ai Buyer v5.21',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none'
      })
    });
    assert.equal(dcrBuyer.status, 201);
    const { client_id: bClientId } = (await dcrBuyer.json()) as Json;
    const bRedirect = 'https://claude.ai/api/mcp/auth_callback';
    const bVerifier = crypto.randomBytes(32).toString('base64url');
    const bChallenge = crypto.createHash('sha256').update(bVerifier, 'utf8').digest('base64url');

    const bAuthGet = await fetch(
      `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(bClientId)}&redirect_uri=${encodeURIComponent(bRedirect)}&state=st_buyer_v521&code_challenge=${encodeURIComponent(bChallenge)}&code_challenge_method=S256&resource=${encodeURIComponent(`${origin}/mcp/buyer`)}`
    );
    assert.equal(bAuthGet.status, 200);
    const bHtml = await bAuthGet.text();
    assert.ok(bHtml.includes('#E6EDFD'));
    const bCsrf = bHtml.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] || '';
    assert.ok(bCsrf);

    // Autenticar con cuenta de comercio existente -> auto-activa perfil comprador + límites con PIN y emite código OAuth
    const bAuthPost = await fetch(`${origin}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf_token: bCsrf,
        phone: '987111222',
        pin: PIN,
        per_order_soles: '300',
        monthly_soles: '1200',
        decision: 'allow'
      }),
      redirect: 'manual'
    });
    assert.equal(bAuthPost.status, 302);
    const bCode = new URL(bAuthPost.headers.get('location') || '').searchParams.get('code') || '';
    assert.ok(bCode.startsWith('kmac_'));

    const bTokRes = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: bClientId,
        code: bCode,
        redirect_uri: bRedirect,
        code_verifier: bVerifier
      })
    });
    assert.equal(bTokRes.status, 200);
    const bTokJson = (await bTokRes.json()) as Json;
    const bAccess = String(bTokJson.access_token || '');
    const bRefresh = String(bTokJson.refresh_token || '');
    assert.ok(bAccess.startsWith('kbm_'));
    assert.ok(bRefresh.startsWith('kbr_'));

    // /mcp/buyer expone exactamente las 5 tools simples de compra
    const buyerToolsRes = await fetch(`${origin}/mcp/buyer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bAccess}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    assert.equal(buyerToolsRes.status, 200);
    const buyerToolsJson = (await buyerToolsRes.json()) as Json;
    assert.equal(buyerToolsJson.result.tools.length, 5);

    // 4. Enlace directo de 1 clic sin cabeceras (/mcp/c/:token)
    const zeroHdrRes = await fetch(`${origin}/mcp/c/${bAccess}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'kuota_confirm_order',
          arguments: { store_slug: opt.store_slug, product_id: opt.product_id, qty: 1, delivery_type: 'PICKUP' }
        }
      })
    });
    assert.equal(zeroHdrRes.status, 200);
    const zeroHdrJson = (await zeroHdrRes.json()) as Json;
    assert.equal(zeroHdrJson.result.isError, false);
    assert.ok(String(zeroHdrJson.result.structuredContent.checkout_url).includes('/pay/order/'));

    // Rotación de refresh_token comprador (kbr_) + revocación
    const bRotRes = await fetch(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: bClientId, refresh_token: bRefresh })
    });
    assert.equal(bRotRes.status, 200);
    const bRotJson = (await bRotRes.json()) as Json;
    assert.ok(String(bRotJson.access_token).startsWith('kbm_') && bRotJson.access_token !== bAccess);

    const oldConnectorDenied = await fetch(`${origin}/mcp/c/${bAccess}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })
    });
    assert.equal(oldConnectorDenied.status, 401);

    // 5. SEP-1865 MCP App responde a ping / ui/resource-teardown y Web App /app sirve HTML 200
    const appResource = await call('POST', '/mcp', {
      jsonrpc: '2.0',
      id: 5219,
      method: 'resources/read',
      params: { uri: 'ui://kuota/checkout-card.html' }
    });
    assert.ok(String(appResource.body.result.contents[0].text).includes('ui/resource-teardown'));

    const webAppRes = await fetch(`${origin}/app`);
    assert.ok(webAppRes.status === 200 || webAppRes.status === 503);
    const webAppCsp = webAppRes.headers.get('content-security-policy') || '';
    assert.ok(webAppCsp.includes("script-src 'self'"));
  });
});
