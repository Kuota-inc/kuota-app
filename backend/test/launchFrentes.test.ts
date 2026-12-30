// Suite integral de aceptación: KUOTA MODO LANZAMIENTO (Frentes 1–6).
// Verifica cada criterio de aceptación de los 6 frentes de forma aislada y determinista.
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
const { createApp } = await import('../src/app.js');
const { db, paymentsDb, closeDatabases } = await import('../src/db/database.js');
const { config, secrets, resetSandboxOverrideForTest } = await import('../src/security/config.js');
const { resetRateLimits } = await import('../src/security/guards.js');
const { hashPin } = await import('../src/security/crypto.js');
const { signWebhookBody } = await import('../src/security/webhook.js');
const { tierOf } = await import('../src/security/limits.js');
const { sendOtpMessage, sendWhatsAppText } = await import('../src/integrations/messaging.js');
const { callGeminiWithPool } = await import('../src/integrations/geminiPool.js');
const { didit } = await import('../src/integrations/didit.js');
const { emitElectronicBoleta } = await import('../src/integrations/sunatBilling.js');
const { UsageCapExceededError } = await import('../src/services/usageGuard.service.js');

const DEVICE = 'launch_test_device_01';
const PIN = '739164';

let base = '';
let origin = '';
let server: http.Server;

const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080
]);

async function startServer() {
  const app = await createApp();
  for (let attempt = 0; attempt < 5; attempt++) {
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (srv.address() as AddressInfo).port;
    if (!FETCH_BAD_PORTS.has(port)) {
      return { srv, origin: `http://127.0.0.1:${port}`, base: `http://127.0.0.1:${port}/api/v1` };
    }
    srv.close();
  }
  throw new Error('Could not allocate safe ephemeral port for test server');
}

before(async () => {
  const started = await startServer();
  server = started.srv;
  origin = started.origin;
  base = started.base;
});

after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  resetSandboxOverrideForTest();
  await resetRateLimits();
});

function withEnv(overrides: Record<string, string | undefined>): () => void {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetSandboxOverrideForTest();
  };
}

