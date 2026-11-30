// Regresiones de la ronda de QA: dueño en pagos de cuotas, sesión de onboarding sin fugas,
// validación de compras y recuperación de PIN con DNI.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-hard-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.DIDIT_API_KEY = 'sk_test_recovery';
process.env.DIDIT_RECOVERY_WORKFLOW_ID = 'wf-recovery-test';

const diditMock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/v3/session/') {
      const sid = 'didit_rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      return res.writeHead(201).end(JSON.stringify({ session_id: sid, url: `https://verify.example/${sid}`, status: 'Not Started' }));
    }
    if (req.method === 'GET' && /^\/v3\/session\/[^/]+\/decision\/$/.test(req.url!)) {
      return res.writeHead(200).end(JSON.stringify({ status: 'APPROVED', liveness_checks: [{ status: 'passed', score: 0.99 }] }));
    }
    res.writeHead(404).end('{}');
  });
});
await new Promise<void>((r) => diditMock.listen(0, '127.0.0.1', () => r()));
process.env.DIDIT_BASE_URL = `http://127.0.0.1:${(diditMock.address() as AddressInfo).port}`;

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases } = await import('../src/db/database.js');
const { resetRateLimits } = await import('../src/security/guards.js');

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
  diditMock.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

const DEVICE = 'hardening_test_device_01';

