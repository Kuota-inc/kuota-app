// Ingesta del listener de Yape/Plin: idempotente, con tope de score y sin crear ventas verificadas.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-ingest-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases } = await import('../src/db/database.js');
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
  const device = 'ingest_dev_' + crypto.randomBytes(4).toString('hex');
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
const ev = (id: string, extra: Json = {}) => ({ client_id: id, source: 'YAPE', amount_cents: 1000, payer_name: 'Juan Pérez', operation_ref: null, device_ts: new Date().toISOString(), ...extra });

describe('Ingesta del listener', () => {
  test('captura_pagos del score cuenta días con abonos capturados, no avisos', async () => {
    const { captureScoreFromDays } = await import('../src/services/scoring.service.js');
    assert.equal(captureScoreFromDays(0), 0);
    assert.equal(captureScoreFromDays(3), 15);
    assert.equal(captureScoreFromDays(40), 50, 'tope 50');
    resetRateLimits();
    const me = await merchant('73200090', 'QUISPE ROJAS LUZ MARIA', '930200090');
    const before = await call('GET', '/credit/score/me', undefined, me);
    assert.equal(before.body.captura_pagos, 0);
    await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_cccccccc_1'), ev('ntf_cccccccc_2', { amount_cents: 3300, payer_name: 'Rosa' })] }, me);
    const after = await call('GET', '/credit/score/me', undefined, me);
    assert.equal(after.body.captura_pagos, 5, 'dos avisos el mismo día valen un solo día');
  });


  test('crea ventas declaradas y reenviar el mismo aviso no duplica', async () => {
    resetRateLimits();
    const me = await merchant('73200001', 'PEREZ GOMEZ MARIA ELENA', '930200001');
    const first = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_aaaaaaaa_1'), ev('ntf_bbbbbbbb_2', { amount_cents: 2550, payer_name: 'Ana' })] }, me);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.results.map((r: Json) => r.status), ['CREATED', 'CREATED']);
    const again = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_aaaaaaaa_1'), ev('ntf_bbbbbbbb_2', { amount_cents: 2550, payer_name: 'Ana' })] }, me);
    assert.deepEqual(again.body.results.map((r: Json) => r.status), ['DUPLICATE', 'DUPLICATE']);
    const list = await call('GET', '/merchants/me/sales', undefined, me);
    assert.equal(list.body.length, 2);
    assert.ok(list.body.every((s: Json) => s.verified === 0 || s.verified === false), 'una notificación nunca es venta verificada');
    assert.ok(list.body.some((s: Json) => s.concept.includes('Ana')));
  });

  test('el mismo número de operación es el mismo pago aunque cambie el aviso', async () => {
    resetRateLimits();
    const me = await merchant('73200002', 'QUISPE MAMANI LUIS ALBERTO', '930200002');
    const a = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_cccccccc_1', { operation_ref: 'OP4521879' })] }, me);
    const b = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_dddddddd_9', { operation_ref: 'OP4521879' })] }, me);
    assert.equal(a.body.results[0].status, 'CREATED');
    assert.equal(b.body.results[0].status, 'DUPLICATE');
  });

  test('un aviso repetido en segundos (mismo monto y pagador) cuenta una vez', async () => {
    resetRateLimits();
    const me = await merchant('73200003', 'RAMOS DIAZ ANA', '930200003');
    const a = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_eeeeeeee_1')] }, me);
    const b = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_ffffffff_2')] }, me);
    assert.equal(a.body.results[0].status, 'CREATED');
    assert.equal(b.body.results[0].status, 'DUPLICATE');
  });

  test('rechaza montos, orígenes e identificadores inválidos sin tumbar el lote', async () => {
    resetRateLimits();
    const me = await merchant('73200004', 'SOTO RIOS PEDRO', '930200004');
    const r = await call('POST', '/merchants/me/sales/ingest', {
      events: [ev('ntf_gggggggg_1', { amount_cents: 0 }), ev('ntf_hhhhhhhh_1', { amount_cents: 12.5 }), ev('ntf_iiiiiiii_1', { source: 'MANUAL' }), ev('x'), ev('ntf_jjjjjjjj_1', { amount_cents: 700, payer_name: 'Luz' })]
    }, me);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.results.map((x: Json) => x.status), ['REJECTED', 'REJECTED', 'REJECTED', 'REJECTED', 'CREATED']);
  });

  test('pide entre 1 y 50 avisos y exige la sesión del dispositivo', async () => {
    resetRateLimits();
    const me = await merchant('73200005', 'LUNA VEGA CARLOS', '930200005');
    assert.equal((await call('POST', '/merchants/me/sales/ingest', { events: [] }, me)).status, 422);
    assert.equal((await call('POST', '/merchants/me/sales/ingest', { events: Array.from({ length: 51 }, (_, i) => ev(`ntf_kkkkkkkk_${i}`)) }, me)).status, 422);
    assert.equal((await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_llllllll_1')] }, { ...me, 'X-Merchant-Token': 'A'.repeat(43) })).status, 401);
  });

  test('no se ve la venta de otro comercio y el score tiene tope diario', async () => {
    resetRateLimits();
    const a = await merchant('73200006', 'DIAZ CASTRO ROSA', '930200006');
    const b = await merchant('73200007', 'VEGA LIMA JORGE', '930200007');
    const batch = Array.from({ length: 25 }, (_, i) => ev(`ntf_mmmmmmmm_${i}`, { amount_cents: 1000 + i, payer_name: `Cliente ${String.fromCharCode(65 + i)}` }));
    const before = (await call('GET', '/merchants/me/score', undefined, a)).body.score;
    const r = await call('POST', '/merchants/me/sales/ingest', { events: batch }, a);
    assert.equal(r.body.created, 25);
    const after = (await call('GET', '/merchants/me/score', undefined, a)).body.score;
    assert.ok(after - before <= 40, `el score subió ${after - before}: el tope diario son 20 avisos x 2 puntos`);
    const same = await call('POST', '/merchants/me/sales/ingest', { events: [ev('ntf_mmmmmmmm_0')] }, b);
    assert.equal(same.body.results[0].status, 'CREATED', 'el client_id es por comercio');
    assert.equal((await call('GET', '/merchants/me/sales', undefined, b)).body.length, 1);
  });
});
