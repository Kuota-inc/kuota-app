// Pruebas integrales de Kuota Modo Lanzamiento (Frentes 1 a 6 + Criterios de Aceptación).
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-launch-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp, checkExpressSingleSourceOfTruth } = await import('../src/app.js');
const { db, paymentsDb, closeDatabases } = await import('../src/db/database.js');
const { secrets, assertProductionEnv } = await import('../src/security/config.js');
const { hashPin } = await import('../src/security/crypto.js');
const { resetRateLimits } = await import('../src/security/guards.js');
const { signWebhookBody } = await import('../src/security/webhook.js');
const { sendOtpMessage, sendWhatsAppText, ServiceQuotaError } = await import('../src/integrations/messaging.js');
const { emitElectronicBoleta } = await import('../src/integrations/sunatBilling.js');
const { tierOf } = await import('../src/security/limits.js');
const { sendMerchantWhatsAppText } = await import('../src/services/agentMessaging.service.js');
const { encryptSecret } = await import('../src/security/crypto.js');

let origin = '';
let base = '';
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

beforeEach(async () => {
  await resetRateLimits();
});

type Json = Record<string, any>;
async function call(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const isAbs = urlPath === '/pay' || urlPath.startsWith('/pay/') || urlPath.startsWith('/api/');
  const target = isAbs ? `${origin}${urlPath}` : `${base}${urlPath}`;
  const res = await fetch(target, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    parsed = text ? (JSON.parse(text) as Json) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, raw: text, headers: res.headers };
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

async function createTestMerchant(id: string, identityLevel: 0 | 1 | 2, kycStatus: string, pin = '739164') {
  const deviceId = `dev_launch_${id}`;
  const phone = `+519${crypto.randomInt(10_000_000, 99_999_999)}`;
  await db.run(
    "INSERT INTO users (id, phone, role, status, first_name) VALUES (?, ?, 'MERCHANT', 'ACTIVE', 'Comercio')",
    `usr_${id}`,
    phone
  );
  await db.run(
    `INSERT INTO merchant_profiles (id, user_id, business_name, ruc, ruc_verified, kyc_status, identity_level, payments_active, settlement_bank, settlement_account_masked)
     VALUES (?, ?, ?, '20601234567', TRUE, ?, ?, TRUE, 'BCP', '•••• 4321')`,
    id,
    `usr_${id}`,
    `Negocio ${id}`,
    kycStatus,
    identityLevel
  );
  await paymentsDb.run(
    'INSERT INTO merchant_credentials (merchant_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)',
    id,
    await hashPin(pin),
    new Date().toISOString()
  );
  await db.run('INSERT INTO credit_scores (merchant_id, score, level) VALUES (?, 700, 1)', id);
  const sess = await call('POST', '/auth/sessions', { pin, device_id: deviceId, device_label: 'Launch QA' }, { 'X-Merchant-Id': id });
  assert.equal(sess.status, 201, JSON.stringify(sess.body));
  return {
    id,
    deviceId,
    pin,
    headers: {
      Authorization: `Bearer ${sess.body.access_token}`,
      'X-Device-Id': deviceId,
      'X-Merchant-Id': id,
      'X-Merchant-Token': sess.body.identity_token
    }
  };
}

describe('Frente 1 · Cerrar el simulador de pagos en producción', () => {
  test('(a) producción con KUOTA_SANDBOX=1 arranca en modo degradado, health reporta sandbox_blocked:true y rechaza pagos con 503', async () => {
    await withEnv(
      {
        NODE_ENV: 'production',
        KUOTA_SANDBOX: '1',
        KUOTA_360PAY_API_KEY: undefined,
        KUOTA_360PAY_BASE_URL: 'https://sandbox.api.360pay.pe/v1'
      },
      async () => {
        // assertProductionEnv no tumba el proceso: arranca en modo degradado
        assert.doesNotThrow(() => assertProductionEnv());

        const deep = await call('GET', '/health/deep');
        assert.equal(deep.status, 200);
        assert.equal(deep.body.sandbox_blocked, true);
        assert.equal(deep.body.payments_live, false);
        assert.equal(deep.body.status, 'degraded');
        assert.ok(deep.body.usage_today && typeof deep.body.usage_today.total_cost_usd === 'number');

        const sbPay = await call('POST', '/sandbox/360pay/pay', { code: 'demo', method: 'YAPE' });
        assert.equal(sbPay.status, 503);
        assert.equal(sbPay.body.error.code, 'SANDBOX_BLOCKED_IN_PRODUCTION');

        const sbOrder = await call('POST', '/sandbox/360pay/pay-order', { order_id: 'ord_demo', method: 'YAPE' });
        assert.equal(sbOrder.status, 503);
        assert.equal(sbOrder.body.error.code, 'SANDBOX_BLOCKED_IN_PRODUCTION');

        const wh = await call('POST', '/webhooks/360pay', '[]', { 'X-360Pay-Signature': 'x' });
        assert.equal(wh.status, 503);
        assert.equal(wh.body.error.code, 'SANDBOX_BLOCKED_IN_PRODUCTION');

        const page = await call('GET', '/pay/cualquiercodigo');
        assert.equal(page.status, 503);
      }
    );
  });

  test('(b) producción con pasarela real 360pay reporta payments_live:true, permite webhook firmado y bloquea el simulador', async () => {
    const m = await createTestMerchant('mer_f1_live', 2, 'APPROVED');
    const created = await call(
      'POST',
      '/payment-links',
      { amount_cents: 2500, concept: 'Polos live' },
      { ...m.headers, 'Idempotency-Key': 'idem_f1_live_0001' }
    );
    assert.equal(created.status, 201);
    const issued = await call('POST', `/payment-links/${created.body.id}/issue`, undefined, m.headers);
    assert.equal(issued.status, 200);

    await withEnv(
      {
        NODE_ENV: 'production',
        KUOTA_SANDBOX: '0',
        KUOTA_360PAY_API_KEY: 'live_key_360pay_test',
        KUOTA_360PAY_BASE_URL: 'https://api.360pay.pe/v1'
      },
      async () => {
        const deep = await call('GET', '/health/deep');
        assert.equal(deep.body.payments_live, true);
        assert.equal(deep.body.sandbox_blocked, false);

        // El simulador nunca responde en producción
        const sb = await call('POST', '/sandbox/360pay/pay', { code: issued.body.code, method: 'YAPE' });
        assert.equal(sb.status, 503);

        // El webhook firmado real de 360pay sí marca el pago como pagado
        const raw = JSON.stringify([
          {
            event: 'ticket.paid',
            _id: 'cpn_live_001',
            external_ref: created.body.id,
            payment_reference: issued.body.code,
            amount: 25,
            status: 'paid',
            paid_at: new Date().toISOString(),
            operation_number: 'OP-LIVE-001',
            bank_tx_id: 'BCP-LIVE-001',
            payment_method: 'YAPE'
          }
        ]);
        const ts = new Date().toISOString();
        const wh = await call('POST', '/webhooks/360pay', raw, {
          'X-360Pay-Signature': signWebhookBody(raw, ts),
          'X-360Pay-Timestamp': ts,
          'X-360Pay-Event-Id': 'evt_f1_live_001',
          'X-360Pay-Hook-Id': 'hook_live'
        });
        assert.equal(wh.status, 200, JSON.stringify(wh.body));
        assert.equal(wh.body.results[0].status, 'PROCESSED');
      }
    );
  });

  test('(c) /pay/:token muestra el banner de pago simulado únicamente en modo sandbox y nunca en producción', async () => {
    const sbxPage = await call('GET', '/pay/demo-token');
    assert.equal(sbxPage.status, 200);
    assert.ok(sbxPage.raw.includes('data-simulated-banner="true"'), 'en sandbox debe verse el banner simulado');

    await withEnv(
      {
        NODE_ENV: 'production',
        KUOTA_SANDBOX: '0',
        KUOTA_360PAY_API_KEY: 'live_key_360pay_test',
        KUOTA_360PAY_BASE_URL: 'https://api.360pay.pe/v1'
      },
      async () => {
        const prodPage = await call('GET', '/pay/demo-token');
        assert.equal(prodPage.status, 200);
        assert.ok(!prodPage.raw.includes('data-simulated-banner="true"'), 'en producción real no debe aparecer el banner simulado');
        assert.ok(prodPage.raw.includes('var SANDBOX=false;'), 'en producción el simulador debe estar apagado en el cliente');
      }
    );
  });
});

describe('Frente 2 · OTP honesto, sin fallback erróneo a SMS y con topes', () => {
  test('en producción sin Twilio ni Meta, OTP falla con 502 OTP_DELIVERY_FAILED y no crea registro en phone_otps', async () => {
    const phone9 = '944112233';
    await withEnv(
      {
        NODE_ENV: 'production',
        KUOTA_SANDBOX: '0',
        WHATSAPP_PHONE_NUMBER_ID: undefined,
        WHATSAPP_ACCESS_TOKEN: undefined,
        TWILIO_ACCOUNT_SID: undefined,
        TWILIO_AUTH_TOKEN: undefined,
        TWILIO_FROM_NUMBER: undefined
      },
      async () => {
        const res = await call('POST', '/onboarding/otp/send', { phone: phone9, purpose: 'REGISTER_MERCHANT', channel: 'WHATSAPP' });
        assert.equal(res.status, 502, JSON.stringify(res.body));
        assert.equal(res.body.error.code, 'OTP_DELIVERY_FAILED');

        const createdOtp = await db.get('SELECT id FROM public.phone_otps WHERE phone = ?', `+51${phone9}`);
        assert.equal(createdOtp, undefined, 'no debe crearse registro/sesión OTP cuando falla la entrega en producción');
      }
    );
  });

  test('el intento 6 al mismo teléfono en una hora responde 429', async () => {
    const phone9 = '944556677';
    const phoneE164 = `+51${phone9}`;
    await withEnv({ KUOTA_OTP_COOLDOWN_SEC: '0' }, async () => {
      for (let i = 1; i <= 5; i++) {
        const r = await call('POST', '/onboarding/otp/send', { phone: phone9, purpose: 'REGISTER_MERCHANT' });
        assert.equal(r.status, 201, `intento ${i} debería pasar: ${JSON.stringify(r.body)}`);
      }
      const sixth = await call('POST', '/onboarding/otp/send', { phone: phone9, purpose: 'REGISTER_MERCHANT' });
      assert.equal(sixth.status, 429);
      assert.equal(sixth.body.error.code, 'OTP_HOURLY_LIMIT');

      const logCount = (await db.get<{ n: number }>('SELECT count(*)::int AS n FROM public.otp_send_log WHERE phone = ?', phoneE164))!.n;
      assert.equal(logCount, 5);
    });
  });

  test('nunca cae a SMS ante errores de configuración Meta 190, 132001, 131047 o 100 aunque WHATSAPP_OTP_SMS_FALLBACK=1', async () => {
    let twilioCalls = 0;
    const origFetch = globalThis.fetch;
    for (const metaCode of [190, 132001, 131047, 100]) {
      twilioCalls = 0;
      globalThis.fetch = (async (input: any) => {
        const url = String(input);
        if (url.includes('api.twilio.com')) {
          twilioCalls += 1;
          return new Response(JSON.stringify({ sid: 'SM_SHOULD_NOT_HAPPEN' }), { status: 201 });
        }
        return new Response(
          JSON.stringify({ error: { code: metaCode, message: `Meta config error ${metaCode}` } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      try {
        await withEnv(
          {
            WHATSAPP_PHONE_NUMBER_ID: '10987654321',
            WHATSAPP_ACCESS_TOKEN: 'EAA_REAL_MOCK_TOKEN_123456',
            WHATSAPP_OTP_SMS_FALLBACK: '1',
            TWILIO_ACCOUNT_SID: 'AC123',
            TWILIO_AUTH_TOKEN: 'auth123',
            TWILIO_FROM_NUMBER: '+15005550006'
          },
          async () => {
            const res = await sendOtpMessage('+51944998877', '123456', 'WHATSAPP', { skipQuota: true });
            assert.equal(res.delivered, false);
            assert.equal(res.provider, 'META_WHATSAPP');
            assert.equal(res.error_code, metaCode);
            assert.equal(twilioCalls, 0, `no debe caer a SMS con código Meta ${metaCode}`);
          }
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  });
});

describe('Frente 3 · Identidad en dos niveles y límites que la respetan', () => {
  test('tierOf lee identity_level y no kyc_status; nivel 0 no cobra; nivel 1 cobra en tope básico sin crédito; nivel 2 sí', async () => {
    assert.equal(tierOf({ id: 'm0', kyc_status: 'APPROVED', identity_level: 0 } as any), 'UNVERIFIED');
    assert.equal(tierOf({ id: 'm1', kyc_status: 'APPROVED', identity_level: 1 } as any), 'BASIC');
    assert.equal(tierOf({ id: 'm2', kyc_status: 'PENDING', identity_level: 2 } as any), 'EXTENDED');

    // Nivel 0 (incluso con kyc_status='APPROVED' falso): no puede crear link ni pedir crédito
    const m0 = await createTestMerchant('mer_lvl0', 0, 'APPROVED');
    const link0 = await call(
      'POST',
      '/payment-links',
      { amount_cents: 5000, concept: 'Intento nivel 0' },
      { ...m0.headers, 'Idempotency-Key': 'idem_lvl0_00000001' }
    );
    assert.equal(link0.status, 422);
    assert.equal(link0.body.error.code, 'IDENTITY_LEVEL_REQUIRED');

    const cred0 = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: m0.pin, idempotency_key: 'idem_cred0_001' },
      m0.headers
    );
    assert.equal(cred0.status, 403);
    assert.equal(cred0.body.error.code, 'IDENTITY_LEVEL_2_REQUIRED');

    // Nivel 1: cobra dentro del tope (<= S/ 1,000), falla sobre S/ 1,000, y NO recibe crédito
    const m1 = await createTestMerchant('mer_lvl1', 1, 'IN_PROGRESS');
    const link1Ok = await call(
      'POST',
      '/payment-links',
      { amount_cents: 40_000, concept: 'Venta nivel 1' },
      { ...m1.headers, 'Idempotency-Key': 'idem_lvl1_00000001' }
    );
    assert.equal(link1Ok.status, 201, JSON.stringify(link1Ok.body));

    const link1Over = await call(
      'POST',
      '/payment-links',
      { amount_cents: 150_000, concept: 'Sobre tope básico' },
      { ...m1.headers, 'Idempotency-Key': 'idem_lvl1_00000002' }
    );
    assert.equal(link1Over.status, 422);
    assert.equal(link1Over.body.error.code, 'LIMIT_PER_TX');

    const cred1Line = await call('GET', '/credit/line', undefined, m1.headers);
    assert.equal(cred1Line.status, 403);
    assert.equal(cred1Line.body.error.code, 'IDENTITY_LEVEL_2_REQUIRED');

    const cred1Buy = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: m1.pin, idempotency_key: 'idem_cred1_001' },
      m1.headers
    );
    assert.equal(cred1Buy.status, 403);
    assert.equal(cred1Buy.body.error.code, 'IDENTITY_LEVEL_2_REQUIRED');

    // Nivel 2: cobra ampliado y sí recibe crédito
    const m2 = await createTestMerchant('mer_lvl2', 2, 'APPROVED');
    const cred2Line = await call('GET', '/credit/line', undefined, m2.headers);
    assert.equal(cred2Line.status, 200);
    const cred2Buy = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: m2.pin, idempotency_key: 'idem_cred2_001' },
      m2.headers
    );
    assert.equal(cred2Buy.status, 201, JSON.stringify(cred2Buy.body));
  });
});

describe('Frente 4 · Topes de gasto por servicio, alerta 80%, /internal/costs y credenciales del comercio', () => {
  test('al llegar al tope diario de WhatsApp devuelve 429 y NO sale a la red; expone gasto en /internal/costs', async () => {
    await db.run("DELETE FROM public.usage_counters WHERE service = 'WHATSAPP'");
    let outboundCalls = 0;
    const opsAlerts: any[] = [];
    const opsSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try {
          opsAlerts.push(JSON.parse(raw));
        } catch {
          /* ignorar */
        }
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => opsSrv.listen(0, '127.0.0.1', () => r()));
    const opsUrl = `http://127.0.0.1:${(opsSrv.address() as AddressInfo).port}/ops`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) {
        return origFetch(input, init);
      }
      outboundCalls += 1;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.mock.1' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }) as typeof fetch;

    try {
      await withEnv(
        {
          KUOTA_CAP_WHATSAPP_DAY: '2',
          KUOTA_OPS_WEBHOOK_URL: opsUrl,
          WHATSAPP_PHONE_NUMBER_ID: '10987654321',
          WHATSAPP_ACCESS_TOKEN: 'EAA_LIVE_MOCK_999999'
        },
        async () => {
          const r1 = await sendWhatsAppText('+51999111222', 'Mensaje 1', undefined, { merchantId: 'mer_cap_wa' });
          assert.equal(r1.delivered, true);
          const r2 = await sendWhatsAppText('+51999111222', 'Mensaje 2', undefined, { merchantId: 'mer_cap_wa' });
          assert.equal(r2.delivered, true);
          assert.equal(outboundCalls, 2);

          // 3er intento supera el tope diario (2): debe lanzar ServiceQuotaError (429) SIN hacer fetch externo
          await assert.rejects(
            () => sendWhatsAppText('+51999111222', 'Mensaje 3 bloqueado', undefined, { merchantId: 'mer_cap_wa' }),
            (err: any) => err instanceof ServiceQuotaError && err.status === 429
          );
          assert.equal(outboundCalls, 2, 'el envío bloqueado por tope no debe salir a la red');

          // Credenciales propias del comercio se priorizan y NO consumen la cuota de plataforma bloqueada
          const ownCfg = {
            merchant_id: 'mer_own_meta',
            meta_phone_number_id: '9988776655',
            meta_access_token_enc: encryptSecret('EAA_OWN_MERCHANT_TOKEN_12345')
          };
          const ownRes = await sendMerchantWhatsAppText(ownCfg, '+51999111222', 'Hola desde cuenta propia');
          assert.equal(ownRes.delivered, true);
          assert.equal(outboundCalls, 3);
        }
      );

      // Consultar GET /api/v1/internal/costs con X-Admin-Token
      const costsNoAuth = await call('GET', '/internal/costs');
      assert.equal(costsNoAuth.status, 401);

      const costs = await call('GET', '/internal/costs', undefined, { 'X-Admin-Token': secrets.adminToken });
      assert.equal(costs.status, 200, JSON.stringify(costs.body));
      const waSvc = costs.body.today.by_service.find((s: any) => s.service === 'WHATSAPP');
      assert.equal(waSvc.count, 2);
      assert.ok(waSvc.cost_usd_micros > 0);
      assert.ok(costs.body.today.by_merchant.some((m: any) => m.merchant_id === 'mer_cap_wa' && m.service === 'WHATSAPP'));

      // Dar un breve respiro para que llegue la alerta 80% al webhook local
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(opsAlerts.some((a) => a.event === 'SERVICE_QUOTA_80_PCT' && a.service === 'WHATSAPP'));
    } finally {
      globalThis.fetch = origFetch;
      opsSrv.close();
    }
  });
});

describe('Frente 5 y 6 · Feature flags, Nubefact comprobante interno y fuente única de verdad', () => {
  test('módulos apagados responden 503 FEATURE_OFF en español y /public/features expone sus banderas', async () => {
    await withEnv(
      {
        NODE_ENV: 'production',
        KUOTA_SANDBOX: '0',
        KUOTA_FEATURE_CX_VOICE: undefined,
        KUOTA_FEATURE_OPENPAY: undefined,
        KUOTA_FEATURE_OPENWA: undefined,
        KUOTA_FEATURE_FACE_MATCH: undefined,
        KUOTA_FEATURE_TIKTOK: undefined,
        KUOTA_FEATURE_OFFICE: undefined,
        KUOTA_FEATURE_ARCHIFY: undefined,
        KUOTA_FEATURE_CREDIT: undefined
      },
      async () => {
        const feats = await call('GET', '/public/features');
        assert.equal(feats.status, 200);
        assert.deepEqual(feats.body, {
          cx_voice: false,
          openpay: false,
          openwa: false,
          face_match: false,
          tiktok: false,
          office: false,
          archify: false,
          credit: false,
          agentic_commerce: true
        });

        for (const [method, endpoint] of [
          ['GET', '/credit/line'],
          ['GET', '/merchants/me/bnpl'],
          ['POST', '/webhooks/openpay'],
          ['POST', '/sandbox/openpay/pay'],
          ['GET', '/cx/overview'],
          ['GET', '/openwa/status'],
          ['GET', '/tiktok/sync'],
          ['GET', '/office/overview'],
          ['GET', '/archify/audits'],
          ['POST', '/kyc/face-match']
        ] as const) {
          const r = await call(method, endpoint, method === 'POST' ? {} : undefined);
          assert.equal(r.status, 503, `${method} ${endpoint} debe responder 503`);
          assert.equal(r.body.error.code, 'FEATURE_OFF', `${method} ${endpoint} debe responder FEATURE_OFF`);
        }
      }
    );
  });

  test('Nubefact sin NUBEFACT_API_URL emite comprobante interno marcado en base sin romper numeración', async () => {
    await withEnv({ NUBEFACT_API_URL: '', NUBEFACT_API_TOKEN: '' }, async () => {
      const em = await emitElectronicBoleta({
        merchantRuc: '20601234567',
        merchantName: 'Bodega Lanzamiento',
        series: 'B009',
        correlative: 1,
        concept: 'Venta prueba',
        amountCents: 3500,
        issuedAtIso: new Date().toISOString()
      });
      assert.equal(em.provider, 'COMPROBANTE_INTERNO');
      assert.equal(em.status, 'COMPROBANTE_INTERNO');
      assert.equal(em.is_internal, true);
      assert.equal(em.sunat_accepted, false);

      // El trigger SQL marca is_internal=TRUE incluso si un insert no envía la columna explícitamente
      const bolId = `bol_int_${Date.now()}`;
      await db.run(
        `INSERT INTO public.electronic_receipts
         (id, merchant_id, receipt_type, series, correlative, number, customer_name, concept, amount_cents, igv_cents, currency, issuer_ruc, issuer_name, provider_status, sunat_hash, ose_provider, sunat_accepted, sent_via_whatsapp, issued_at)
         VALUES (?, 'mer_carlos', 'BOLETA', 'B009', 1, 'B009-000001', 'Cliente', 'Venta', 3500, 534, 'PEN', '20601234567', 'Bodega', ?, ?, ?, FALSE, FALSE, ?)`,
        bolId,
        em.status,
        em.sunat_hash,
        em.provider,
        new Date().toISOString()
      );
      const row = await db.get<{ is_internal: boolean; number: string }>('SELECT is_internal, number FROM public.electronic_receipts WHERE id = ?', bolId);
      assert.equal(row?.is_internal, true);
      assert.equal(row?.number, 'B009-000001');
    });
  });

  test('Frente 6: detecta en arranque si la app móvil apunta a Express y bloquea escrituras cruzadas de dinero', async () => {
    const mis = checkExpressSingleSourceOfTruth({ VITE_API_BASE: 'https://kuota-studio.vercel.app/api/v1' });
    assert.equal(mis.misrouted, true);
    assert.equal(mis.detectedUrl, 'https://kuota-studio.vercel.app/api/v1');

    const ok = checkExpressSingleSourceOfTruth({ VITE_API_BASE: 'https://kuota-app-production.up.railway.app/api/v1' });
    assert.equal(ok.misrouted, false);

    await withEnv({ KUOTA_EXPRESS_BLOCK_MONEY_WRITES: '1' }, async () => {
      const blocked = await call('POST', '/payment-links', { amount_cents: 2500 });
      assert.equal(blocked.status, 503);
      assert.equal(blocked.body.error.code, 'EXPRESS_MONEY_WRITES_BLOCKED');
    });
  });
});