type Json = Record<string, any>;
async function callAt(targetBase: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${targetBase}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let parsed: Json = {};
  try {
    parsed = text ? (JSON.parse(text) as Json) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  callAt(base, method, url, body, headers);

async function seedMerchant(opts: {
  id: string;
  phone: string;
  dni: string;
  identityLevel: 0 | 1 | 2;
  kycStatus?: string;
  rucVerified?: boolean;
}) {
  const userId = `usr_${opts.id}`;
  const createdOld = new Date(Date.now() - 60 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
  await db.run(
    "INSERT INTO users (id, phone, role, status, first_name, last_name, terms_accepted_at, privacy_accepted_at, created_at) VALUES (?, ?, 'MERCHANT', 'ACTIVE', 'Test', 'Launch', utc_now_text(), utc_now_text(), ?)",
    userId,
    `+51${opts.phone}`,
    createdOld
  );
  await db.run(
    `INSERT INTO merchant_profiles (id, user_id, dni, full_name, phone, business_name, ruc, ruc_verified, kyc_status, identity_level, payments_active, plan, settlement_bank, settlement_cci, settlement_account_masked)
     VALUES (?, ?, ?, 'COMERCIO TEST', ?, ?, ?, ?, ?, ?, TRUE, 'PRO', 'BCP', '00219100123456789012', '•••• 9012')`,
    opts.id,
    userId,
    opts.dni,
    opts.phone,
    `Tienda ${opts.id}`,
    `10${opts.dni}1`,
    opts.rucVerified ?? true,
    opts.kycStatus ?? (opts.identityLevel === 2 ? 'APPROVED' : opts.identityLevel === 1 ? 'IN_PROGRESS' : 'PENDING'),
    opts.identityLevel
  );
  await paymentsDb.run(
    'INSERT INTO merchant_credentials (merchant_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)',
    opts.id,
    await hashPin(PIN),
    new Date().toISOString()
  );
  await db.run('INSERT INTO credit_scores (merchant_id, score, level) VALUES (?, 720, 1)', opts.id);
  const devId = `dev_${opts.id}_000001`;
  const sess = await call('POST', '/auth/sessions', { pin: PIN, phone: `+51${opts.phone}`, device_id: devId });
  assert.equal(sess.status, 201, JSON.stringify(sess.body));
  return {
    id: opts.id,
    bearer: {
      Authorization: `Bearer ${sess.body.access_token}`,
      'X-Device-Id': devId,
      'X-Merchant-Id': opts.id,
      'X-Merchant-Token': sess.body.identity_token
    }
  };
}

describe('FRENTE 1 · Cerrar el simulador de pagos', () => {
  test('(a) producción con KUOTA_SANDBOX=1 arranca degradado, expone sandbox_blocked:true y rechaza pagos con 503', async () => {
    const m = await seedMerchant({ id: 'mer_f1_a', phone: '911000101', dni: '41100101', identityLevel: 2 });
    const created = await call(
      'POST',
      '/payment-links',
      { amount_cents: 2500, concept: 'Polo F1A' },
      { ...m.bearer, 'Idempotency-Key': `idem_f1a_${crypto.randomBytes(6).toString('hex')}` }
    );
    assert.equal(created.status, 201);
    const issued = await call('POST', `/payment-links/${created.body.id}/issue`, {}, m.bearer);
    assert.equal(issued.status, 200);
    const code = issued.body.code as string;

    const restore = withEnv({
      NODE_ENV: 'production',
      KUOTA_SANDBOX: '1',
      KUOTA_360PAY_API_KEY: undefined
    });
    const logs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      // Arrancar una instancia con NODE_ENV=production + KUOTA_SANDBOX=1 (debe arrancar degradada y loguear error crítico)
      const prodDegraded = await startServer();
      try {
        assert.ok(logs.some((l) => l.includes('sandbox_blocked_in_production')), 'debe registrar error crítico al arrancar');

        const deep = await callAt(prodDegraded.base, 'GET', '/health/deep');
        assert.equal(deep.status, 503);
        assert.equal(deep.body.sandbox_blocked, true);
        assert.equal(deep.body.payments_live, false);
        assert.equal(deep.body.sandbox, false);
        assert.ok(deep.body.usage_today, 'health/deep incluye contadores de gasto del día');

        // Simulador 360pay -> 503
        const sbxPay = await callAt(prodDegraded.base, 'POST', '/sandbox/360pay/pay', { code, method: 'YAPE' });
        assert.equal(sbxPay.status, 503);
        assert.equal(sbxPay.body.error.code, 'SANDBOX_BLOCKED');

        // PayPage -> 503
        const pageRes = await fetch(`${prodDegraded.origin}/pay/${encodeURIComponent(code)}`);
        assert.equal(pageRes.status, 503);

        // Link sigue ACTIVE (nunca marcado como pagado)
        const linkRow = (await paymentsDb.get<{ status: string }>('SELECT status FROM payment_links WHERE id = ?', created.body.id))!;
        assert.equal(linkRow.status, 'ACTIVE');
      } finally {
        prodDegraded.srv.close();
      }
    } finally {
      console.error = origErr;
      restore();
    }
  });

  test('(b) producción con pasarela real 360pay permite marcar pagado vía webhook firmado y rechaza simulador', async () => {
    const m = await seedMerchant({ id: 'mer_f1_b', phone: '911000102', dni: '41100102', identityLevel: 2 });
    const created = await call(
      'POST',
      '/payment-links',
      { amount_cents: 4500, concept: 'Casaca F1B' },
      { ...m.bearer, 'Idempotency-Key': `idem_f1b_${crypto.randomBytes(6).toString('hex')}` }
    );
    assert.equal(created.status, 201);
    const issued = await call('POST', `/payment-links/${created.body.id}/issue`, {}, m.bearer);
    assert.equal(issued.status, 200);

    const restore = withEnv({
      NODE_ENV: 'production',
      KUOTA_SANDBOX: '0',
      KUOTA_360PAY_API_KEY: 'live_key_360pay_test',
      KUOTA_360PAY_BASE_URL: 'https://api.360pay.pe/v1'
    });
    try {
      const deep = await call('GET', '/health/deep');
      assert.equal(deep.status, 200);
      assert.equal(deep.body.payments_live, true);
      assert.equal(deep.body.sandbox_blocked, false);
      assert.equal(deep.body.sandbox, false);

      // El simulador nunca responde en producción
      const sbx = await call('POST', '/sandbox/360pay/pay', { code: issued.body.code, method: 'YAPE' });
      assert.equal(sbx.status, 404);

      // Webhook firmado real de 360pay SÍ marca pagado
      const raw = JSON.stringify([
        {
          event: 'PAYMENT_PAID',
          _id: `live_cpn_${crypto.randomBytes(6).toString('hex')}`,
          external_ref: created.body.id,
          payment_reference: issued.body.code,
          amount: 45,
          status: 'paid',
          paid_at: new Date().toISOString(),
          operation_number: 'OP-LIVE-1001',
          bank_tx_id: 'BCP-LIVE-999',
          payment_method: 'YAPE'
        }
      ]);
      const ts = new Date().toISOString();
      const wh = await call('POST', '/webhooks/360pay', raw, {
        'X-360Pay-Signature': signWebhookBody(raw, ts),
        'X-360Pay-Timestamp': ts,
        'X-360Pay-Event-Id': `evt_live_${crypto.randomBytes(6).toString('hex')}`
      });
      assert.equal(wh.status, 200, JSON.stringify(wh.body));
      assert.equal(wh.body.results?.[0]?.status, 'PROCESSED');

      // Público ahora confirma pagado con verified: true
      const pubAfter = await call('GET', `/payment-links/public/${issued.body.code}`);
      assert.equal(pubAfter.status, 409);
      assert.equal(pubAfter.body.error.code, 'LINK_ALREADY_PAID');
      assert.equal(pubAfter.body.error.verified, true);
    } finally {
      restore();
    }
  });

  test('(c) /pay/:code muestra el banner de simulado SOLO en modo simulado y nunca muestra pagado sin pago confirmado', async () => {
    const m = await seedMerchant({ id: 'mer_f1_c', phone: '911000103', dni: '41100103', identityLevel: 2 });
    const created = await call(
      'POST',
      '/payment-links',
      { amount_cents: 3000, concept: 'Camisa F1C' },
      { ...m.bearer, 'Idempotency-Key': `idem_f1c_${crypto.randomBytes(6).toString('hex')}` }
    );
    assert.equal(created.status, 201);
    const issued = await call('POST', `/payment-links/${created.body.id}/issue`, {}, m.bearer);
    assert.equal(issued.status, 200);
    const code = issued.body.code as string;

    // En modo simulado (dev/test): banner visible
    const htmlSim = await (await fetch(`${origin}/pay/${encodeURIComponent(code)}`)).text();
    assert.ok(htmlSim.includes('data-sandbox-banner="true"'), 'banner debe aparecer en simulado');

    // En producción sin sandbox: banner ausente
    const restore = withEnv({ NODE_ENV: 'production', KUOTA_SANDBOX: '0' });
    try {
      const htmlProd = await (await fetch(`${origin}/pay/${encodeURIComponent(code)}`)).text();
      assert.ok(!htmlProd.includes('data-sandbox-banner="true"'), 'banner NO debe aparecer en producción');
    } finally {
      restore();
    }

    // Si alguien altera status='PAID' sin fila confirmada en payments, /public/:code nunca dice LINK_ALREADY_PAID
    await paymentsDb.run("UPDATE payment_links SET status = 'PAID' WHERE id = ?", created.body.id);
    const unverified = await call('GET', `/payment-links/public/${code}`);
    assert.equal(unverified.status, 410);
    assert.equal(unverified.body.error.code, 'LINK_UNAVAILABLE');
  });
});

describe('FRENTE 2 · OTP honesto y topes de SMS', () => {
  test('en producción sin Twilio/Meta devuelve 502 OTP_DELIVERY_FAILED y no crea fila en phone_otps', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      KUOTA_SANDBOX: '0',
      WHATSAPP_PHONE_NUMBER_ID: undefined,
      WHATSAPP_ACCESS_TOKEN: undefined,
      TWILIO_ACCOUNT_SID: undefined,
      TWILIO_AUTH_TOKEN: undefined,
      TWILIO_FROM_NUMBER: undefined
    });
    try {
      const phone = '922000201';
      const r = await call('POST', '/onboarding/otp/send', { phone, purpose: 'REGISTER', channel: 'WHATSAPP' });
      assert.equal(r.status, 502);
      assert.equal(r.body.error.code, 'OTP_DELIVERY_FAILED');

      const otpRows = await db.all('SELECT id FROM public.phone_otps WHERE phone = ?', `+51${phone}`);
      assert.equal(otpRows.length, 0, 'no debe crear registro en phone_otps si falló la entrega');

      const logRows = await db.all<{ delivered: boolean; error_code: string }>(
        'SELECT delivered, error_code FROM public.otp_send_log WHERE phone = ?',
        `+51${phone}`
      );
      assert.equal(logRows.length, 1);
      assert.equal(logRows[0].delivered, false);
    } finally {
      restore();
    }
  });

  test('intento inmediato (<60s) devuelve 429 OTP_COOLDOWN e intento 6 en una hora devuelve 429 OTP_HOURLY_CAP', async () => {
    const phone = '922000202';
    const e164 = `+51${phone}`;

    const first = await call('POST', '/onboarding/otp/send', { phone, purpose: 'REGISTER', channel: 'WHATSAPP' });
    assert.equal(first.status, 201);
    assert.equal(first.body.simulated, true);
    assert.equal(first.body.delivered, false);

    // Segundo intento inmediato (< 60s) -> 429 OTP_COOLDOWN
    const tooFast = await call('POST', '/onboarding/otp/send', { phone, purpose: 'REGISTER', channel: 'WHATSAPP' });
    assert.equal(tooFast.status, 429);
    assert.equal(tooFast.body.error.code, 'OTP_COOLDOWN');

    // Simular 4 envíos adicionales en la última hora (con >60s de antigüedad) => total 5 en la hora
    for (let i = 1; i <= 4; i++) {
      const ts = new Date(Date.now() - (i + 2) * 60_000).toISOString();
      await db.run(
        "INSERT INTO public.otp_send_log (id, phone, ip, purpose, provider, delivered, error_code, cost_usd_micros, created_at) VALUES (?, ?, '127.0.0.1', 'REGISTER', 'SANDBOX', FALSE, 'SIMULATED_SANDBOX', 0, ?)",
        `osl_h_${i}_${crypto.randomBytes(4).toString('hex')}`,
        e164,
        ts
      );
    }
    // Envejecer el 1er envío >60s para que no dispare cooldown sino el tope horario
    await db.run(
      'UPDATE public.otp_send_log SET created_at = ? WHERE phone = ? AND created_at > ?',
      new Date(Date.now() - 120_000).toISOString(),
      e164,
      new Date(Date.now() - 60_000).toISOString()
    );

    // Intento #6 en la misma hora -> 429 OTP_HOURLY_CAP
    const sixth = await call('POST', '/onboarding/otp/send', { phone, purpose: 'REGISTER', channel: 'WHATSAPP' });
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.error.code, 'OTP_HOURLY_CAP');
  });

  test('WHATSAPP_OTP_SMS_FALLBACK=0 por defecto y errores Meta 190/132001/131047/100 jamás caen a SMS', async () => {
    let twilioCalls = 0;
    const origFetch = globalThis.fetch;
    const metaCodes = [190, 132001, 131047, 100];
    let currentCode = 190;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('graph.facebook.com')) {
        return new Response(JSON.stringify({ error: { code: currentCode, message: `Meta error ${currentCode}` } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('api.twilio.com')) {
        twilioCalls += 1;
        return new Response(JSON.stringify({ sid: 'SM_TEST_123' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return origFetch(input as any, init);
    }) as typeof fetch;

    const restore = withEnv({
      NODE_ENV: 'production',
      WHATSAPP_PHONE_NUMBER_ID: '10987654321',
      WHATSAPP_ACCESS_TOKEN: 'EAALIVE_TEST_TOKEN',
      TWILIO_ACCOUNT_SID: 'AC_TEST',
      TWILIO_AUTH_TOKEN: 'AUTH_TEST',
      TWILIO_FROM_NUMBER: '+15550001111',
      WHATSAPP_OTP_SMS_FALLBACK: '1'
    });
    try {
      for (const code of metaCodes) {
        currentCode = code;
        const r = await sendOtpMessage('+51922000203', '123456', 'WHATSAPP');
        assert.equal(r.delivered, false);
        assert.equal(r.provider, 'META_WHATSAPP');
        assert.equal(r.error_code, code, `debe devolver el error real de Meta ${code}`);
      }
      assert.equal(twilioCalls, 0, 'jamás debe llamar a Twilio para errores 190/132001/131047/100');

      // Con error real de entrega (500) y WHATSAPP_OTP_SMS_FALLBACK=1 SÍ cae a SMS
      currentCode = 500;
      const fallback = await sendOtpMessage('+51922000203', '123456', 'WHATSAPP');
      assert.equal(fallback.delivered, true);
      assert.equal(fallback.provider, 'TWILIO_SMS');
      assert.equal(twilioCalls, 1);

      // Con WHATSAPP_OTP_SMS_FALLBACK=0 incluso un error 500 NO cae a SMS
      process.env.WHATSAPP_OTP_SMS_FALLBACK = '0';
      const noFallback = await sendOtpMessage('+51922000203', '123456', 'WHATSAPP');
      assert.equal(noFallback.delivered, false);
      assert.equal(noFallback.provider, 'META_WHATSAPP');
      assert.equal(twilioCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
      restore();
    }
  });

  test('presupuesto diario SMS (KUOTA_SMS_DAILY_BUDGET_USD) detiene el envío y alerta al webhook operativo', async () => {
    const alerts: Json[] = [];
    const alertSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try { alerts.push(JSON.parse(raw)); } catch { /* ignore */ }
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => alertSrv.listen(0, '127.0.0.1', () => r()));
    const alertPort = (alertSrv.address() as AddressInfo).port;

    let twilioCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.twilio.com')) {
        twilioCalls += 1;
        return new Response(JSON.stringify({ sid: 'SM_BUDGET_TEST' }), { status: 201 });
      }
      return origFetch(input as any, init);
    }) as typeof fetch;

    const restore = withEnv({
      KUOTA_SMS_DAILY_BUDGET_USD: '0.05', // Menor que 1 SMS ($0.06)
      KUOTA_SMS_UNIT_COST_USD: '0.06',
      KUOTA_OPS_ALERT_WEBHOOK_URL: `http://127.0.0.1:${alertPort}/alert`,
      TWILIO_ACCOUNT_SID: 'AC_TEST',
      TWILIO_AUTH_TOKEN: 'AUTH_TEST',
      TWILIO_FROM_NUMBER: '+15550001111'
    });
    try {
      const r = await sendOtpMessage('+51922000209', '654321', 'SMS');
      assert.equal(r.delivered, false);
      assert.equal(r.error_code, 'SMS_BUDGET_EXCEEDED');
      assert.equal(twilioCalls, 0, 'no debe salir a Twilio cuando se alcanza el presupuesto diario');

      // Esperar entrega del webhook asíncrono
      await new Promise((res) => setTimeout(res, 150));
      assert.ok(alerts.some((a) => a.event === 'SMS_DAILY_BUDGET_REACHED'), 'debe alertar al webhook operativo');
    } finally {
      globalThis.fetch = origFetch;
      alertSrv.close();
      restore();
    }
  });
});

