// Ingesta del listener de Yape/Plin: idempotente, con tope de score y sin crear ventas verificadas.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-closure-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases, db } = await import('../src/db/database.js');
const { paymentsDb } = await import('../src/db/client.js');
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
  const device = 'closure_dev_' + crypto.randomBytes(4).toString('hex');
  const sid = (await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: device, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' })).body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: fullName, phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Tienda ' + dni });
  await call('PUT', `/onboarding/sessions/${sid}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/complete`, { business_name: 'Tienda ' + dni, phone })).status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN })).status, 200);
  const login = await call('POST', '/auth/sessions', { pin: PIN, phone: `+51${phone}`, device_id: device });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  return { phone: `+51${phone}`, device, Authorization: `Bearer ${login.body.access_token}`, 'X-Merchant-Id': login.body.merchant_id, 'X-Merchant-Token': login.body.identity_token, 'X-Device-Id': device } as Record<string, string>;
}


function hdr(m: Record<string, string>) {
  const { phone: _p, device: _d, ...h } = m;
  return h;
}

describe('Baja de cuenta', () => {
  test('sin obligaciones: pide PIN, anonimiza los datos personales y corta el acceso', async () => {
    resetRateLimits();
    const m = await merchant('73400001', 'GARCIA SOTO MARTA', '930400001');
    const h = hdr(m);
    const id = m['X-Merchant-Id'];
    await call('POST', '/merchants/me/sales', { amount_cents: 500, concept: 'Venta' }, h);
    await call('POST', '/merchants/me/expenses', { amount_cents: 700, category: 'OTROS', concept: 'Préstamo a Juan Pérez' }, h);

    const check = await call('GET', '/auth/account/closure-check', undefined, h);
    assert.equal(check.status, 200);
    assert.equal(check.body.can_close, true);

    assert.equal((await call('POST', '/auth/account/close', { current_pin: PIN }, h)).status, 422, 'exige confirmar');
    const bad = await call('POST', '/auth/account/close', { current_pin: '111111', confirm: true }, h);
    assert.ok([401, 403, 423].includes(bad.status), `PIN incorrecto no cierra (${bad.status})`);
    assert.equal((await db.get('SELECT closed_at FROM merchant_profiles WHERE id = ?', id) as any).closed_at, null);

    const ok = await call('POST', '/auth/account/close', { current_pin: PIN, confirm: true, reason: 'Ya no uso la app' }, h);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.closed_at);

    const row = (await db.get('SELECT business_name, ruc, dni, full_name, phone, closed_at, closure_reason FROM merchant_profiles WHERE id = ?', id)) as Record<string, any>;
    assert.equal(row.dni, null);
    assert.equal(row.full_name, null);
    assert.equal(row.phone, null);
    assert.equal(row.ruc, null);
    assert.equal(row.business_name, 'Cuenta cerrada');
    assert.equal(row.closure_reason, 'Ya no uso la app');
    const exp = (await db.get('SELECT concept, amount_cents FROM expenses WHERE merchant_id = ?', id)) as Record<string, any>;
    assert.equal(exp.concept, null, 'el texto libre se borra');
    assert.equal(Number(exp.amount_cents), 700, 'el monto se conserva');
    const user = (await db.get('SELECT u.phone, u.status FROM users u JOIN merchant_profiles m ON m.user_id = u.id WHERE m.id = ?', id)) as Record<string, any>;
    assert.equal(user.phone, null);
    assert.equal(user.status, 'CLOSED');

    // Se conserva lo contable
    const sales = (await db.get('SELECT COUNT(*) AS n FROM sales WHERE merchant_id = ?', id)) as { n: number };
    assert.equal(Number(sales.n), 1);
    assert.equal(((await paymentsDb.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ACCOUNT_CLOSE' AND actor_id = ?", id)) as { n: number }).n, 1);

    // Sin acceso: la sesión ya no sirve, el PIN ya no existe y no se puede volver a entrar
    assert.equal((await call('GET', '/merchants/me/sales', undefined, h)).status, 401);
    assert.equal((await call('GET', '/auth/me', undefined, h)).status, 404);
    const login = await call('POST', '/auth/sessions', { pin: PIN, phone: m.phone, device_id: m.device }, h);
    assert.ok(login.status >= 400, 'no se puede iniciar sesión en una cuenta cerrada');
    assert.equal(((await paymentsDb.get('SELECT COUNT(*) AS n FROM merchant_credentials WHERE merchant_id = ?', id)) as { n: number }).n, 0);
  });

  test('con deuda o cobros por liquidar no se puede cerrar, y no se pierde nada', async () => {
    resetRateLimits();
    const m = await merchant('73400002', 'RUIZ LEON CARLA', '930400002');
    const h = hdr(m);
    const id = m['X-Merchant-Id'];
    const line = (await db.get('SELECT id FROM credit_lines WHERE merchant_id = ?', id)) as { id: string };
    await db.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, status, receipt_number) VALUES ('pur_c1', ?, ?, 'prov_x', 90000, 50, 45000, 45000, 3, 'ACTIVE_ON_TIME', 'REC-C-1')").run(id, line.id);
    await db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status) VALUES ('ins_c1', 'pur_c1', 1, 15000, 14000, 1000, '2026-12-15', 'PENDING')").run();

    const check = await call('GET', '/auth/account/closure-check', undefined, h);
    assert.equal(check.body.can_close, false);
    const codes = check.body.blockers.map((b: Json) => b.code);
    assert.ok(codes.includes('ACTIVE_CREDIT') && codes.includes('PENDING_INSTALLMENTS'));

    const r = await call('POST', '/auth/account/close', { current_pin: PIN, confirm: true }, h);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'ACCOUNT_HAS_OBLIGATIONS');
    assert.ok(r.body.error.blockers.length >= 2);
    assert.equal((await db.get('SELECT closed_at FROM merchant_profiles WHERE id = ?', id) as any).closed_at, null);
    assert.equal((await call('GET', '/merchants/me/sales', undefined, h)).status, 200, 'la cuenta sigue funcionando');

    // Al saldar la deuda ya se puede cerrar
    await db.prepare("UPDATE installments SET status = 'PAID', paid_at = utc_now_text() WHERE id = 'ins_c1'").run();
    await db.prepare("UPDATE credit_purchases SET status = 'SETTLED' WHERE id = 'pur_c1'").run();
    assert.equal((await call('POST', '/auth/account/close', { current_pin: PIN, confirm: true }, h)).status, 200);
  });

  test('un cobro pagado sin liquidar bloquea el cierre', async () => {
    resetRateLimits();
    const m = await merchant('73400003', 'PAREDES VIDAL JOSE', '930400003');
    const h = hdr(m);
    const id = m['X-Merchant-Id'];
    await paymentsDb.run(
      "INSERT INTO payment_links (id, merchant_id, token, amount_cents, fee_cents, net_cents, status, expires_at, paid_at) VALUES ('lnk_c1', ?, 'tok_closure_test_1', 10000, 100, 9900, 'PAID', '2099-01-01T00:00:00Z', '2026-11-01T00:00:00Z')",
      id
    );
    const check = await call('GET', '/auth/account/closure-check', undefined, h);
    assert.ok(check.body.blockers.some((b: Json) => b.code === 'UNSETTLED_PAYMENTS'));
    await paymentsDb.run("UPDATE payment_links SET settled_at = '2026-11-02T00:00:00Z' WHERE id = 'lnk_c1'");
    assert.equal((await call('GET', '/auth/account/closure-check', undefined, h)).body.can_close, true);
  });
});
