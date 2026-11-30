// Agregar RUC: módulo 11 y estado ACTIVO.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';


const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-ruc-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases, db } = await import('../src/db/database.js');
const { resetRateLimits } = await import('../src/security/guards.js');

let base = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;
before(async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const PIN = '582947';
async function merchant(dni: string, fullName: string, phone: string) {
  const device = 'ruc_dev_' + crypto.randomBytes(4).toString('hex');
  const sid = (await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: device, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' })).body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: fullName, phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Tienda ' + dni });
  await call('PUT', `/onboarding/sessions/${sid}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/complete`, { business_name: 'Tienda ' + dni, phone })).status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN })).status, 200);
  const login = await call('POST', '/auth/sessions', { pin: PIN, phone: `+51${phone}`, device_id: device });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  return { 'X-Merchant-Id': login.body.merchant_id, 'X-Merchant-Token': login.body.identity_token, 'X-Device-Id': device } as Record<string, string>;
}

const { isRucChecksumValid } = await import('../src/services/ruc.js');

const VALID = '20392817264';
const INACTIVE = '20555000121';

describe('RUC: dígito verificador', () => {
  test('módulo 11 y prefijo', () => {
    assert.equal(isRucChecksumValid(VALID), true);
    assert.equal(isRucChecksumValid(VALID.slice(0, 10) + String((Number(VALID[10]) + 1) % 10)), false, 'dígito verificador alterado');
    assert.equal(isRucChecksumValid('20100047218'), true);
    assert.equal(isRucChecksumValid('20-100.047 218'), true, 'tolera separadores');
    assert.equal(isRucChecksumValid('30' + VALID.slice(2)), false, 'prefijo no válido');
    assert.equal(isRucChecksumValid('2010004721'), false, '10 dígitos');
    assert.equal(isRucChecksumValid('abcdefghijk'), false);
    assert.equal(isRucChecksumValid(''), false);
  });
});

describe('Agregar RUC: validación en el servidor', () => {
  test('rechaza dígito verificador inválido y RUC no ACTIVO; acepta uno válido', async () => {
    resetRateLimits();
    const me = await merchant('73300100', 'SALAS ORTIZ ELSA', '930300100');
    const typo = VALID.slice(0, 10) + String((Number(VALID[10]) + 1) % 10);

    for (const call_ of [() => call('GET', `/merchants/me/ruc/lookup/${typo}`, undefined, me), () => call('POST', '/merchants/me/ruc', { ruc: typo }, me)]) {
      const r = await call_();
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, 'RUC_INVALID');
    }

    await db.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES (?, 'EMPRESA DE BAJA SAC', 'SOCIEDAD ANONIMA CERRADA', 'BAJA DE OFICIO', 'HABIDO', utc_now_text())").run(INACTIVE);
    const look = await call('GET', `/merchants/me/ruc/lookup/${INACTIVE}`, undefined, me);
    assert.equal(look.status, 422, JSON.stringify(look.body));
    assert.equal(look.body.error.code, 'RUC_NOT_ACTIVE');
    const add = await call('POST', '/merchants/me/ruc', { ruc: INACTIVE }, me);
    assert.equal(add.status, 422);
    assert.equal(add.body.error.code, 'RUC_NOT_ACTIVE');
    const access = await call('GET', '/merchants/me/profile-access', undefined, me);
    assert.equal(access.body.ruc_verified, false, 'un RUC no activo no se guarda');
    assert.equal(access.body.next_step, 'ADD_RUC');

    await db.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20392817264', 'COMERCIAL DEL CENTRO S.R.L.', 'SOCIEDAD COMERCIAL DE RESP. LTDA.', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    const ok = await call('GET', `/merchants/me/ruc/lookup/${VALID}`, undefined, me);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});