describe('FRENTE 3 · Identidad en dos niveles y límites que la respeten', () => {
  test('tierOf lee identity_level (no kyc_status) y el texto honesto existe verbatim en los 3 sitios', () => {
    assert.equal(tierOf({ id: 'm0', business_name: null, kyc_status: 'APPROVED', user_id: null, session_id: null, ruc: null, city: null, identity_level: 0 }), 'UNVERIFIED');
    assert.equal(tierOf({ id: 'm1', business_name: null, kyc_status: 'PENDING', user_id: null, session_id: null, ruc: null, city: null, identity_level: 1 }), 'BASIC');
    assert.equal(tierOf({ id: 'm2', business_name: null, kyc_status: 'PENDING', user_id: null, session_id: null, ruc: null, city: null, identity_level: 2 }), 'EXTENDED');

    const exactText =
      'El nivel 1 no prueba que la persona esté viva frente a la cámara. Una foto del DNI puede superarlo. Por eso el nivel 1 no puede pedir crédito ni cobrar por encima de los topes básicos.';
    const limitsSrc = fs.readFileSync(new URL('../src/security/limits.ts', import.meta.url), 'utf8');
    const idDoc = fs.readFileSync(new URL('../../docs/IDENTIDAD-NIVELES.md', import.meta.url), 'utf8');
    const decDoc = fs.readFileSync(new URL('../../docs/DECISIONES-LANZAMIENTO.md', import.meta.url), 'utf8');
    assert.ok(limitsSrc.includes(exactText), 'limits.ts debe incluir el texto exacto');
    assert.ok(idDoc.includes(exactText), 'docs/IDENTIDAD-NIVELES.md debe incluir el texto exacto');
    assert.ok(decDoc.includes(exactText), 'docs/DECISIONES-LANZAMIENTO.md debe incluir el texto exacto');
  });

  test('nivel 0 no cobra ni recibe crédito; nivel 1 cobra dentro del tope y no recibe crédito; nivel 2 sí cobra ampliado y recibe crédito', async () => {
    const m0 = await seedMerchant({ id: 'mer_lvl0', phone: '933000300', dni: '43300300', identityLevel: 0 });
    const m1 = await seedMerchant({ id: 'mer_lvl1', phone: '933000301', dni: '43300301', identityLevel: 1 });
    const m2 = await seedMerchant({ id: 'mer_lvl2', phone: '933000302', dni: '43300302', identityLevel: 2 });

    // Nivel 0: no puede crear link de cobro (403 IDENTITY_LEVEL_REQUIRED) ni pedir crédito (403)
    const l0 = await call(
      'POST',
      '/payment-links',
      { amount_cents: 2000, concept: 'Nivel 0' },
      { ...m0.bearer, 'Idempotency-Key': 'idem_lvl0_link_001' }
    );
    assert.equal(l0.status, 403);
    assert.equal(l0.body.error.code, 'IDENTITY_LEVEL_REQUIRED');

    const c0 = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: PIN, idempotency_key: 'idem_lvl0_cred_01' },
      m0.bearer
    );
    assert.equal(c0.status, 403);
    assert.equal(c0.body.error.code, 'IDENTITY_LEVEL_2_REQUIRED');

    // Nivel 1: cobra dentro del tope (S/ 500 <= S/ 1,000), bloqueado por encima (S/ 1,500) y sin crédito
    const l1Ok = await call(
      'POST',
      '/payment-links',
      { amount_cents: 40_000, concept: 'Nivel 1 ok' },
      { ...m1.bearer, 'Idempotency-Key': 'idem_lvl1_link_001' }
    );
    assert.equal(l1Ok.status, 201, JSON.stringify(l1Ok.body));

    const l1Over = await call(
      'POST',
      '/payment-links',
      { amount_cents: 150_000, concept: 'Nivel 1 exceso' },
      { ...m1.bearer, 'Idempotency-Key': 'idem_lvl1_link_002' }
    );
    assert.equal(l1Over.status, 422);
    assert.equal(l1Over.body.error.code, 'LIMIT_PER_TX');

    const c1 = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: PIN, idempotency_key: 'idem_lvl1_cred_01' },
      m1.bearer
    );
    assert.equal(c1.status, 403);
    assert.equal(c1.body.error.code, 'IDENTITY_LEVEL_2_REQUIRED');

    // Nivel 2: cobra por encima de S/ 1,000 (con step-up si aplica) y recibe crédito (201)
    let l2 = await call(
      'POST',
      '/payment-links',
      { amount_cents: 150_000, concept: 'Nivel 2 ampliado' },
      { ...m2.bearer, 'Idempotency-Key': 'idem_lvl2_link_001' }
    );
    if (l2.status === 403 && l2.body.error?.code === 'STEP_UP_REQUIRED') {
      const su = await call('POST', '/auth/step-up', { pin: PIN, action: l2.body.error.step_up.action, params: l2.body.error.step_up.params }, m2.bearer);
      assert.equal(su.status, 201);
      l2 = await call(
        'POST',
        '/payment-links',
        { amount_cents: 150_000, concept: 'Nivel 2 ampliado' },
        { ...m2.bearer, 'Idempotency-Key': 'idem_lvl2_link_002', 'X-Step-Up-Token': su.body.step_up_token }
      );
    }
    assert.equal(l2.status, 201, JSON.stringify(l2.body));

    const c2 = await call(
      'POST',
      '/credit/purchases',
      { provider_id: 'prov_donlucho', total_cents: 20_000, installments: 3, pin: PIN, idempotency_key: 'idem_lvl2_cred_01' },
      m2.bearer
    );
    assert.equal(c2.status, 201, JSON.stringify(c2.body));
    assert.ok(c2.body.purchase_id);
  });
});