async function register(phone: string, dni: string, pin: string) {
  const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEVICE, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' });
  const id = s.body.session_id as string;
  await call('POST', `/onboarding/sessions/${id}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: 'QA PRUEBA', phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${id}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Bodega QA' });
  await call('PUT', `/onboarding/sessions/${id}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  const done = await call('POST', `/onboarding/sessions/${id}/complete`, { business_name: 'Bodega QA', phone });
  assert.equal(done.status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${id}/security-pin`, { pin })).status, 200);
  return { sessionId: id, merchantId: done.body.merchant_id as string };
}

describe('Onboarding: la sesión no regala la cuenta', () => {
  test('GET de sesión no filtra DNI, teléfono ni hash de PIN; y el PIN no se sobrescribe', async () => {
    const a = await register('930000001', '73000001', '739164');
    const view = await call('GET', `/onboarding/sessions/${a.sessionId}`);
    const raw = JSON.stringify(view.body);
    assert.ok(!raw.includes('scrypt'), 'sin hash de PIN');
    assert.ok(!raw.includes('73000001'), 'sin DNI');
    assert.ok(!raw.includes('930000001'), 'sin teléfono');

    const takeover = await call('POST', `/onboarding/sessions/${a.sessionId}/security-pin`, { pin: '861953' });
    assert.equal(takeover.status, 409);
    assert.equal(takeover.body.error.code, 'PIN_ALREADY_SET');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000001', device_id: DEVICE });
    assert.equal(login.status, 201, 'el PIN original sigue vigente');
  });

  test('una sesión completada no se puede reescribir', async () => {
    const a = await register('930000002', '73000002', '739164');
    const r = await call('POST', `/onboarding/sessions/${a.sessionId}/merchant-identity`, { account_type: 'PERSONAL', dni: '73999999', full_name: 'OTRO', phone: '930000002' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'SESSION_COMPLETED');
  });
});

async function recoverPin(payload: { phone: string; dni: string; new_pin: string; device_id: string }) {
  const start = await call('POST', '/auth/pin/recover/start', { phone: payload.phone, dni: payload.dni, device_id: payload.device_id });
  if (start.status !== 201) return start;
  return call('POST', '/auth/pin/recover/complete', {
    recovery_token: start.body.recovery_token,
    new_pin: payload.new_pin,
    device_id: payload.device_id
  });
}

describe('Crédito: dueño y validación', () => {
  test('pagar cuota o liquidar compra de otro comercio o inexistente es 404 y no mueve la línea', async () => {
    const victim = await register('930000003', '73000003', '739164');
    const attacker = await register('930000004', '73000004', '739164');
    const v = { 'X-Merchant-Id': victim.merchantId };
    const att = { 'X-Merchant-Id': attacker.merchantId };

    const buy = await call('POST', '/credit/purchases', { provider_id: 'prov_donlucho', total_cents: 20000, installments: 3, pin: '739164', idempotency_key: 'idem_hard_buy_01' }, v);
    assert.equal(buy.status, 201);
    const before = (await call('GET', '/credit/line', undefined, v)).body.line.used_cents;
    assert.ok(before > 0);
    const active = (await call('GET', '/credit/purchases/active', undefined, v)).body;

    assert.equal((await call('POST', `/credit/installments/${active.installments[0].id}/pay`, undefined, att)).status, 404);
    assert.equal((await call('POST', `/credit/purchases/${active.id}/settle`, undefined, att)).status, 404);
    assert.equal((await call('POST', '/credit/installments/ins_inexistente/pay', undefined, att)).status, 404);
    assert.equal((await call('POST', '/credit/purchases/pur_inexistente/settle', undefined, att)).status, 404);
    assert.equal((await call('GET', '/credit/line', undefined, v)).body.line.used_cents, before);

    // El dueño sí puede, y repetir no libera el crédito dos veces.
    assert.equal((await call('POST', `/credit/purchases/${active.id}/settle`, undefined, v)).status, 200);
    assert.equal((await call('GET', '/credit/line', undefined, v)).body.line.used_cents, 0);
    const again = await call('POST', `/credit/purchases/${active.id}/settle`, undefined, v);
    assert.equal(again.body.already_paid, true);
  });

  test('compras simultáneas no superan el límite ni la regla de una compra activa', async () => {
    const m = await register('930000005', '73000005', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        call('POST', '/credit/purchases', { provider_id: 'prov_donlucho', total_cents: 10000, installments: 3, pin: '739164', idempotency_key: `idem_sim_${i}` }, h)
      )
    );
    assert.equal(results.filter((r) => r.status === 201).length, 1);
  });

  test('regla 3.2: segunda compra rechazada con RULE_3_2 y, al liquidar, el cupo se recarga y se puede comprar de nuevo', async () => {
    const m = await register('930000061', '73000061', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    const buy = (key: string) => call('POST', '/credit/purchases', { provider_id: 'prov_donlucho', total_cents: 10000, installments: 3, pin: '739164', idempotency_key: key }, h);

    assert.equal((await buy('idem_r32_a')).status, 201);
    const usedAfterFirst = (await call('GET', '/credit/line', undefined, h)).body.line.used_cents;
    assert.ok(usedAfterFirst > 0);

    const second = await buy('idem_r32_b');
    assert.equal(second.status, 422);
    assert.equal(second.body.error.code, 'RULE_3_2');
    // El rechazo no consume cupo.
    assert.equal((await call('GET', '/credit/line', undefined, h)).body.line.used_cents, usedAfterFirst);
    // Repetir la primera con su misma clave es idempotente, no cuenta como segunda compra.
    assert.equal((await buy('idem_r32_a')).status, 201);

    const active = (await call('GET', '/credit/purchases/active', undefined, h)).body;
    assert.equal((await call('POST', `/credit/purchases/${active.id}/settle`, undefined, h)).status, 200);
    assert.equal((await call('GET', '/credit/line', undefined, h)).body.line.used_cents, 0);
    assert.equal((await buy('idem_r32_c')).status, 201);
  });

  test('un proveedor inexistente no recibe compras', async () => {
    const m = await register('930000013', '73000013', '739164');
    const r = await call('POST', '/credit/purchases', { provider_id: 'prov_fantasma01', total_cents: 10000, installments: 3, pin: '739164', idempotency_key: 'idem_ghost_01' }, { 'X-Merchant-Id': m.merchantId });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'PROVIDER_INVALID');
  });

  test('montos y cuotas inválidos se rechazan (incluida una simulación enorme)', async () => {
    const m = await register('930000006', '73000006', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    for (const [idx, body] of [
      { provider_id: 'prov_donlucho', total_cents: 20000, installments: 0 },
      { provider_id: 'prov_donlucho', total_cents: 20000, installments: -2 },
      { provider_id: 'prov_donlucho', total_cents: 20000, installments: 999999999 },
      { provider_id: 'prov_donlucho', total_cents: 1.5, installments: 3 },
      { provider_id: 'prov_donlucho', total_cents: '20000', installments: 3 },
      { provider_id: '<b>x</b>', total_cents: 20000, installments: 3 }
    ].entries()) {
      assert.equal((await call('POST', '/credit/purchases', { ...body, pin: '739164', idempotency_key: `idem_inv_${idx}` }, h)).status, 422, JSON.stringify(body));
    }
    assert.equal((await call('POST', '/credit/simulations', { purchase_cents: 30000, installments: 2000000000 })).status, 422);
  });
});

describe('Recuperación de PIN con DNI', () => {
  beforeEach(() => resetRateLimits());
  test('con el DNI correcto cambia el PIN, cierra sesiones y deja entrar con el nuevo', async () => {
    await register('930000007', '73000007', '739164');
    const old = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000007', device_id: DEVICE });
    assert.equal(old.status, 201);
    const r = await recoverPin({ phone: '+51930000007', dni: '73000007', new_pin: '861953', device_id: DEVICE });
    assert.equal(r.status, 201);
    assert.ok(r.body.access_token);
    assert.equal((await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000007', device_id: DEVICE })).status, 401, 'el PIN viejo ya no sirve');
    assert.equal((await call('POST', '/auth/sessions', { pin: '861953', phone: '+51930000007', device_id: DEVICE })).status, 201);
    const closed = await call('GET', '/merchants/me/payments/limits', undefined, { Authorization: `Bearer ${old.body.access_token}`, 'X-Device-Id': DEVICE });
    assert.equal(closed.status, 401, 'la sesión anterior quedó cerrada');
  });

  test('cuenta inexistente y DNI incorrecto dan la misma respuesta; al 5.º fallo se bloquea', async () => {
    await register('930000008', '73000008', '739164');
    const ghost = await recoverPin({ phone: '+51930999999', dni: '73000008', new_pin: '861953', device_id: DEVICE });
    const bad = await recoverPin({ phone: '+51930000008', dni: '11111111', new_pin: '861953', device_id: DEVICE });
    assert.equal(ghost.status, 403);
    assert.deepEqual(ghost.body.error.code, bad.body.error.code);
    for (let i = 0; i < 4; i++) await recoverPin({ phone: '+51930000008', dni: `2222222${i}`, new_pin: '861953', device_id: DEVICE });
    const locked = await recoverPin({ phone: '+51930000008', dni: '73000008', new_pin: '861953', device_id: DEVICE });
    assert.equal(locked.status, 429, 'ni el DNI correcto pasa mientras dure el bloqueo');
    assert.equal((await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000008', device_id: DEVICE })).status, 201, 'el PIN original sigue intacto');
  });

  test('un dispositivo desvinculado no puede usar la recuperación y el PIN no cambia', async () => {
    await register('930000009', '73000009', '739164');
    const s = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000009', device_id: DEVICE });
    assert.equal(s.status, 201);
    const other = 'hardening_test_device_02';
    const s2 = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000009', device_id: other });
    assert.equal(s2.status, 201);
    const { paymentsDb } = await import('../src/db/client.js');
    await paymentsDb.prepare('UPDATE merchant_devices SET revoked_at = utc_now_text() WHERE device_id = ?').run(other);
    const r = await recoverPin({ phone: '+51930000009', dni: '73000009', new_pin: '861953', device_id: other });
    assert.equal(r.status, 403);
    assert.equal((await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000009', device_id: DEVICE })).status, 201, 'PIN intacto');
  });
});

describe('Ventas, score y proveedores', () => {
  test('la búsqueda trata % _ y NUL como texto y las ventas manuales nunca son verificadas', async () => {
    const m = await register('930000010', '73000010', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    const sale = await call('POST', '/merchants/me/sales', { amount_cents: 1500, concept: 'Pan 100%', source: 'PAYMENT_LINK' }, h);
    assert.equal(sale.status, 201);
    assert.equal(sale.body.verified, 0, 'source falsificado no verifica');
    assert.equal((await call('POST', '/merchants/me/sales', { amount_cents: -5 }, h)).status, 422);
    assert.equal((await call('GET', '/merchants/me/sales?q=%00', undefined, h)).status, 200);
    const wild = await call('GET', '/merchants/me/sales?q=%25', undefined, h);
    assert.equal(wild.status, 200);
    assert.equal(wild.body.length, 1, '% busca el símbolo, no todo');
    const none = await call('GET', '/merchants/me/sales?q=_', undefined, h);
    assert.equal(none.body.length, 0, '_ no es comodín');
  });

  test('las señales de score tienen lista cerrada y no se repiten', async () => {
    const m = await register('930000011', '73000011', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    assert.equal((await call('POST', '/credit/scoring/signals', { type: 'PAYMENT_CAPTURED' }, h)).status, 422);
    const a = await call('POST', '/credit/scoring/signals', { type: 'LOCATION_SHARED', ref_id: 'x1' }, h);
    assert.equal(a.status, 201);
    const b = await call('POST', '/credit/scoring/signals', { type: 'LOCATION_SHARED', ref_id: 'x1' }, h);
    assert.equal(b.body.duplicate, true);
  });

  test('los datos del KYC salen enmascarados y las rutas de proveedor exigen su token', async () => {
    const m = await register('930000012', '73000012', '739164');
    const s = await call('GET', `/onboarding/sessions/${m.sessionId}`);
    assert.ok(!JSON.stringify(s.body).includes('73000012'));
    const bad = { 'X-Provider-Id': 'prov_donlucho', 'X-Provider-Token': 'no-es-el-token' };
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci: '00219400123456789012' }, bad)).status, 401);
    assert.equal((await call('POST', '/providers/activate', undefined, bad)).status, 401);
  });
});

describe('Identidad por token de dispositivo (X-Merchant-Token)', () => {
  test('con el token exigido, el id del comercio por sí solo no abre nada', async () => {
    resetRateLimits();
    const a = await register('930000014', '73000014', '739164');
    const b = await register('930000015', '73000015', '739164');
    const loginA = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000014', device_id: DEVICE });
    const loginB = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000015', device_id: DEVICE });
    assert.ok(loginA.body.identity_token && loginB.body.identity_token);
    process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';
    try {
      const idOnly = { 'X-Merchant-Id': a.merchantId };
      assert.equal((await call('GET', '/merchants/me/home', undefined, idOnly)).status, 401, 'solo el id: rechazado');
      assert.equal((await call('GET', '/credit/line', undefined, idOnly)).status, 401);
      const mine = { ...idOnly, 'X-Merchant-Token': loginA.body.identity_token, 'X-Device-Id': DEVICE };
      assert.equal((await call('GET', '/merchants/me/home', undefined, mine)).status, 200, 'con su token: acceso');
      assert.equal((await call('GET', '/auth/me', undefined, mine)).status, 200);
      const theirs = { ...idOnly, 'X-Merchant-Token': loginB.body.identity_token, 'X-Device-Id': DEVICE };
      assert.equal((await call('GET', '/merchants/me/home', undefined, theirs)).status, 401, 'token de otro comercio: rechazado');
      const otherDevice = { ...mine, 'X-Device-Id': 'hardening_test_device_99' };
      assert.equal((await call('GET', '/merchants/me/home', undefined, otherDevice)).status, 401, 'token de otro dispositivo: rechazado');
      // Recuperar el PIN invalida los tokens anteriores y entrega uno nuevo.
      const rec = await recoverPin({ phone: '+51930000014', dni: '73000014', new_pin: '861953', device_id: DEVICE });
      assert.equal(rec.status, 201);
      assert.equal((await call('GET', '/merchants/me/home', undefined, mine)).status, 401, 'token viejo revocado');
      const fresh = { ...idOnly, 'X-Merchant-Token': rec.body.identity_token, 'X-Device-Id': DEVICE };
      assert.equal((await call('GET', '/merchants/me/home', undefined, fresh)).status, 200);
    } finally {
      delete process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
    }
  });
});

describe('Transparencia del costo del crédito', () => {
  test('la simulación informa la TEA real (no una cifra fija) y el costo total', async () => {
    const r = await call('POST', '/credit/simulations', { purchase_cents: 30000, installments: 3 });
    assert.equal(r.status, 200);
    assert.notEqual(r.body.tcea, 18.5);
    assert.ok(r.body.tea_pct > 90 && r.body.tea_pct < 114.13, `TEA ${r.body.tea_pct} debe quedar bajo el tope de referencia del BCRP`);
    assert.equal(r.body.tcea_pct, r.body.tea_pct);
    assert.equal(r.body.interest_cents, r.body.total_repayment_cents - r.body.financed_cents);
    const longer = await call('POST', '/credit/simulations', { purchase_cents: 30000, installments: 12 });
    assert.ok(longer.body.tea_pct < r.body.tea_pct, 'más cuotas con el mismo interés total = menor TEA');
  });
});

describe('Páginas legales y Libro de Reclamaciones', () => {
  const origin = () => base.replace('/api/v1', '');
  const body = {
    kind: 'RECLAMO', full_name: 'Ana Prueba Quispe', doc_type: 'DNI', doc_number: '47891234', phone: '987654321',
    email: 'ana@example.com', service: 'Cobros y links de pago', description: 'No se acreditó mi cobro de S/ 50 del día de ayer.'
  };

  test('privacidad, términos y reclamaciones se sirven y reflejan la normativa', async () => {
    for (const [path, needle] of [['/legal/privacidad', '29733'], ['/legal/terminos', 'TEA/TCEA'], ['/reclamaciones', '15 días hábiles']] as const) {
      const r = await fetch(origin() + path);
      assert.equal(r.status, 200, path);
      assert.match(await r.text(), new RegExp(needle), path);
    }
    const docs = await call('GET', '/legal/documents');
    assert.ok(!docs.body.privacy.url.includes('kuota.pe'), 'enlaces propios, no a un dominio inexistente');
  });

  test('registrar un reclamo devuelve número de hoja y fecha límite de 15 días hábiles', async () => {
    resetRateLimits();
    const r = await call('POST', '/complaints', body);
    assert.equal(r.status, 201);
    assert.match(r.body.code, /^HR-\d{4}-\d{6}$/);
    const due = new Date(r.body.due_at).getTime() - Date.now();
    assert.ok(due > 18 * 86400_000 && due < 24 * 86400_000, 'entre 18 y 24 días calendario');
    const bad = await call('POST', '/complaints', { ...body, email: 'no-es-correo' });
    assert.equal(bad.status, 422);
    assert.equal((await call('POST', '/complaints', { ...body, kind: 'OTRO' })).status, 422);
  });

  test('operaciones ve los reclamos y los responde (token admin)', async () => {
    resetRateLimits();
    const made = await call('POST', '/complaints', body);
    const { secrets } = await import('../src/security/config.js');
    const admin = { Authorization: `Bearer ${secrets.adminToken}` };
    assert.equal((await call('GET', '/internal/complaints')).status, 401);
    const list = await call('GET', '/internal/complaints', undefined, admin);
    assert.ok(list.body.data.some((c: any) => c.code === made.body.code));
    assert.equal((await call('POST', `/internal/complaints/${made.body.code}/respond`, { response: 'Acreditamos tu cobro.' }, admin)).status, 200);
    assert.equal((await call('POST', `/internal/complaints/${made.body.code}/respond`, { response: 'Otra vez' }, admin)).status, 404);
  });
});

describe('Avisos por correo de los reclamos', () => {
  test('al registrar sale la copia al cliente y la alerta a operaciones; al responder, la respuesta al cliente', async () => {
    resetRateLimits();
    const sent: any[] = [];
    const realFetch = globalThis.fetch;
    process.env.RESEND_API_KEY = 're_test';
    process.env.KUOTA_COMPLAINTS_EMAIL = 'ops@example.com';
    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url).includes('api.resend.com')) {
        sent.push(JSON.parse(init.body));
        return new Response('{"id":"msg_1"}', { status: 200 });
      }
      return realFetch(url, init);
    }) as typeof fetch;
    try {
      const made = await call('POST', '/complaints', {
        kind: 'RECLAMO', full_name: 'Luis <b>Prueba</b>', doc_type: 'DNI', doc_number: '47891234', phone: '987654321',
        email: 'luis@example.com', description: 'Cobro duplicado <script>alert(1)</script> el viernes'
      });
      assert.equal(made.status, 201);
      assert.equal(made.body.email_sent, true);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent.map((m) => m.to[0]).sort(), ['luis@example.com', 'ops@example.com']);
      assert.ok(sent[0].subject.includes(made.body.code) || sent[1].subject.includes(made.body.code));
      assert.ok(!sent.some((m) => m.html.includes('<script>')), 'el contenido del cliente va escapado en el correo');

      const { secrets } = await import('../src/security/config.js');
      const admin = { Authorization: `Bearer ${secrets.adminToken}` };
      const resp = await call('POST', `/internal/complaints/${made.body.code}/respond`, { response: 'Ya devolvimos el cobro duplicado.' }, admin);
      assert.equal(resp.status, 200);
      assert.equal(resp.body.email_sent, true);
      assert.equal(sent.length, 3);
      assert.equal(sent[2].to[0], 'luis@example.com');
      assert.ok(sent[2].html.includes('devolvimos'));
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
      delete process.env.KUOTA_COMPLAINTS_EMAIL;
    }
  });

  test('sin proveedor de correo el reclamo se registra igual', async () => {
    resetRateLimits();
    const r = await call('POST', '/complaints', {
      kind: 'QUEJA', full_name: 'Marta Sin Correo', doc_type: 'DNI', doc_number: '47891235', phone: '987654322',
      email: 'marta@example.com', description: 'Esperé mucho tiempo en la atención.'
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.email_sent, false);
  });
});

describe('Correo por SMTP', () => {
  test('con KUOTA_SMTP_URL los avisos de reclamos salen por SMTP con el remitente configurado', async () => {
    resetRateLimits();
    const { testOutbox } = await import('../src/services/mailer.js');
    testOutbox.length = 0;
    process.env.KUOTA_SMTP_URL = 'json';
    process.env.KUOTA_MAIL_FROM = 'Kuota <avisos@kuota.pro>';
    process.env.KUOTA_COMPLAINTS_EMAIL = 'kuota.contact@gmail.com';
    try {
      const made = await call('POST', '/complaints', {
        kind: 'RECLAMO', full_name: 'Rosa Smtp', doc_type: 'DNI', doc_number: '47891240', phone: '987654333',
        email: 'rosa@example.com', description: 'Probando el envío por SMTP del libro de reclamaciones.'
      });
      assert.equal(made.status, 201);
      assert.equal(made.body.email_sent, true);
      assert.equal(testOutbox.length, 2);
      assert.ok(testOutbox.every((m) => m.from === 'Kuota <avisos@kuota.pro>'));
      assert.deepEqual(testOutbox.flatMap((m) => m.to).sort(), ['kuota.contact@gmail.com', 'rosa@example.com']);
    } finally {
      delete process.env.KUOTA_SMTP_URL;
      delete process.env.KUOTA_MAIL_FROM;
      delete process.env.KUOTA_COMPLAINTS_EMAIL;
    }
  });
});

describe('Avisos del Proveedor', () => {
  test('el consentimiento se guarda y la bandeja sale de pedidos reales, solo del propio proveedor', async () => {
    resetRateLimits();
    const { db: coreDb } = await import('../src/db/database.js');
    const sid = 'ses_provider_notif_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20601234567', legal_rep_dni: '47891234', whatsapp: '984000444' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const mine = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };

    // Consentimiento: valores válidos se guardan, otros se rechazan.
    assert.equal((await call('PUT', '/providers/notifications', { consent: 'quizás' }, mine)).status, 422);
    assert.equal((await call('PUT', '/providers/notifications', { consent: 'SKIPPED' }, mine)).status, 200);
    const stored = (await coreDb.prepare('SELECT notifications_consent FROM provider_profiles WHERE id = ?').get(conf.body.provider_id)) as { notifications_consent: string };
    assert.equal(stored.notifications_consent, 'SKIPPED');

    // Sin pedidos no hay avisos (no se inventan); sin sesión no se ve nada.
    assert.deepEqual((await call('GET', '/providers/notifications/feed', undefined, mine)).body, { items: [], unread_count: 0 });
    assert.equal((await call('GET', '/providers/notifications/feed', undefined, { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': 'falso' })).status, 401);

    // Un pedido nuevo de un comercio a este proveedor.
    const m = await register('930000062', '73000062', '739164');
    const line = (await coreDb.prepare('SELECT id FROM credit_lines WHERE merchant_id = ?').get(m.merchantId)) as { id: string } | undefined;
    const lineId = line?.id ?? 'lin_notif_test';
    if (!line) await coreDb.prepare("INSERT INTO credit_lines (id, merchant_id, level, total_limit_cents, used_cents, status) VALUES (?, ?, 1, 140000, 0, 'ACTIVE')").run(lineId, m.merchantId);
    await coreDb.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, status, receipt_number) VALUES ('pur_notif_1', ?, ?, ?, 90000, 50, 45000, 45000, 3, 'ACTIVE_ON_TIME', 'REC-NOTIF-1')").run(m.merchantId, lineId, conf.body.provider_id);

    const feed = (await call('GET', '/providers/notifications/feed', undefined, mine)).body;
    assert.equal(feed.items.length, 1);
    assert.equal(feed.items[0].kind, 'NEW_ORDER');
    assert.ok(feed.items[0].body.includes('S/ 900.00'));
    assert.equal(feed.unread_count, 1);

    // Abrir la bandeja los marca como vistos; una compra saldada es un aviso nuevo.
    assert.equal((await call('POST', '/providers/notifications/seen', undefined, mine)).body.unread_count, 0);
    assert.equal((await call('GET', '/providers/notifications/feed', undefined, mine)).body.unread_count, 0);
    await coreDb.prepare("UPDATE credit_purchases SET status = 'PAID', settled_at = to_char(now() AT TIME ZONE 'UTC' + interval '1 minute', 'YYYY-MM-DD HH24:MI:SS') WHERE id = 'pur_notif_1'").run();
    const after = (await call('GET', '/providers/notifications/feed', undefined, mine)).body;
    assert.deepEqual(after.items.map((i: { kind: string }) => i.kind).sort(), ['NEW_ORDER', 'ORDER_SETTLED']);
    assert.equal(after.unread_count, 1);

    // Otro proveedor no ve estos pedidos.
    const sid2 = 'ses_provider_notif2_' + Date.now();
    const conf2 = await call('POST', '/businesses/confirm', { session_id: sid2, ruc: '20392817263', legal_rep_dni: '47891234', whatsapp: '984000555' });
    assert.equal(conf2.status, 201, JSON.stringify(conf2.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid2}/security-pin`, { pin: '739164' })).status, 200);
    const other = { 'X-Provider-Id': conf2.body.provider_id, 'X-Provider-Token': conf2.body.provider_token };
    assert.deepEqual((await call('GET', '/providers/notifications/feed', undefined, other)).body.items, []);
  });
});

