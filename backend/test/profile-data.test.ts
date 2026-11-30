// Ingesta del listener de Yape/Plin: idempotente, con tope de score y sin crear ventas verificadas.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-profdata-'));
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
const { limaRangeToUtc } = await import('../src/services/salesReport.js');
const refreshTokens = new Map<string, string>();
async function merchant(dni: string, fullName: string, phone: string) {
  const device = 'profdata_dev_' + crypto.randomBytes(4).toString('hex');
  const sid = (await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: device, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' })).body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: fullName, phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Tienda ' + dni });
  await call('PUT', `/onboarding/sessions/${sid}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/complete`, { business_name: 'Tienda ' + dni, phone })).status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN })).status, 200);
  const login = await call('POST', '/auth/sessions', { pin: PIN, phone: `+51${phone}`, device_id: device });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  refreshTokens.set(login.body.merchant_id, login.body.refresh_token);
  return { 'X-Merchant-Id': login.body.merchant_id, 'X-Merchant-Token': login.body.identity_token, 'X-Device-Id': device } as Record<string, string>;
}

describe('Datos reales del perfil', () => {
  test('balance del mes: suma por canal y deja fuera lo de meses anteriores', async () => {
    resetRateLimits();
    const me = await merchant('73300001', 'TORRES PAZ LUCIA', '930300001');
    const id = me['X-Merchant-Id'];
    const empty = await call('GET', '/merchants/me/sales/monthly', undefined, me);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.wallet, { verified: { count: 0, total_cents: 0 }, declared: { count: 0, total_cents: 0 } });
    assert.match(empty.body.month, /^\d{4}-\d{2}$/);

    await call('POST', '/merchants/me/sales/ingest', { events: [
      { client_id: 'ntf_aaaaaaaa_1', source: 'YAPE', amount_cents: 1000, payer_name: 'Ana', operation_ref: null, device_ts: new Date().toISOString() },
      { client_id: 'ntf_bbbbbbbb_2', source: 'PLIN', amount_cents: 2500, payer_name: 'Luis', operation_ref: null, device_ts: new Date().toISOString() }
    ] }, me);
    await call('POST', '/merchants/me/sales', { amount_cents: 700, concept: 'Venta de mostrador' }, me);
    await db.prepare("INSERT INTO sales (id, merchant_id, source, amount_cents, concept, verified, occurred_at, created_at) VALUES (?, ?, 'YAPE', 99900, 'viejo', 0, '2020-01-15 12:00:00', '2020-01-15 12:00:00')").run('sale_old_1', id);

    const r = await call('GET', '/merchants/me/sales/monthly', undefined, me);
    assert.deepEqual(r.body.wallet.declared, { count: 2, total_cents: 3500 });
    assert.deepEqual(r.body.manual.declared, { count: 1, total_cents: 700 });
    assert.deepEqual(r.body.payment_link.declared, { count: 0, total_cents: 0 });
    assert.equal((await call('GET', '/merchants/me/sales/monthly', undefined, { ...me, 'X-Merchant-Token': 'A'.repeat(43) })).status, 401);
  });

  test('historial de cuotas: vacío al inicio y solo las cuotas pagadas del propio comercio', async () => {
    resetRateLimits();
    const me = await merchant('73300002', 'MEJIA ROJAS PABLO', '930300002');
    const other = await merchant('73300003', 'CRUZ VEGA INES', '930300003');
    const none = await call('GET', '/credit/installments/history', undefined, me);
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.installments, []);

    for (const [who, tag] of [[me, 'a'], [other, 'b']] as const) {
      const mid = who['X-Merchant-Id'];
      const line = (await db.prepare('SELECT id FROM credit_lines WHERE merchant_id = ?').get(mid)) as { id: string } | undefined;
      assert.ok(line, 'el comercio ya tiene su línea');
      await db.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, receipt_number) VALUES (?, ?, ?, 'prov_x', 90000, 50, 45000, 45000, 3, ?)").run(`pur_${tag}`, mid, line.id, `REC-${tag}-1`);
      await db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status, paid_at, late_days) VALUES (?, ?, 1, 15000, 14000, 1000, '2026-10-15', 'PAID', '2026-10-14 15:00:00', 0)").run(`ins_${tag}_1`, `pur_${tag}`);
      await db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status) VALUES (?, ?, 2, 15000, 14000, 1000, '2026-11-15', 'PENDING')").run(`ins_${tag}_2`, `pur_${tag}`);
    }
    const mine = await call('GET', '/credit/installments/history', undefined, me);
    assert.equal(mine.body.installments.length, 1, 'la cuota pendiente y la del otro comercio no aparecen');
    assert.equal(mine.body.installments[0].id, 'ins_a_1');
    assert.equal(mine.body.installments[0].number, 1);
    assert.equal(mine.body.installments[0].total, 3);
    assert.equal(mine.body.installments[0].amount_cents, 15000);
  });

  test('resumen de bienvenida: el siguiente nivel sale de la tabla de niveles', async () => {
    resetRateLimits();
    const me = await merchant('73300004', 'LOPEZ RIOS SARA', '930300004');
    const r = await call('GET', '/merchants/me/welcome-summary', undefined, me);
    const next = (await db.prepare('SELECT level, max_line_cents FROM credit_levels WHERE level = ?').get(Number(r.body.credit_line.level) + 1)) as { level: number; max_line_cents: number } | undefined;
    assert.ok(next, 'existe un nivel siguiente en la tabla');
    assert.equal(r.body.next_level.level, next.level);
    assert.equal(r.body.next_level.limit_cents, next.max_line_cents);
  });

  test('la versión de términos y privacidad la decide el servidor, no el cliente', async () => {
    resetRateLimits();
    const r = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: 'consent_dev_00000001', accepted_terms_version: 'inventada', accepted_privacy_version: '0.0' });
    assert.equal(r.status, 201);
    const row = (await db.get('SELECT terms_version, privacy_version FROM onboarding_sessions WHERE id = ?', r.body.session_id)) as { terms_version: string; privacy_version: string };
    assert.equal(row.terms_version, '2026.1');
    assert.equal(row.privacy_version, '2026.1');
  });

  test('historial de compras: trae el recibo y las cuotas pagadas, solo del propio comercio', async () => {
    resetRateLimits();
    const me = await merchant('73300005', 'ARCE SOLIS TOMAS', '930300005');
    const other = await merchant('73300006', 'BRAVO NINA ELSA', '930300006');
    assert.deepEqual((await call('GET', '/credit/purchases', undefined, me)).body.purchases, []);
    for (const [who, tag] of [[me, 'p'], [other, 'q']] as const) {
      const mid = who['X-Merchant-Id'];
      const line = (await db.get('SELECT id FROM credit_lines WHERE merchant_id = ?', mid)) as { id: string };
      await db.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, status, receipt_number) VALUES (?, ?, ?, 'prov_x', 90000, 50, 45000, 45000, 3, 'ACTIVE_ON_TIME', ?)").run(`pur_h_${tag}`, mid, line.id, `REC-H-${tag}`);
      await db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status, paid_at) VALUES (?, ?, 1, 15000, 14000, 1000, '2026-10-15', 'PAID', '2026-10-14 15:00:00')").run(`ins_h_${tag}`, `pur_h_${tag}`);
    }
    const r = await call('GET', '/credit/purchases', undefined, me);
    assert.equal(r.body.purchases.length, 1);
    assert.equal(r.body.purchases[0].receipt_number, 'REC-H-p');
    assert.equal(r.body.purchases[0].paid_installments, 1);
    assert.equal(r.body.purchases[0].financed_cents, 45000);
  });

  test('detalle del score: cada señal con su aporte, su máximo y cómo mejorarla', async () => {
    resetRateLimits();
    const me = await merchant('73300007', 'SALAS PINTO RENATO', '930300007');
    const r = await call('GET', '/credit/score/me', undefined, me);
    assert.equal(r.status, 200);
    assert.equal(r.body.components.length, 8);
    const sum = r.body.components.reduce((a: number, c: Json) => a + c.points, 0);
    assert.equal(r.body.total, Math.min(900, 300 + sum), 'el total es la base más lo que aporta cada señal');
    for (const c of r.body.components) {
      assert.ok(c.points >= 0 && c.points <= c.max, `${c.key} dentro de su rango`);
      assert.equal(c.hint === '', c.points >= c.max, `${c.key}: la pista aparece solo si falta puntaje`);
    }
    const capt = r.body.components.find((c: Json) => c.key === 'captura_pagos');
    assert.match(capt.hint, /no son comprobantes/);
    if (r.body.next_level) assert.equal(r.body.next_level.points_missing, r.body.next_level.min_total - r.body.total);
  });

  test('bandeja de notificaciones: solo datos reales, no leídas hasta abrir la campana, aislada por comercio', async () => {
    resetRateLimits();
    const me = await merchant('73300030', 'LUNA SOTO ANA', '930300030');
    const other = await merchant('73300031', 'RIOS VEGA PEDRO', '930300031');
    const mid = me['X-Merchant-Id'];
    const empty = await call('GET', '/merchants/me/notifications/feed', undefined, me);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.items, []);
    assert.equal((await call('GET', '/merchants/me/notifications/preferences', undefined, me)).body.unread_count, 0);

    const line = (await db.prepare('SELECT id FROM credit_lines WHERE merchant_id = ?').get(mid)) as { id: string };
    const day = 86_400_000;
    const iso = (ms: number) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ');
    await db.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, receipt_number) VALUES ('pur_nf', ?, ?, 'prov_x', 90000, 50, 45000, 45000, 3, 'REC-NF-1')").run(mid, line.id);
    const ins = (id: string, n: number, due: number, status: string, paid: number | null) =>
      db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status, paid_at) VALUES (?, 'pur_nf', ?, 15000, 14000, 1000, ?, ?, ?)")
        .run(id, n, iso(due), status, paid === null ? null : iso(paid));
    await ins('ins_nf1', 1, -10 * day, 'PAID', -11 * day);
    await ins('ins_nf2', 2, -2 * day, 'PENDING', null);
    await ins('ins_nf3', 3, 2 * day, 'PENDING', null);
    await ins('ins_nf4', 4, 20 * day, 'PENDING', null);

    const feed = await call('GET', '/merchants/me/notifications/feed', undefined, me);
    const kinds = feed.body.items.map((i: Json) => i.kind).sort();
    assert.deepEqual(kinds, ['INSTALLMENT_DUE', 'INSTALLMENT_OVERDUE', 'INSTALLMENT_PAID', 'PURCHASE_ISSUED']);
    assert.ok(feed.body.items.every((i: Json) => i.unread === true));
    assert.match(feed.body.items.find((i: Json) => i.kind === 'INSTALLMENT_OVERDUE').body, /S\/ 150\.00/);
    assert.equal((await call('GET', '/merchants/me/notifications/preferences', undefined, me)).body.unread_count, 4);
    assert.deepEqual((await call('GET', '/merchants/me/notifications/feed', undefined, other)).body.items, []);

    await call('POST', '/merchants/me/notifications/seen', {}, me);
    const after = await call('GET', '/merchants/me/notifications/feed', undefined, me);
    assert.equal(after.body.items.length, 4);
    assert.ok(after.body.items.every((i: Json) => i.unread === false));
    assert.equal((await call('GET', '/merchants/me/notifications/preferences', undefined, me)).body.unread_count, 0);
  });

  test('cerrar sesión revoca el refresh token en el servidor', async () => {
    resetRateLimits();
    const me = await merchant('73300050', 'DIAZ CRUZ ELENA', '930300050');
    const refresh = refreshTokens.get(me['X-Merchant-Id']);
    assert.ok(refresh, 'el login entrega refresh token');
    assert.equal((await call('POST', '/auth/token/revoke', { refresh_token: refresh })).status, 204);
    const after = await call('POST', '/auth/token/refresh', { refresh_token: refresh });
    assert.equal(after.status, 401);
    assert.equal(after.body.error.code, 'REFRESH_TOKEN_INVALID');
    assert.equal((await call('POST', '/auth/token/revoke', { refresh_token: 'inexistente' })).status, 204);
    assert.equal((await call('POST', '/auth/token/revoke', {})).status, 204);
  });

  test('calendario de cuotas: todas las compras, vencidas decididas por el servidor y aislado por comercio', async () => {
    resetRateLimits();
    const me = await merchant('73300060', 'SOTO NIETO CARLA', '930300060');
    const other = await merchant('73300061', 'LEON VARGAS HUGO', '930300061');
    const mid = me['X-Merchant-Id'];
    const empty = await call('GET', '/credit/installments/calendar', undefined, me);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.installments, []);
    assert.match(empty.body.today, /^\d{4}-\d{2}-\d{2}$/);

    const line = (await db.prepare('SELECT id FROM credit_lines WHERE merchant_id = ?').get(mid)) as { id: string };
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    for (const [pid, rec] of [['pur_cal1', 'REC-CAL-1'], ['pur_cal2', 'REC-CAL-2']]) {
      await db.prepare("INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, receipt_number) VALUES (?, ?, ?, 'prov_x', 90000, 50, 45000, 45000, 2, ?)").run(pid, mid, line.id, rec);
    }
    const ins = (id: string, pur: string, n: number, due: string, status: string) =>
      db.prepare("INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status, paid_at) VALUES (?, ?, ?, 15000, 14000, 1000, ?, ?, ?)")
        .run(id, pur, n, due, status, status === 'PAID' ? due : null);
    await ins('cal_a', 'pur_cal1', 1, day(-20), 'PAID');
    await ins('cal_b', 'pur_cal1', 2, day(-5), 'PENDING');
    await ins('cal_c', 'pur_cal2', 1, day(10), 'PENDING');

    const r = await call('GET', '/credit/installments/calendar', undefined, me);
    const byId = Object.fromEntries(r.body.installments.map((i: Json) => [i.id, i]));
    assert.equal(r.body.installments.length, 3, 'incluye cuotas de más de una compra');
    assert.equal(byId.cal_a.status, 'PAID');
    assert.equal(byId.cal_a.overdue, false);
    assert.equal(byId.cal_b.overdue, true, 'pendiente con fecha pasada = vencida');
    assert.equal(byId.cal_c.overdue, false);
    assert.equal(byId.cal_c.total, 2);
    assert.deepEqual((await call('GET', '/credit/installments/calendar', undefined, other)).body.installments, []);
  });

  test('reporte de ventas por rango: totales, ticket promedio, comprobado vs declarado y días de Lima', async () => {
    resetRateLimits();
    const me = await merchant('73300070', 'ARCE PAZ LUCIA', '930300070');
    const other = await merchant('73300071', 'BRAVO SOL DIEGO', '930300071');
    const mid = me['X-Merchant-Id'];
    // 2026-03-10 02:00 UTC = 9 de marzo 21:00 en Lima; 2026-03-10 06:00 UTC = 10 de marzo 01:00 en Lima.
    const sale = (id: string, cents: number, verified: number, at: string) =>
      db.prepare("INSERT INTO sales (id, merchant_id, source, amount_cents, concept, verified, occurred_at) VALUES (?, ?, 'MANUAL', ?, 'x', ?, ?)").run(id, mid, cents, verified, at);
    await sale('rep_1', 1000, 1, '2026-03-10 02:00:00');
    await sale('rep_2', 2000, 0, '2026-03-10 06:00:00');
    await sale('rep_3', 3000, 0, '2026-03-10 15:00:00');
    await sale('rep_4', 9999, 1, '2026-03-12 15:00:00');

    const r = await call('GET', '/merchants/me/sales/report?from=2026-03-09&to=2026-03-10', undefined, me);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.count, 3);
    assert.equal(r.body.total_cents, 6000);
    assert.equal(r.body.avg_ticket_cents, 2000);
    assert.deepEqual(r.body.verified, { count: 1, total_cents: 1000 });
    assert.deepEqual(r.body.declared, { count: 2, total_cents: 5000 });
    assert.deepEqual(r.body.by_day, [
      { day: '2026-03-09', count: 1, total_cents: 1000 },
      { day: '2026-03-10', count: 2, total_cents: 5000 }
    ]);

    const none = await call('GET', '/merchants/me/sales/report?from=2026-01-01&to=2026-01-02', undefined, me);
    assert.equal(none.body.count, 0);
    assert.equal(none.body.avg_ticket_cents, 0);
    assert.equal((await call('GET', '/merchants/me/sales/report?from=2026-03-09&to=2026-03-10', undefined, other)).body.count, 0);
    for (const q of ['from=hoy&to=2026-03-10', 'from=2026-03-10&to=2026-03-09', 'from=2026-02-30&to=2026-03-01', 'from=2026-01-01&to=2026-12-31']) {
      assert.equal((await call('GET', `/merchants/me/sales/report?${q}`, undefined, me)).status, 422, q);
    }
    assert.ok('error' in limaRangeToUtc('2026-03-01', '2026-06-30'));
  });
});