describe('FRENTE 4 · Topes de gasto por servicio, alertas al 80% y /internal/costs', () => {
  test('al llegar al tope de WhatsApp/Gemini/Didit devuelve 429 sin salir a la red, dispara alerta al 80% y /internal/costs reporta con X-Admin-Token', async () => {
    await db.run('DELETE FROM public.usage_counters');

    const alerts: Json[] = [];
    const alertSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        try { alerts.push(JSON.parse(raw)); } catch { /* ignore */ }
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => alertSrv.listen(0, '127.0.0.1', () => r()));
    const alertPort = (alertSrv.address() as AddressInfo).port;

    let waNetCalls = 0;
    let gemNetCalls = 0;
    let diditNetCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('graph.facebook.com')) {
        waNetCalls += 1;
        return new Response(JSON.stringify({ messages: [{ id: `wamid_${waNetCalls}` }] }), { status: 200 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        gemNetCalls += 1;
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 });
      }
      if (url.includes('verification.didit.me')) {
        diditNetCalls += 1;
        return new Response(JSON.stringify({ session_id: `sid_${diditNetCalls}`, url: 'https://didit.example', status: 'Not Started' }), { status: 201 });
      }
      return origFetch(input as any, init);
    }) as typeof fetch;

    const restore = withEnv({
      KUOTA_CAP_WHATSAPP_DAY: '2',
      KUOTA_CAP_GEMINI_DAY: '1',
      KUOTA_CAP_DIDIT_DAY: '1',
      KUOTA_OPS_ALERT_WEBHOOK_URL: `http://127.0.0.1:${alertPort}/ops`,
      WHATSAPP_PHONE_NUMBER_ID: '10987654321',
      WHATSAPP_ACCESS_TOKEN: 'EAALIVE_CAP_TEST',
      GEMINI_API_KEY: 'AIzaSyTestKeyForCapEnforcement123456',
      DIDIT_API_KEY: 'sk_test_didit_cap',
      DIDIT_WORKFLOW_ID: 'wf_test_cap'
    });

    try {
      // 1. WhatsApp: 2 llamadas OK (la 2da alcanza 100% >= 80% y dispara alerta), 3ra -> 429 sin red
      const w1 = await sendWhatsAppText('+51944000401', 'Hola 1', undefined, { merchantId: 'mer_cap_01' });
      assert.equal(w1.delivered, true);
      const w2 = await sendWhatsAppText('+51944000401', 'Hola 2', undefined, { merchantId: 'mer_cap_01' });
      assert.equal(w2.delivered, true);
      assert.equal(waNetCalls, 2);

      await assert.rejects(
        () => sendWhatsAppText('+51944000401', 'Hola 3 bloqueado', undefined, { merchantId: 'mer_cap_01' }),
        (err: any) => err instanceof UsageCapExceededError && err.status === 429
      );
      assert.equal(waNetCalls, 2, 'la llamada bloqueada por 429 NO debe salir a la red');

      // Con credenciales propias del comercio, NO consume cuota de plataforma y sí sale
      const wOwn = await sendWhatsAppText(
        '+51944000401',
        'Hola propio',
        { phoneNumberId: '999888777', accessToken: 'EAAMERCHANT_OWN_TOKEN' },
        { merchantId: 'mer_cap_01', ownCredentials: true }
      );
      assert.equal(wOwn.delivered, true);
      assert.equal(waNetCalls, 3);

      // 2. Gemini: 1 llamada OK, 2da -> 429 sin red
      const g1 = await callGeminiWithPool({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }], merchantId: 'mer_cap_01' });
      assert.ok(g1?.json?.ok);
      assert.equal(gemNetCalls, 1);
      await assert.rejects(
        () => callGeminiWithPool({ contents: [{ role: 'user', parts: [{ text: 'ping 2' }] }], merchantId: 'mer_cap_01' }),
        (err: any) => err instanceof UsageCapExceededError && err.status === 429
      );
      assert.equal(gemNetCalls, 1, 'Gemini bloqueado por 429 NO sale a la red');

      // 3. Didit: 1 llamada OK, 2da -> 429 sin red
      const d1 = await didit.createSession({ vendor_data: 'v1', merchantId: 'mer_cap_01' });
      assert.equal(d1.session_id, 'sid_1');
      assert.equal(diditNetCalls, 1);
      await assert.rejects(
        () => didit.createSession({ vendor_data: 'v2', merchantId: 'mer_cap_01' }),
        (err: any) => err instanceof UsageCapExceededError && err.status === 429
      );
      assert.equal(diditNetCalls, 1, 'Didit bloqueado por 429 NO sale a la red');

      // 4. Endpoint HTTP WhatsApp devuelve 429 al llegar al tope
      const mCap = await seedMerchant({ id: 'mer_cap_http', phone: '944000499', dni: '44400499', identityLevel: 1 });
      const waHttp = await call('POST', '/agent/whatsapp/test', { to_phone: '944000401' }, mCap.bearer);
      assert.equal(waHttp.status, 429);

      // 5. GET /api/v1/internal/costs con X-Admin-Token devuelve gasto del día y del mes por servicio y comercio
      const costs = await call('GET', '/internal/costs', undefined, { 'X-Admin-Token': secrets.adminToken });
      assert.equal(costs.status, 200, JSON.stringify(costs.body));
      assert.equal(costs.body.today.services.WHATSAPP.count, 2);
      assert.equal(costs.body.today.services.GEMINI.count, 1);
      assert.equal(costs.body.today.services.DIDIT.count, 1);
      assert.ok(costs.body.month_to_date.total_cost_usd_micros > 0);
      assert.ok(costs.body.today.by_merchant.some((row: any) => row.merchant_id === 'mer_cap_01'));

      // Alerta 80% disparada al webhook operativo
      await new Promise((res) => setTimeout(res, 150));
      assert.ok(alerts.some((a) => a.event === 'SERVICE_USAGE_80_PCT' && a.service === 'WHATSAPP'), 'debe alertar al 80%');
    } finally {
      globalThis.fetch = origFetch;
      alertSrv.close();
      restore();
    }
  });
});

