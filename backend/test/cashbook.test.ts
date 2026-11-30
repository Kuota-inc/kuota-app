// Cuaderno digital: egresos y balance.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';


const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-cashbook-'));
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
  const device = 'cashbook_dev_' + crypto.randomBytes(4).toString('hex');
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

const { parseExpense } = await import('../src/services/cashbook.js');

describe('Validación de egresos', () => {
  const now = new Date('2026-03-10T18:00:00Z'); // 13:00 en Lima
  test('acepta lo válido y rechaza lo dudoso', () => {
    assert.equal(parseExpense({ amount_cents: 1250, category: 'MERCADERIA' }, now).ok, true);
    assert.equal(parseExpense({ amount_cents: 12.5, category: 'MERCADERIA' }, now).ok, false);
    assert.equal(parseExpense({ amount_cents: 0, category: 'MERCADERIA' }, now).ok, false);
    assert.equal(parseExpense({ amount_cents: 100, category: 'INVENTADA' }, now).ok, false);
    assert.equal(parseExpense({ amount_cents: 100, category: 'OTROS', occurred_on: '2026-03-11' }, now).ok, false, 'futuro');
    assert.equal(parseExpense({ amount_cents: 100, category: 'OTROS', occurred_on: '2025-01-01' }, now).ok, false, 'muy antiguo');
    assert.equal(parseExpense({ amount_cents: 100, category: 'OTROS', occurred_on: '2026-02-30' }, now).ok, false, 'no existe');
    const ok = parseExpense({ amount_cents: 100, category: 'OTROS', occurred_on: '2026-03-10', concept: '  Taxi  ' }, now);
    assert.ok(ok.ok && ok.value.occurred_at === '2026-03-10 17:00:00' && ok.value.concept === 'Taxi');
  });
});

describe('Cuaderno: egresos y balance', () => {
  test('registrar, balance del día y del rango, borrar y aislamiento', async () => {
    resetRateLimits();
    const me = await merchant('73300080', 'RUIZ SALAS INES', '930300080');
    const other = await merchant('73300081', 'TORO VEGA LUIS', '930300081');
    const mid = me['X-Merchant-Id'];
    const todayLima = new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);

    assert.equal((await call('POST', '/merchants/me/expenses', { amount_cents: 100, category: 'NADA' }, me)).status, 422);
    const e1 = await call('POST', '/merchants/me/expenses', { amount_cents: 2500, category: 'MERCADERIA', concept: 'Arroz' }, me);
    assert.equal(e1.status, 201, JSON.stringify(e1.body));
    await call('POST', '/merchants/me/expenses', { amount_cents: 1000, category: 'TRANSPORTE' }, me);
    await db.prepare("INSERT INTO sales (id, merchant_id, source, amount_cents, concept, verified, occurred_at) VALUES ('cb_s1', ?, 'MANUAL', 10000, 'x', 0, utc_now_text())").run(mid);
    await db.prepare("INSERT INTO sales (id, merchant_id, source, amount_cents, concept, verified, occurred_at) VALUES ('cb_s2', ?, 'PAYMENT_LINK', 4000, 'x', 1, utc_now_text())").run(mid);

    const book = await call('GET', `/merchants/me/cashbook?from=${todayLima}&to=${todayLima}`, undefined, me);
    assert.equal(book.status, 200, JSON.stringify(book.body));
    assert.equal(book.body.income_cents, 14000);
    assert.equal(book.body.income_verified_cents, 4000);
    assert.equal(book.body.income_declared_cents, 10000);
    assert.equal(book.body.expenses_cents, 3500);
    assert.equal(book.body.net_cents, 10500);
    assert.equal(book.body.by_category[0].category, 'MERCADERIA');
    assert.equal(book.body.by_category[0].label, 'Mercadería');
    assert.equal(book.body.expenses.length, 2);
    assert.deepEqual(book.body.by_day, [{ day: todayLima, income_cents: 14000, expenses_cents: 3500 }]);

    // Un día sin ventas puede dar balance negativo: no se esconde.
    await call('POST', '/merchants/me/expenses', { amount_cents: 5000, category: 'ALQUILER', occurred_on: todayLima }, me);
    const del = await call('DELETE', `/merchants/me/expenses/${e1.body.id}`, undefined, me);
    assert.equal(del.status, 204);
    assert.equal((await call('DELETE', `/merchants/me/expenses/${e1.body.id}`, undefined, me)).status, 404, 'ya borrado');
    assert.equal((await call('DELETE', `/merchants/me/expenses/${e1.body.id}`, undefined, other)).status, 404, 'de otro comercio');
    const after = await call('GET', `/merchants/me/cashbook?from=${todayLima}&to=${todayLima}`, undefined, me);
    assert.equal(after.body.expenses_cents, 6000);
    assert.equal((await call('GET', `/merchants/me/cashbook?from=${todayLima}&to=${todayLima}`, undefined, other)).body.expenses_cents, 0);
    assert.equal((await call('GET', '/merchants/me/cashbook?from=x&to=y', undefined, me)).status, 422);

    // Los egresos no mueven el score.
    const events = await db.prepare("SELECT COUNT(*) AS n FROM score_events WHERE merchant_id = ? AND type LIKE '%EXPENSE%'").get(mid) as { n: number | string };
    assert.equal(Number(events.n), 0);
  });
});