describe('Simulador de cuotas', () => {
  test('usa el nivel real del comercio (la misma cuota inicial que se cobrará) y sin sesión el nivel inicial', async () => {
    resetRateLimits();
    const me = await merchant('73300080', 'SALAS PINTO RENATO', '930300080');
    const body = { purchase_cents: 30000, installments: 3 };

    const anonymous = await call('POST', '/credit/simulations', body);
    assert.equal(anonymous.body.level, 1);
    assert.equal(anonymous.body.down_payment_pct, 50);

    const initial = await call('POST', '/credit/simulations', body, me);
    assert.equal(initial.body.level, 1);

    await db.prepare('UPDATE credit_lines SET level = 3 WHERE merchant_id = ?').run(me['X-Merchant-Id']);
    const lvl3 = await call('POST', '/credit/simulations', body, me);
    assert.equal(lvl3.body.level, 3);
    assert.equal(lvl3.body.down_payment_pct, 30);
    assert.equal(lvl3.body.down_payment_cents, 9000);
    assert.equal(lvl3.body.financed_cents, 21000);
    assert.equal(lvl3.body.schedule.length, 3);
    assert.equal(lvl3.body.schedule.reduce((a: number, s: { amount_cents: number }) => a + s.amount_cents, 0), lvl3.body.total_repayment_cents);

    // Un nivel explícito sigue mandando, y uno inválido se rechaza.
    assert.equal((await call('POST', '/credit/simulations', { ...body, level: 5 }, me)).body.down_payment_pct, 10);
    assert.equal((await call('POST', '/credit/simulations', { ...body, level: 9 }, me)).status, 422);

    // La compra real cobra la misma cuota inicial que mostró el simulador.
    const buy = await call('POST', '/credit/purchases', { provider_id: 'prov_donlucho', total_cents: 30000, installments: 3, pin: PIN, idempotency_key: 'idem_sim_lvl3' }, me);
    assert.equal(buy.status, 201, JSON.stringify(buy.body));
    const active = (await call('GET', '/credit/purchases/active', undefined, me)).body;
    assert.equal(active.down_payment_cents, lvl3.body.down_payment_cents);
  });
});