describe('FRENTE 5 · Apagar módulos fuera de lanzamiento y Nubefact interno', () => {
  test('en producción los 8 módulos apagados devuelven 503 FEATURE_OFF, /public/features los oculta y Agentic Commerce sigue encendido', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      KUOTA_SANDBOX: '0',
      KUOTA_PAY_BASE_URL: 'https://app.kuota.pro/pay',
      DIDIT_WEBHOOK_SECRET: 'prod_didit_secret_test_12345678901234567890',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: '{"client_email":"test@example.com","private_key":"k"}',
      KUOTA_CORS_ORIGINS: 'https://app.kuota.pro',
      KUOTA_FEATURE_CX_VOICE: undefined,
      KUOTA_FEATURE_OPENPAY: undefined,
      KUOTA_FEATURE_OPENWA: undefined,
      KUOTA_FEATURE_FACE_MATCH: undefined,
      KUOTA_FEATURE_TIKTOK: undefined,
      KUOTA_FEATURE_OFFICE: undefined,
      KUOTA_FEATURE_ARCHIFY: undefined,
      KUOTA_FEATURE_CREDIT: undefined
    });
    try {
      const prodSrv = await startServer();
      try {
        const feat = await callAt(prodSrv.base, 'GET', '/public/features');
        assert.equal(feat.status, 200);
        assert.equal(feat.body.features.agentic_commerce, true);
        for (const k of ['cx_voice', 'openpay', 'openwa', 'face_match', 'tiktok', 'office', 'archify', 'credit']) {
          assert.equal(feat.body.features[k], false, `bandera ${k} debe ser false en producción`);
        }

        for (const [method, endpoint] of [
          ['GET', '/credit/line'],
          ['GET', '/cx/overview'],
          ['POST', '/webhooks/openpay'],
          ['GET', '/openwa/status'],
          ['GET', '/face-match/status'],
          ['GET', '/tiktok/status'],
          ['GET', '/office/overview'],
          ['GET', '/archify/audits']
        ] as const) {
          const r = await callAt(prodSrv.base, method, endpoint);
          assert.equal(r.status, 503, `${endpoint} debe devolver 503`);
          assert.equal(r.body.error.code, 'FEATURE_OFF', `${endpoint} debe devolver FEATURE_OFF`);
          assert.ok(typeof r.body.error.message === 'string' && r.body.error.message.includes('desactivado'));
        }

        // Agentic Commerce sigue prendido (/.well-known/ucp)
        const ucp = await fetch(`${prodSrv.origin}/.well-known/ucp`);
        assert.equal(ucp.status, 200);
      } finally {
        prodSrv.srv.close();
      }
    } finally {
      restore();
    }
  });

  test('Nubefact vacío emite comprobante interno marcado is_internal=true sin romper boleta ni numeración', async () => {
    const restore = withEnv({ NUBEFACT_API_URL: '', NUBEFACT_API_TOKEN: '' });
    try {
      const em = await emitElectronicBoleta({
        merchantRuc: '20601234561',
        merchantName: 'Bodega Interna SAC',
        series: 'B099',
        correlative: 1,
        concept: 'Venta interna',
        amountCents: 11800,
        issuedAtIso: new Date().toISOString()
      });
      assert.equal(em.provider, 'INTERNAL');
      assert.equal(em.is_internal, true);
      assert.equal(em.sunat_accepted, false);
      assert.equal(em.status, 'COMPROBANTE_INTERNO');

      const m = await seedMerchant({ id: 'mer_f5_int', phone: '955000501', dni: '45500501', identityLevel: 2 });
      const b1 = `bol_int_1_${crypto.randomBytes(4).toString('hex')}`;
      const b2 = `bol_int_2_${crypto.randomBytes(4).toString('hex')}`;
      for (const [id, corr] of [[b1, 1], [b2, 2]] as const) {
        await db.run(
          `INSERT INTO public.electronic_receipts
           (id, merchant_id, receipt_type, series, correlative, number, concept, amount_cents, igv_cents, currency, issuer_ruc, issuer_name, provider_status, sunat_hash, ose_provider, sunat_accepted, sent_via_whatsapp, issued_at)
           VALUES (?, ?, 'BOLETA', 'B099', ?, ?, 'Prueba', 11800, 1800, 'PEN', '10455005011', 'Tienda', ?, ?, ?, FALSE, FALSE, ?)`,
          id,
          m.id,
          corr,
          `B099-00000${corr}`,
          em.status,
          em.sunat_hash,
          em.provider,
          new Date().toISOString()
        );
      }
      const saved = await db.all<{ number: string; is_internal: boolean }>(
        'SELECT number, is_internal FROM public.electronic_receipts WHERE merchant_id = ? ORDER BY correlative ASC',
        m.id
      );
      assert.deepEqual(saved, [
        { number: 'B099-000001', is_internal: true },
        { number: 'B099-000002', is_internal: true }
      ]);
    } finally {
      restore();
    }
  });
});

