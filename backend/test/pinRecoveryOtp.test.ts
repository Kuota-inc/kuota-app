// Recuperación de PIN por OTP: el código nunca puede viajar en la respuesta HTTP de producción.
// Regresión del hallazgo de auditoría: con KUOTA_SANDBOX=1 activo en producción, /auth/pin/recover/otp/start
// devolvía dev_code y cualquiera con el celular del comercio podía tomar la cuenta.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-otp-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases } = await import('../src/db/database.js');
const { resetRateLimits } = await import('../src/security/guards.js');
const { shouldExposeOtpCode } = await import('../src/routes/security/pinRecovery.routes.js');

let base = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;

before(async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

const PIN = '739164';

async function register(phone: string, dni: string) {
  const s = await call('POST', '/onboarding/sessions', {
    role: 'MERCHANT',
    device_id: 'otp_test_device_01',
    accepted_terms_version: '2026.1',
    accepted_privacy_version: '2026.1'
  });
  const id = s.body.session_id as string;
  await call('POST', `/onboarding/sessions/${id}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: 'QA OTP', phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${id}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Bodega OTP' });
  await call('PUT', `/onboarding/sessions/${id}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  const done = await call('POST', `/onboarding/sessions/${id}/complete`, { business_name: 'Bodega OTP', phone });
  assert.equal(done.status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${id}/security-pin`, { pin: PIN })).status, 200);
}

beforeEach(async () => {
  await resetRateLimits();
});

describe('OTP de recuperación: el código no sale en producción', () => {
  test('en producción no se expone, con sandbox y sin sandbox', () => {
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'production', isProd: true, sandboxEnabled: true }), false, 'prod + sandbox');
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'production', isProd: true, sandboxEnabled: false }), false, 'prod sin sandbox');
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'production', isProd: false, sandboxEnabled: true }), false, 'NODE_ENV production manda');
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'production', isProd: false, sandboxEnabled: false }), false, 'NODE_ENV production sin sandbox');
  });

  test('fuera de producción se expone para poder probar el flujo', () => {
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'test', isProd: false, sandboxEnabled: true }), true);
    assert.equal(shouldExposeOtpCode({ nodeEnv: 'development', isProd: false, sandboxEnabled: false }), true);
    assert.equal(shouldExposeOtpCode({ nodeEnv: undefined, isProd: false, sandboxEnabled: false }), true);
  });

  test('la ruta decide con shouldExposeOtpCode y no con la bandera de sandbox', () => {
    const src = fs.readFileSync(new URL('../src/routes/security/pinRecovery.routes.ts', import.meta.url), 'utf8');
    assert.ok(/const exposeCode = shouldExposeOtpCode\(/.test(src), 'la ruta debe usar shouldExposeOtpCode para decidir');
    assert.ok(!/exposeCode\s*=\s*[^;]*config\.sandboxEnabled\s*\|\|/.test(src), 'sandbox no puede habilitar dev_code');
  });

  test('en entorno de test la ruta entrega el código en modo simulado honesto (delivered: false, simulated: true)', async () => {
    await register('930000301', '73000301');
    const r = await call('POST', '/auth/pin/recover/otp/start', { phone: '+51930000301', channel: 'WHATSAPP' });
    assert.equal(r.status, 201);
    assert.equal(typeof r.body.dev_code, 'string', 'fuera de producción el código viaja para poder probar');
    assert.match(String(r.body.dev_code), /^\d{6}$/);
    assert.equal(r.body.delivered, false, 'sin Twilio ni Meta real, delivered debe ser false');
    assert.equal(r.body.simulated, true, 'sin proveedor real, simulated debe ser true');
    assert.equal(r.body.delivery_provider, 'SANDBOX', 'fuera de producción el envío es simulado, no real');
  });

  test('un teléfono inválido no genera OTP ni filtra nada', async () => {
    const r = await call('POST', '/auth/pin/recover/otp/start', { phone: '123' });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'PHONE_INVALID');
    assert.equal(r.body.dev_code, undefined);
  });
});