describe('Salud del listener', () => {
  test('el resumen cuenta ventas a mano y avisos del celular de los últimos 7 días', async () => {
    resetRateLimits();
    const me = await merchant('73300090', 'PAREDES LUNA GISELA', '930300090');
    const empty = (await call('GET', '/merchants/me/sales/summary', undefined, me)).body;
    assert.deepEqual(empty.recent, { window_days: 7, listener_count: 0, manual_count: 0, last_listener_at: null });

    assert.equal((await call('POST', '/merchants/me/sales', { amount_cents: 1500, concept: 'Pan' }, me)).status, 201);
    const onlyManual = (await call('GET', '/merchants/me/sales/summary', undefined, me)).body.recent;
    assert.equal(onlyManual.manual_count, 1);
    assert.equal(onlyManual.listener_count, 0);

    const ing = await call('POST', '/merchants/me/sales/ingest', { events: [{ client_id: 'cli_health_0001', source: 'YAPE', amount_cents: 2000, payer_name: 'Ana', operation_ref: 'OP9001', device_ts: new Date().toISOString() }] }, me);
    assert.equal(ing.body.created, 1, JSON.stringify(ing.body));
    const both = (await call('GET', '/merchants/me/sales/summary', undefined, me)).body.recent;
    assert.equal(both.listener_count, 1);
    assert.equal(both.manual_count, 1);
    assert.ok(Math.abs(Date.now() - Date.parse(both.last_listener_at)) < 60_000);

    // Otro comercio no ve nada de esto.
    const other = await merchant('73300091', 'ROJAS CANO MIGUEL', '930300091');
    assert.equal((await call('GET', '/merchants/me/sales/summary', undefined, other)).body.recent.listener_count, 0);
  });
});