describe('FRENTE 6 · Una sola fuente de verdad (Express solo Studio/portales sin escrituras de dinero)', () => {
  test('documenta docs/BACKEND-DE-PRODUCCION.md, advierte si la app móvil apunta a Express y bloquea escrituras cruzadas de dinero', async () => {
    const doc = fs.readFileSync(new URL('../../docs/BACKEND-DE-PRODUCCION.md', import.meta.url), 'utf8');
    assert.ok(doc.includes('kuota-app-production.up.railway.app/api/v1'));
    assert.ok(doc.includes('PostgreSQL 18'));
    assert.ok(doc.includes('Supabase'));

    const logs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    const restore = withEnv({
      KUOTA_EXPRESS_PORTAL_ONLY: '1',
      KUOTA_MOBILE_API_BASE: 'https://kuota-studio.vercel.app/api/v1'
    });
    try {
      const portalSrv = await startServer();
      try {
        assert.ok(logs.some((l) => l.includes('express_mobile_app_misrouted')), 'arranque debe loguear advertencia crítica');

        // Tráfico móvil hacia Express registra advertencia crítica
        await callAt(portalSrv.base, 'GET', '/health', undefined, { Origin: 'capacitor://localhost' });
        assert.ok(logs.some((l) => l.includes('express_mobile_app_traffic_detected')));

        // Escritura de dinero en Express queda bloqueada con 503 EXPRESS_MONEY_WRITE_BLOCKED
        const blocked = await callAt(portalSrv.base, 'POST', '/webhooks/360pay', { event: 'PAYMENT_PAID' });
        assert.equal(blocked.status, 503);
        assert.equal(blocked.body.error.code, 'EXPRESS_MONEY_WRITE_BLOCKED');
      } finally {
        portalSrv.srv.close();
      }
    } finally {
      console.error = origErr;
      restore();
    }
  });
});