describe('Catálogo del Proveedor (Mis productos)', () => {
  test('crear, editar, pausar y borrar; validaciones; aislamiento entre proveedores; vista del comprador solo con activos', async () => {
    resetRateLimits();
    const { db: coreDb } = await import('../src/db/database.js');
    await coreDb.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20555000121', 'DISTRIBUIDORA NORTE S.A.C.', 'SOCIEDAD ANONIMA CERRADA', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    const sid = 'ses_provider_cat_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20555000121', legal_rep_dni: '47891234', whatsapp: '984000666' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const mine = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };

    assert.equal((await call('GET', '/providers/products')).status, 401, 'sin sesión de proveedor no se ve ni se edita');
    assert.deepEqual((await call('GET', '/providers/products', undefined, mine)).body.products, []);

    // Validaciones.
    for (const bad of [{}, { name: '', price_cents: 100 }, { name: 'Arroz', price_cents: 12.5 }, { name: 'Arroz', price_cents: 0 }, { name: 'Arroz', price_cents: 100, min_qty: 0 }, { name: 'Arroz', price_cents: 100, variants: ['A', 'a'] }, { name: 'Arroz', price_cents: 100, status: 'BORRADO' }]) {
      assert.equal((await call('POST', '/providers/products', bad, mine)).status, 422, JSON.stringify(bad));
    }

    const created = await call('POST', '/providers/products', { name: '  Arroz   costeño 50 kg ', price_cents: 18500, min_qty: 10, variants: ['Extra', 'Superior'] }, mine);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.name, 'Arroz costeño 50 kg');
    assert.equal(created.body.status, 'ACTIVE');
    assert.deepEqual(created.body.variants.map((v: { name: string }) => v.name), ['Extra', 'Superior']);
    const pid = created.body.id as string;
    const paused = await call('POST', '/providers/products', { name: 'Azúcar 50 kg', price_cents: 21000, status: 'PAUSED' }, mine);
    assert.equal(paused.status, 201);

    // Editar: parcial, sin tocar lo demás; reemplazar variantes.
    const edited = await call('PATCH', `/providers/products/${pid}`, { price_cents: 19000, variants: ['Extra'] }, mine);
    assert.equal(edited.status, 200);
    assert.equal(edited.body.price_cents, 19000);
    assert.equal(edited.body.min_qty, 10);
    assert.equal(edited.body.variants.length, 1);
    assert.equal((await call('PATCH', `/providers/products/${pid}`, { price_cents: -5 }, mine)).status, 422);

    // Vista del comprador: solo activos, sin estado ni datos fiscales.
    const buyer = await register('930000063', '73000063', '739164');
    const view = await call('GET', `/providers/${conf.body.provider_id}/catalog`, undefined, { 'X-Merchant-Id': buyer.merchantId });
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.deepEqual(view.body.products.map((p: { name: string }) => p.name), ['Arroz costeño 50 kg']);
    assert.ok(!JSON.stringify(view.body).includes('20555000121'), 'sin RUC');
    assert.equal((await call('PATCH', `/providers/products/${pid}`, { status: 'PAUSED' }, mine)).status, 200);
    assert.deepEqual((await call('GET', `/providers/${conf.body.provider_id}/catalog`, undefined, { 'X-Merchant-Id': buyer.merchantId })).body.products, []);
    assert.equal((await call('GET', '/providers/prov_no_existe/catalog', undefined, { 'X-Merchant-Id': buyer.merchantId })).status, 404);

    // Otro proveedor no ve ni toca estos productos.
    await coreDb.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20555000122', 'ABARROTES SUR S.A.C.', 'SOCIEDAD ANONIMA CERRADA', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    const sid2 = 'ses_provider_cat2_' + Date.now();
    const conf2 = await call('POST', '/businesses/confirm', { session_id: sid2, ruc: '20555000122', legal_rep_dni: '47891234', whatsapp: '984000777' });
    assert.equal(conf2.status, 201, JSON.stringify(conf2.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid2}/security-pin`, { pin: '739164' })).status, 200);
    const other = { 'X-Provider-Id': conf2.body.provider_id, 'X-Provider-Token': conf2.body.provider_token };
    assert.deepEqual((await call('GET', '/providers/products', undefined, other)).body.products, []);
    assert.equal((await call('PATCH', `/providers/products/${pid}`, { name: 'Robado' }, other)).status, 404);
    assert.equal((await call('DELETE', `/providers/products/${pid}`, undefined, other)).status, 404);

    // Borrar es lógico y deja de aparecer.
    assert.equal((await call('DELETE', `/providers/products/${pid}`, undefined, mine)).status, 204);
    assert.equal((await call('DELETE', `/providers/products/${pid}`, undefined, mine)).status, 404);
    assert.deepEqual((await call('GET', '/providers/products', undefined, mine)).body.products.map((p: { name: string }) => p.name), ['Azúcar 50 kg']);
  });
});

describe('PRD BUG-01 y BUG-02: acceso', () => {
  test('BUG-01: un proveedor crea su PIN con el id de sesión del celular, inicia sesión y ve su panel', async () => {
    resetRateLimits();
    const sid = 'ses_provider_' + Date.now(); // id inventado por la app: el servidor no lo conoce
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20100190797', legal_rep_dni: '47891234', whatsapp: '984000111' });
    assert.equal(conf.status, 201);
    const pinStep = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' });
    assert.equal(pinStep.status, 200, 'antes respondía "Sesión de registro no encontrada"');
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '861953' })).status, 409, 'no se pisa el PIN');

    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51984000111', device_id: 'provider_device_000001' });
    assert.equal(login.status, 201);
    assert.equal(login.body.role, 'PROVIDER');
    assert.equal(login.body.provider_id, conf.body.provider_id);
    const mine = { 'X-Provider-Id': login.body.provider_id, 'X-Provider-Token': login.body.provider_token };
    const me = await call('GET', '/providers/me', undefined, mine);
    assert.equal(me.status, 200);
    assert.ok(!JSON.stringify(me.body).includes('20100190797'), 'RUC enmascarado');
    // Sesión única: el token del registro dejó de valer al iniciar sesión.
    const old = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };
    assert.equal((await call('GET', '/providers/me', undefined, old)).status, 401);

    const bad = await call('POST', '/auth/sessions', { pin: '000111', phone: '+51984000111', device_id: 'provider_device_000001' });
    assert.equal(bad.status, 401);
    assert.equal((await call('POST', '/providers/logout', undefined, mine)).status, 204);
    assert.equal((await call('GET', '/providers/me', undefined, mine)).status, 401, 'tras cerrar sesión el token no sirve');
  });

  test('BUG-02: iniciar sesión en un equipo cierra la sesión y el token del otro', async () => {
    resetRateLimits();
    await register('930000020', '73000020', '739164');
    const A = 'single_session_device_A1';
    const B = 'single_session_device_B1';
    const la = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000020', device_id: A });
    assert.equal(la.status, 201);
    const hdrA = { Authorization: `Bearer ${la.body.access_token}`, 'X-Device-Id': A };
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, hdrA)).status, 200);

    const lb = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000020', device_id: B });
    assert.equal(lb.status, 201);
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, hdrA)).status, 401, 'la sesión del equipo A se cerró');
    process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';
    try {
      const idA = { 'X-Merchant-Id': lb.body.merchant_id, 'X-Merchant-Token': la.body.identity_token, 'X-Device-Id': A };
      assert.equal((await call('GET', '/auth/me', undefined, idA)).status, 401, 'el token de A ya no sirve');
      const idB = { 'X-Merchant-Id': lb.body.merchant_id, 'X-Merchant-Token': lb.body.identity_token, 'X-Device-Id': B };
      assert.equal((await call('GET', '/auth/me', undefined, idB)).status, 200);
    } finally {
      delete process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
    }

    // "Cerrar sesión en otros dispositivos" desde B no afecta a B.
    resetRateLimits();
    const hdrB = { Authorization: `Bearer ${lb.body.access_token}`, 'X-Device-Id': B };
    const closed = await call('POST', '/auth/sessions/others/close', undefined, hdrB);
    assert.equal(closed.status, 200);
    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, hdrB)).status, 200);
  });
});

describe('Proveedor: recuperar el PIN', () => {
  test('con el DNI del representante se restablece el PIN y se inicia sesión', async () => {
    resetRateLimits();
    const sid = 'ses_provider_rec_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20100047218', legal_rep_dni: '47891777', whatsapp: '984000222' });
    assert.equal(conf.status, 201);
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const bad = await recoverPin({ phone: '+51984000222', dni: '11111111', new_pin: '861953', device_id: 'provider_device_000002' });
    assert.equal(bad.status, 403);
    const ok = await recoverPin({ phone: '+51984000222', dni: '47891777', new_pin: '861953', device_id: 'provider_device_000002' });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.role, 'PROVIDER');
    assert.equal((await call('POST', '/auth/sessions', { pin: '739164', phone: '+51984000222', device_id: 'provider_device_000002' })).status, 401, 'el PIN viejo ya no sirve');
    assert.equal((await call('POST', '/auth/sessions', { pin: '861953', phone: '+51984000222', device_id: 'provider_device_000002' })).status, 201);
  });
});

describe('Perfiles: RUC, paywall de Kuota Payments y perfil Provider', () => {
  test('con DNI no se vende ni se abre Provider; con RUC sí, tras el paywall, y el login ofrece los dos perfiles', async () => {
    resetRateLimits();
    await register('930000031', '73000031', '739164');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000031', device_id: 'profiles_device_00001' });
    assert.equal(login.status, 201);
    assert.deepEqual(login.body.profiles, ['EMPRENDEDOR'], 'un solo perfil entra directo');
    const hdr = { Authorization: `Bearer ${login.body.access_token}`, 'X-Device-Id': 'profiles_device_00001', 'X-Merchant-Id': login.body.merchant_id };

    const a0 = await call('GET', '/merchants/me/profile-access', undefined, hdr);
    assert.equal(a0.status, 200);
    assert.equal(a0.body.ruc_verified, false);
    assert.equal(a0.body.next_step, 'ADD_RUC');
    assert.equal(a0.body.can_have_provider, false);
    assert.equal((await call('POST', '/merchants/me/sales/activate', {}, hdr)).body.error.code, 'RUC_REQUIRED');
    assert.equal((await call('POST', '/merchants/me/provider-profile', {}, hdr)).body.error.code, 'RUC_REQUIRED');

    const { db: padronDb } = await import('../src/db/database.js');
    await padronDb.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20392817264', 'COMERCIAL DEL CENTRO S.R.L.', 'SOCIEDAD COMERCIAL DE RESP. LTDA.', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    // RUC mal digitado: no se completa.
    assert.equal((await call('GET', '/merchants/me/ruc/lookup/123', undefined, hdr)).status, 422);
    const look = await call('GET', '/merchants/me/ruc/lookup/20392817264', undefined, hdr);
    assert.equal(look.status, 200);
    assert.ok(look.body.razon_social, 'muestra la razón social para confirmar');
    // RUC de empresa: no se verifica solo por existir en SUNAT; queda en revisión (KYB) hasta que operaciones apruebe.
    const added = await call('POST', '/merchants/me/ruc', { ruc: '20392817264' }, hdr);
    assert.equal(added.status, 202);
    assert.equal(added.body.review, 'PENDING');
    const pending = await call('GET', '/merchants/me/profile-access', undefined, hdr);
    assert.equal(pending.body.next_step, 'RUC_IN_REVIEW');
    assert.equal((await call('POST', '/merchants/me/sales/activate', { plan: 'BASIC' }, hdr)).body.error.code, 'RUC_REQUIRED', 'en revisión no se vende');
    const { secrets } = await import('../src/security/config.js');
    const adminH = { Authorization: `Bearer ${secrets.adminToken}` };
    const queue = await call('GET', '/internal/ruc-reviews', undefined, adminH);
    assert.ok(queue.body.data.some((r: Json) => r.id === login.body.merchant_id), 'aparece en la cola de revisión');
    assert.equal((await call('POST', `/internal/ruc-reviews/${login.body.merchant_id}/approve`, {}, adminH)).status, 200);

    const a1 = await call('GET', '/merchants/me/profile-access', undefined, hdr);
    assert.equal(a1.body.ruc_verified, true);
    assert.equal(a1.body.next_step, 'PAYWALL');
    assert.ok(!JSON.stringify(a1.body).includes('20392817264'), 'RUC enmascarado');

    // Otro teléfono no puede reclamar el mismo RUC.
    await register('930000032', '73000032', '739164');
    const login2 = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000032', device_id: 'profiles_device_00002' });
    const hdr2 = { Authorization: `Bearer ${login2.body.access_token}`, 'X-Device-Id': 'profiles_device_00002', 'X-Merchant-Id': login2.body.merchant_id };
    assert.equal((await call('POST', '/merchants/me/ruc', { ruc: '20392817264' }, hdr2)).body.error.code, 'RUC_ALREADY_REGISTERED');

    assert.equal((await call('POST', '/merchants/me/sales/activate', { plan: 'BASIC' }, hdr)).status, 200);
    assert.equal((await call('GET', '/merchants/me/profile-access', undefined, hdr)).body.next_step, 'SELL');

    // Perfil Provider con el RUC y la clave del mismo usuario.
    const prov = await call('POST', '/merchants/me/provider-profile', {}, hdr);
    assert.equal(prov.status, 201);
    resetRateLimits();
    const dual = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000031', device_id: 'profiles_device_00001' });
    assert.equal(dual.status, 201);
    assert.deepEqual(dual.body.profiles, ['EMPRENDEDOR', 'PROVIDER'], 'dos perfiles: el modal de elección');
    assert.equal(dual.body.provider.provider_id, prov.body.provider_id);
    const mine = { 'X-Provider-Id': dual.body.provider.provider_id, 'X-Provider-Token': dual.body.provider.provider_token };
    assert.equal((await call('GET', '/providers/me', undefined, mine)).status, 200);
  });

  test('un comercio nuevo no puede crear links hasta activar Kuota Payments', async () => {
    resetRateLimits();
    await register('930000033', '73000033', '739164');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000033', device_id: 'profiles_device_00003' });
    const hdr = { Authorization: `Bearer ${login.body.access_token}`, 'X-Device-Id': 'profiles_device_00003', 'Idempotency-Key': 'idem-profiles-0000001' };
    const r = await call('POST', '/payment-links', { amount_cents: 30000 }, hdr);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'PAYMENTS_NOT_ACTIVE');
  });
});

describe('Identidad: DNI o carnet de extranjería', () => {
  test('un extranjero se registra con carnet de extranjería, se valida el formato y recupera el PIN con su carnet', async () => {
    resetRateLimits();
    const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEVICE, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' });
    const id = s.body.session_id as string;
    const base = { account_type: 'PERSONAL', full_name: 'MARIA EXTRANJERA QA', phone: '930000041', whatsapp_opt_in: true };
    // Formato inválido: un CE no es un DNI de 8 dígitos ni lleva símbolos raros.
    const bad = await call('POST', `/onboarding/sessions/${id}/merchant-identity`, { ...base, doc_type: 'CE', dni: '1234' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, 'CE_INVALID');
    // Sin doc_type sigue siendo DNI, y un CE en el campo de DNI se rechaza.
    assert.equal((await call('POST', `/onboarding/sessions/${id}/merchant-identity`, { ...base, dni: '001234567' })).body.error.code, 'DNI_INVALID');
    const ok = await call('POST', `/onboarding/sessions/${id}/merchant-identity`, { ...base, doc_type: 'CE', dni: '001-234-567' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    await call('PUT', `/onboarding/sessions/${id}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Bodega CE' });
    await call('PUT', `/onboarding/sessions/${id}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
    const done = await call('POST', `/onboarding/sessions/${id}/complete`, { business_name: 'Bodega CE', phone: '930000041' });
    assert.equal(done.status, 201);
    assert.equal((await call('POST', `/onboarding/sessions/${id}/security-pin`, { pin: '739164' })).status, 200);

    // Recuperar el PIN con el carnet (con o sin guiones) funciona; con otro número no.
    resetRateLimits();
    const wrong = await recoverPin({ phone: '+51930000041', dni: '001234568', new_pin: '582941', device_id: 'ce_device_000000001' });
    assert.notEqual(wrong.status, 201);
    resetRateLimits();
    const rec = await recoverPin({ phone: '+51930000041', dni: '001234567', new_pin: '582941', device_id: 'ce_device_000000001' });
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
  });
});

describe('Proveedor: representante legal con carnet de extranjería', () => {
  test('se registra con CE, se valida el formato y recupera el PIN con el carnet', async () => {
    resetRateLimits();
    const sid = 'ses_provider_ce_' + Date.now();
    const bad = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20481920381', legal_rep_doc_type: 'CE', legal_rep_dni: '12AB', whatsapp: '984000222' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, 'CE_INVALID');
    assert.equal((await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20481920381', legal_rep_dni: '', whatsapp: '984000222' })).body.error.code, 'DNI_INVALID', 'sin documento no se registra');
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20481920381', legal_rep_doc_type: 'CE', legal_rep_dni: 'x0012-3456-7', whatsapp: '984000222' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);

    resetRateLimits();
    const wrong = await recoverPin({ phone: '+51984000222', dni: 'X001234568', new_pin: '582941', device_id: 'prov_ce_device_00001' });
    assert.notEqual(wrong.status, 201);
    resetRateLimits();
    const rec = await recoverPin({ phone: '+51984000222', dni: 'x001-234-567', new_pin: '582941', device_id: 'prov_ce_device_00001' });
    assert.equal(rec.status, 201, JSON.stringify(rec.body));
    assert.equal(rec.body.role, 'PROVIDER');
  });
});

describe('Panel del proveedor: cuenta de abono y pedidos', () => {
  test('la cuenta de abono exige sesión, PIN y un CCI válido del banco elegido; los pedidos son solo los suyos', async () => {
    resetRateLimits();
    const sid = 'ses_provider_panel_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20100041953', legal_rep_dni: '47891234', whatsapp: '984000333' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const mine = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };
    const cci = '00219400123456789012';

    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci, pin: '739164' })).status, 401, 'sin sesión de proveedor no se cambia');
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci: '0021940012345678901X', pin: '739164' }, mine)).body.error.code, 'CCI_INVALID');
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BBVA', cci, pin: '739164' }, mine)).body.error.code, 'CCI_BANK_MISMATCH');
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci }, mine)).body.error.code, 'PIN_INVALID', 'sin PIN no se cambia');
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci, pin: '000111' }, mine)).status, 401);
    assert.equal((await call('GET', '/providers/me', undefined, mine)).body.settlement, null, 'nada se guardó con los intentos fallidos');

    const ok = await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci: '002-194-00123456789012', pin: '739164' }, mine);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const me = await call('GET', '/providers/me', undefined, mine);
    assert.equal(me.body.settlement.bank, 'BCP');
    assert.ok(me.body.settlement.account_masked.endsWith('9012'));
    assert.ok(!JSON.stringify(me.body).includes(cci), 'el CCI completo no se devuelve');

    // Cambiar una cuenta ya registrada queda pendiente; la vigente sigue recibiendo los abonos.
    const cci2 = '00219400987654321098';
    const change = await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci: cci2, pin: '739164' }, mine);
    assert.equal(change.status, 202, JSON.stringify(change.body));
    assert.equal(change.body.status, 'PENDING');
    assert.ok(Date.parse(change.body.effective_at) - Date.now() > 23 * 3_600_000, 'espera de 24 h');
    let me2 = await call('GET', '/providers/me', undefined, mine);
    assert.ok(me2.body.settlement.account_masked.endsWith('9012'), 'la cuenta vigente no cambia');
    assert.ok(me2.body.settlement_pending.account_masked.endsWith('1098'));
    assert.ok(!JSON.stringify(me2.body).includes(cci2), 'el CCI pendiente tampoco se devuelve completo');
    // Repetir la cuenta vigente no abre un cambio.
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci, pin: '739164' }, mine)).status, 200);
    assert.ok((await call('GET', '/providers/me', undefined, mine)).body.settlement_pending, 'sigue el cambio pendiente');
    // Cancelar solo con sesión; sin sesión no.
    assert.equal((await call('DELETE', '/providers/settlement-account/pending')).status, 401);
    assert.equal((await call('DELETE', '/providers/settlement-account/pending', undefined, mine)).status, 200);
    assert.equal((await call('DELETE', '/providers/settlement-account/pending', undefined, mine)).body.error.code, 'NO_PENDING_CHANGE');
    assert.equal((await call('GET', '/providers/me', undefined, mine)).body.settlement_pending, null);
    // Al vencer la espera, la cuenta nueva pasa a ser la vigente.
    assert.equal((await call('PUT', '/providers/settlement-account', { bank: 'BCP', cci: cci2, pin: '739164' }, mine)).status, 202);
    const { db: coreDb } = await import('../src/db/database.js');
    await coreDb.prepare('UPDATE provider_profiles SET settlement_pending_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), conf.body.provider_id);
    me2 = await call('GET', '/providers/me', undefined, mine);
    assert.ok(me2.body.settlement.account_masked.endsWith('1098'));
    assert.equal(me2.body.settlement_pending, null);

    const orders = await call('GET', '/providers/orders', undefined, mine);
    assert.equal(orders.status, 200);
    assert.deepEqual(orders.body.orders, []);
    assert.equal((await call('GET', '/providers/orders', undefined, { 'X-Provider-Id': 'prov_donlucho', 'X-Provider-Token': conf.body.provider_token })).status, 401, 'no se ven pedidos de otro proveedor');
  });
});

describe('Remediación P1: PIN reforzado, congelación de cuenta, idempotencia concurrente y doble control', () => {
  test('P1-8: rechaza PINs secuenciales, fechas y subcadenas del DNI o celular; no guarda PIN en users ni onboarding_sessions', async () => {
    await resetRateLimits();
    const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEVICE, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' });
    const sid = s.body.session_id as string;
    await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, { account_type: 'PERSONAL', dni: '45829173', full_name: 'PIN TEST', phone: '941827365', whatsapp_opt_in: true });
    await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Bodega PIN' });
    await call('PUT', `/onboarding/sessions/${sid}/products`, { products: [{ name: 'Agua', price_cents: 200, is_frequent: true }] });
    await call('POST', `/onboarding/sessions/${sid}/complete`, { business_name: 'Bodega PIN', phone: '941827365' });

    for (const weak of ['234567', '765432', '150895', '199408', '458291', '182736']) {
      const r = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: weak });
      assert.equal(r.status, 422, `PIN débil debe rechazarse: ${weak}`);
    }
    const ok = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' });
    assert.equal(ok.status, 200);

    const { db: coreDb } = await import('../src/db/database.js');
    const sessRow = await coreDb.get<{ security_pin: string | null }>('SELECT security_pin FROM onboarding_sessions WHERE id = ?', sid);
    const userRow = await coreDb.get<{ security_pin: string | null }>('SELECT u.security_pin FROM users u JOIN onboarding_sessions os ON os.user_id = u.id WHERE os.id = ?', sid);
    assert.equal(sessRow?.security_pin, null, 'onboarding_sessions.security_pin debe ser NULL');
    assert.equal(userRow?.security_pin, null, 'users.security_pin debe ser NULL');
  });

  test('P1-3: congelar la cuenta revoca sesiones, bloquea el PIN y pausa la línea de crédito', async () => {
    await resetRateLimits();
    const m = await register('930000051', '73000051', '739164');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000051', device_id: DEVICE });
    assert.equal(login.status, 201);
    const hdr = { Authorization: `Bearer ${login.body.access_token}`, 'X-Device-Id': DEVICE };

    const frz = await call('POST', '/auth/freeze', { reason: 'Robaron mi celular' }, hdr);
    assert.equal(frz.status, 200);
    assert.equal(frz.body.frozen, true);

    assert.equal((await call('GET', '/merchants/me/payments/limits', undefined, hdr)).status, 401, 'sesión revocada');
    assert.equal((await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000051', device_id: DEVICE })).status, 423, 'PIN bloqueado');
    const line = await call('GET', '/credit/line', undefined, { 'X-Merchant-Id': m.merchantId });
    assert.equal(line.body.line.status, 'FROZEN');
  });

  test('P1-10: dos peticiones simultáneas con el mismo Idempotency-Key reciben la misma respuesta', async () => {
    await resetRateLimits();
    const m = await register('930000052', '73000052', '739164');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000052', device_id: DEVICE });
    const hdr = { Authorization: `Bearer ${login.body.access_token}`, 'X-Device-Id': DEVICE, 'Idempotency-Key': 'idem-concurrent-limits-001' };
    const body = { per_tx_cents: 20000, daily_cents: 80000, daily_count: 10 };

    const [r1, r2] = await Promise.all([
      call('PUT', '/merchants/me/payments/limits', body, hdr),
      call('PUT', '/merchants/me/payments/limits', body, hdr)
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(r1.body.own, r2.body.own);
  });

  test('P1-9: rol READ no puede mutar y doble control exige segundo aprobador en acciones críticas', async () => {
    process.env.KUOTA_ADMIN_READ_TOKEN = 'read_only_token_32_chars_minimum_0001';
    process.env.KUOTA_REQUIRE_DUAL_CONTROL = '1';
    try {
      const readH = { Authorization: 'Bearer read_only_token_32_chars_minimum_0001' };
      assert.equal((await call('GET', '/internal/features', undefined, readH)).status, 200);
      assert.equal((await call('PUT', '/internal/features/LINK_CREATE', { enabled: true }, readH)).status, 403);

      const { secrets } = await import('../src/security/config.js');
      const superH = { Authorization: `Bearer ${secrets.adminToken}`, 'X-Admin-Actor': 'ana.ops' };
      assert.equal((await call('PUT', '/internal/features/LINK_CREATE', { enabled: true }, superH)).status, 403, 'falta segundo aprobador');
      assert.equal((await call('PUT', '/internal/features/LINK_CREATE', { enabled: true }, { ...superH, 'X-Admin-Approver': 'ana.ops' })).status, 403, 'mismo aprobador rechazado');
      assert.equal((await call('PUT', '/internal/features/LINK_CREATE', { enabled: true }, { ...superH, 'X-Admin-Approver': 'carlos.lead' })).status, 200);
    } finally {
      delete process.env.KUOTA_ADMIN_READ_TOKEN;
      delete process.env.KUOTA_REQUIRE_DUAL_CONTROL;
    }
  });

  test('D2/D6/D13: alerta de PIN desde dispositivo desconocido, versión mínima forzada (426) y security.txt', async () => {
    await resetRateLimits();
    await register('930000053', '73000053', '739164');
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51930000053', device_id: DEVICE });
    assert.equal(login.status, 201);

    // 5 fallos desde un dispositivo no reconocido generan alerta específica.
    const unknownDevice = 'unknown_device_attacker_99';
    for (let i = 0; i < 5; i++) {
      await call('POST', '/auth/sessions', { pin: '999999', phone: '+51930000053', device_id: unknownDevice });
    }
    const alerts = await call('GET', '/merchants/me/payments/alerts', undefined, { Authorization: `Bearer ${login.body.access_token}`, 'X-Device-Id': DEVICE });
    assert.equal(alerts.status, 200);
    assert.ok(alerts.body.data.some((a: Json) => a.kind === 'PIN_LOCKED' && String(a.title).includes('dispositivo no reconocido')));

    // Versión mínima forzada (426 Upgrade Required).
    process.env.KUOTA_MIN_APP_VERSION_CODE = '5';
    try {
      const oldApp = await call('GET', '/merchants/me/home', undefined, { 'X-Merchant-Id': login.body.merchant_id, 'X-App-Version-Code': '4' });
      assert.equal(oldApp.status, 426);
      assert.equal(oldApp.body.error.code, 'APP_UPDATE_REQUIRED');
    } finally {
      delete process.env.KUOTA_MIN_APP_VERSION_CODE;
    }

    // /.well-known/security.txt disponible.
    const secTxt = await fetch(`${base.replace('/api/v1', '')}/.well-known/security.txt`);
    assert.equal(secTxt.status, 200);
    assert.ok((await secTxt.text()).includes('Contact: mailto:seguridad@kuota.pe'));
  });
});

describe('Crédito: motor de niveles (3 compras puntuales suben, una atrasada baja)', () => {
  test('reglas puras', async () => {
    const { decideLevelChange, lateDaysOf } = await import('../src/services/creditLevels.js');
    const base = { level: 1, consecutive: 0, promoteAfter: 3, maxLevel: 6, late: false };
    assert.deepEqual(decideLevelChange(base), { level: 1, consecutive: 1, change: 'NONE' });
    assert.deepEqual(decideLevelChange({ ...base, consecutive: 2 }), { level: 2, consecutive: 0, change: 'PROMOTED' });
    assert.deepEqual(decideLevelChange({ ...base, level: 6, consecutive: 2 }), { level: 6, consecutive: 3, change: 'NONE' }, 'el nivel máximo no sube');
    assert.deepEqual(decideLevelChange({ ...base, level: 3, consecutive: 2, late: true }), { level: 2, consecutive: 0, change: 'DEMOTED' });
    assert.deepEqual(decideLevelChange({ ...base, late: true }), { level: 1, consecutive: 0, change: 'NONE' }, 'el nivel 1 no baja');
    assert.equal(lateDaysOf('2026-11-10', '2026-11-10'), 0);
    assert.equal(lateDaysOf('2026-11-10', '2026-11-09'), 0);
    assert.equal(lateDaysOf('2026-11-10', '2026-11-13'), 3);
  });

  test('tres compras pagadas a tiempo suben de nivel y cupo; una cuota atrasada baja un nivel', async () => {
    resetRateLimits();
    const m = await register('930000071', '73000071', '739164');
    const h = { 'X-Merchant-Id': m.merchantId };
    const levels = await call('GET', '/credit/levels');
    const cap = (n: number) => levels.body.find((l: { level: number }) => l.level === n).max_line_cents;

    const buyAndPayAll = async (n: number, late = false) => {
      const buy = await call('POST', '/credit/purchases', { provider_id: 'prov_donlucho', total_cents: 20000, installments: 3, pin: '739164', idempotency_key: `idem_levels_${n}_${late}` }, h);
      assert.equal(buy.status, 201, JSON.stringify(buy.body));
      const active = (await call('GET', '/credit/purchases/active', undefined, h)).body;
      if (late) {
        const { db: coreDb } = await import('../src/db/database.js');
        await coreDb.prepare("UPDATE installments SET due_date = '2020-01-01' WHERE id = ?").run(active.installments[0].id);
      }
      let last: Json = {};
      for (const inst of active.installments) last = (await call('POST', `/credit/installments/${inst.id}/pay`, undefined, h)).body;
      return last;
    };

    const first = await buyAndPayAll(1);
    assert.equal(first.level, 1);
    assert.equal(first.consecutive_on_time, 1, 'la racha cuenta compras, no cuotas');
    await buyAndPayAll(2);
    const third = await buyAndPayAll(3);
    assert.equal(third.level_change, 'PROMOTED');
    assert.equal(third.level, 2);
    assert.equal(third.consecutive_on_time, 0);
    assert.equal((await call('GET', '/credit/line', undefined, h)).body.line.total_limit_cents, cap(2), 'el cupo pasa al del nuevo nivel');

    const late = await buyAndPayAll(4, true);
    assert.equal(late.level_change, 'DEMOTED');
    assert.equal(late.level, 1);
    assert.equal(late.consecutive_on_time, 0);
    assert.equal((await call('GET', '/credit/line', undefined, h)).body.line.total_limit_cents, cap(1));
  });
});

describe('Proveedor: revisión manual de la verificación', () => {
  test('operaciones aprueba o rechaza con motivo; el proveedor ve el motivo y puede pedir otra revisión', async () => {
    resetRateLimits();
    const { db: coreDb } = await import('../src/db/database.js');
    await coreDb.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20555000139', 'IMPORTADORA ANDES S.A.C.', 'SOCIEDAD ANONIMA CERRADA', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    const sid = 'ses_provider_kyc_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20555000139', legal_rep_dni: '47891234', whatsapp: '984000777' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const mine = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };
    const { secrets } = await import('../src/security/config.js');
    const admin = { Authorization: `Bearer ${secrets.adminToken}` };
    const pid = conf.body.provider_id as string;

    assert.equal((await call('GET', '/internal/provider-reviews')).status, 401);
    const queue = await call('GET', '/internal/provider-reviews', undefined, admin);
    assert.ok(queue.body.data.some((r: { id: string }) => r.id === pid), 'aparece en la cola de revisión');
    assert.ok(!JSON.stringify(queue.body).includes('984000777'), 'la cola no expone el WhatsApp');

    assert.equal((await call('POST', `/internal/provider-reviews/${pid}/reject`, {}, admin)).body.error.code, 'REASON_REQUIRED');
    assert.equal((await call('POST', `/internal/provider-reviews/${pid}/approve`, { approved_limit_cents: 450.5 }, admin)).body.error.code, 'LIMIT_REQUIRED');
    assert.equal((await call('POST', `/internal/provider-reviews/${pid}/quizas`, {}, admin)).status, 422);

    assert.equal((await call('POST', `/internal/provider-reviews/${pid}/reject`, { reason: 'El RUC no coincide con el representante.' }, admin)).status, 200);
    const rejected = await call('GET', '/providers/me', undefined, mine);
    assert.equal(rejected.body.kyc_status, 'REJECTED');
    assert.equal(rejected.body.kyc_reject_reason, 'El RUC no coincide con el representante.');
    assert.equal((await call('POST', `/internal/provider-reviews/${pid}/reject`, { reason: 'Otra vez' }, admin)).status, 404, 'ya no está en revisión');

    assert.equal((await call('POST', '/providers/kyc/retry')).status, 401);
    assert.equal((await call('POST', '/providers/kyc/retry', undefined, mine)).body.kyc_status, 'IN_REVIEW');
    assert.equal((await call('POST', '/providers/kyc/retry', undefined, mine)).body.error.code, 'NOT_REJECTED');

    const ok = await call('POST', `/internal/provider-reviews/${pid}/approve`, { approved_limit_cents: 3_000_000 }, admin);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const approved = await call('GET', '/providers/me', undefined, mine);
    assert.equal(approved.body.kyc_status, 'APPROVED');
    assert.equal(approved.body.approved_limit_cents, 3_000_000);
    assert.equal(approved.body.kyc_reject_reason, null);
  });
});

describe('FAQ remota (APK-066)', () => {
  test('GET /faq es pública y la comisión sale de la configuración', async () => {
    const r = await call('GET', '/faq');
    assert.equal(r.status, 200);
    const items = r.body.items as Array<{ id: string; q: string; a: string }>;
    assert.ok(items.length >= 3);
    assert.ok(items.every((i) => i.id && i.q && i.a));
    assert.match(items.find((i) => i.id === 'comision')!.a, /1 %/);
  });
});

describe('Evidencia de consentimiento (APK-055)', () => {
  test('la sesión guarda versión, fecha, huella de IP (no la IP) y versión de la app', async () => {
    const { db } = await import('../src/db/database.js');
    const r = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: DEVICE }, { 'X-App-Version-Code': '6' });
    assert.equal(r.status, 201);
    const row = (await db.prepare('SELECT terms_version, privacy_version, accepted_at, accepted_ip_hash, accepted_app_version FROM onboarding_sessions WHERE id = ?').get(r.body.session_id)) as Json;
    assert.equal(row.terms_version, '2026.1');
    assert.ok(row.accepted_at);
    assert.match(row.accepted_ip_hash as string, /^[0-9a-f]{32}$/);
    assert.ok(!String(row.accepted_ip_hash).includes('127.0.0.1'));
    assert.equal(row.accepted_app_version, '6');
  });
});

describe('Baja de cuenta del proveedor (APK-062)', () => {
  test('exige sesión, confirmación y PIN; anonimiza y deja la cuenta sin acceso', async () => {
    resetRateLimits();
    const { db: coreDb } = await import('../src/db/database.js');
    await coreDb.prepare("INSERT INTO sunat_contribuyentes (ruc, nombre_razon_social, tipo_contribuyente, estado_contribuyente, condicion_domicilio, created_at) VALUES ('20555000147', 'COMERCIAL SUR S.A.C.', 'SOCIEDAD ANONIMA CERRADA', 'ACTIVO', 'HABIDO', utc_now_text()) ON CONFLICT (ruc) DO NOTHING").run();
    const sid = 'ses_provider_close_' + Date.now();
    const conf = await call('POST', '/businesses/confirm', { session_id: sid, ruc: '20555000147', legal_rep_dni: '47891234', whatsapp: '984000444' });
    assert.equal(conf.status, 201, JSON.stringify(conf.body));
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const mine = { 'X-Provider-Id': conf.body.provider_id, 'X-Provider-Token': conf.body.provider_token };

    assert.equal((await call('POST', '/providers/account/close', { confirm: true, pin: '739164' })).status, 401, 'sin sesión no se cierra');
    assert.equal((await call('POST', '/providers/account/close', { pin: '739164' }, mine)).body.error.code, 'CONFIRM_REQUIRED');
    assert.equal((await call('POST', '/providers/account/close', { confirm: true, pin: '111111' }, mine)).body.error.code, 'PIN_INVALID');
    const check = await call('GET', '/providers/account/closure-check', undefined, mine);
    assert.deepEqual(check.body, { can_close: true, blockers: [] });

    const closed = await call('POST', '/providers/account/close', { confirm: true, pin: '739164', reason: 'Dejé el negocio' }, mine);
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    const row = (await coreDb.prepare('SELECT legal_name, ruc, whatsapp, pin_hash, kyc_status, closed_at FROM provider_profiles WHERE id = ?').get(conf.body.provider_id)) as Json;
    assert.equal(row.legal_name, 'Cuenta cerrada');
    assert.equal(row.ruc, null);
    assert.equal(row.whatsapp, null);
    assert.equal(row.pin_hash, null);
    assert.equal(row.kyc_status, 'CLOSED');
    assert.ok(row.closed_at);
    assert.equal((await call('GET', '/providers/me', undefined, mine)).status, 401, 'el token ya no sirve');
  });

  test('con una compra a crédito sin saldar no se puede cerrar', async () => {
    const { db: coreDb } = await import('../src/db/database.js');
    const { providerClosureBlockers } = await import('../src/services/providerClosure.js');
    assert.deepEqual(await providerClosureBlockers('prov_inexistente'), []);
    const open = (await coreDb.prepare("SELECT provider_id FROM credit_purchases WHERE status IN ('ACTIVE_ON_TIME', 'ACTIVE_OVERDUE') LIMIT 1").get()) as { provider_id: string } | undefined;
    assert.ok(open, 'el seed trae una compra activa');
    assert.equal((await providerClosureBlockers(open.provider_id))[0].code, 'OPEN_CREDIT_PURCHASES');
  });
});
