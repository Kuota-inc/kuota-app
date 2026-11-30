// Salud operativa: reglas puras de alertas y la ruta interna /internal/ops/health.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-ops-health-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases } = await import('../src/db/database.js');
const { paymentsDb } = await import('../src/db/client.js');
const { secrets } = await import('../src/security/config.js');
const { evaluateHealth, overallStatus } = await import('../src/services/opsHealth.js');

let base = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;
const admin = () => ({ Authorization: `Bearer ${secrets.adminToken}` });
const get = (p: string, headers: Record<string, string> = admin()) => fetch(`${base}${p}`, { headers });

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
});

const NOW = new Date('2026-11-30T15:00:00.000Z');
const healthy = {
  lastReconciliation: { run_at: '2026-11-30T05:00:00.000Z', status: 'OK' as const, exceptions: 0 },
  rejectedByReason: {},
  capturedNotCredited: 0,
  badSignatures: 0,
  staleReviews: 0,
  now: NOW
};

describe('reglas de alertas', () => {
  test('todo en orden: sin alertas', () => {
    const alerts = evaluateHealth(healthy);
    assert.deepEqual(alerts, []);
    assert.equal(overallStatus(alerts), 'OK');
  });

  test('sin conciliación o con más de 30 h es crítico', () => {
    assert.equal(evaluateHealth({ ...healthy, lastReconciliation: null })[0].code, 'RECONCILIATION_NEVER_RAN');
    const stale = evaluateHealth({ ...healthy, lastReconciliation: { ...healthy.lastReconciliation, run_at: '2026-11-29T08:00:00.000Z' } });
    assert.equal(stale[0].code, 'RECONCILIATION_STALE');
    assert.equal(overallStatus(stale), 'CRITICAL');
    // 29 h todavía está dentro del margen.
    const ok = evaluateHealth({ ...healthy, lastReconciliation: { ...healthy.lastReconciliation, run_at: '2026-11-29T10:00:00.000Z' } });
    assert.deepEqual(ok, []);
  });

  test('excepciones de conciliación avisan sin ser críticas', () => {
    const alerts = evaluateHealth({ ...healthy, lastReconciliation: { ...healthy.lastReconciliation, status: 'EXCEPTIONS', exceptions: 2 } });
    assert.equal(alerts[0].code, 'RECONCILIATION_EXCEPTIONS');
    assert.equal(overallStatus(alerts), 'WARN');
  });

  test('un cobro capturado y no abonado es crítico aunque sea uno', () => {
    const alerts = evaluateHealth({ ...healthy, capturedNotCredited: 1 });
    assert.equal(alerts[0].code, 'CAPTURED_NOT_CREDITED');
    assert.equal(overallStatus(alerts), 'CRITICAL');
  });

  test('umbrales de rechazos, firmas inválidas y revisiones atascadas', () => {
    assert.deepEqual(evaluateHealth({ ...healthy, rejectedByReason: { UNKNOWN_LINK: 4 } }), []);
    assert.equal(evaluateHealth({ ...healthy, rejectedByReason: { UNKNOWN_LINK: 3, AMOUNT_MISMATCH: 2 } })[0].code, 'WEBHOOKS_REJECTED');
    assert.deepEqual(evaluateHealth({ ...healthy, badSignatures: 2 }), []);
    assert.equal(evaluateHealth({ ...healthy, badSignatures: 3 })[0].code, 'WEBHOOK_BAD_SIGNATURE');
    assert.equal(evaluateHealth({ ...healthy, staleReviews: 1 })[0].code, 'RISK_REVIEWS_STALE');
  });
});

describe('GET /internal/ops/health', () => {
  test('exige token de administrador', async () => {
    assert.equal((await get('/internal/ops/health', {})).status, 401);
  });

  test('sin conciliación previa es crítico; con ?strict=1 responde 503', async () => {
    const res = await get('/internal/ops/health');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'CRITICAL');
    assert.equal(body.alerts[0].code, 'RECONCILIATION_NEVER_RAN');
    assert.equal(body.reconciliation, null);
    assert.match(body.not_monitored[0], /PAYOUTS/);
    assert.equal((await get('/internal/ops/health?strict=1')).status, 503);
  });

  test('cuenta webhooks de las últimas 24 h y detecta cobros capturados sin abonar', async () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const ins = (id: string, type: string, status: string, reason: string | null, at: string) =>
      paymentsDb
        .prepare("INSERT INTO webhook_events (event_id, type, status, reason, payload_sha256, response_json, received_at) VALUES (?, ?, ?, ?, 'h', '{}', ?)")
        .run(id, type, status, reason, at);
    await ins('evt-ok', 'payment_settled', 'PROCESSED', null, now);
    await ins('evt-cap', 'payment_captured', 'REJECTED', 'AMOUNT_MISMATCH', now);
    await ins('evt-unk', 'payment_captured', 'REJECTED', 'UNKNOWN_LINK', now);
    await ins('evt-old', 'payment_captured', 'REJECTED', 'AMOUNT_MISMATCH', old);
    await paymentsDb
      .prepare("INSERT INTO reconciliation_runs (id, run_at, business_date, status, summary_json, exceptions_json) VALUES ('rec-t1', ?, '2026-11-30', 'EXCEPTIONS', '{}', ?)")
      .run(now, JSON.stringify([{ type: 'X', ref: 'r', detail: 'd' }]));

    const body = await (await get('/internal/ops/health')).json();
    assert.equal(body.status, 'CRITICAL');
    assert.equal(body.webhooks_24h.by_status.PROCESSED, 1);
    assert.equal(body.webhooks_24h.by_status.REJECTED, 2, 'el evento de hace 3 días no cuenta');
    assert.deepEqual(body.webhooks_24h.rejected_by_reason, { AMOUNT_MISMATCH: 1, UNKNOWN_LINK: 1 });
    const codes = body.alerts.map((a: { code: string }) => a.code);
    assert.ok(codes.includes('CAPTURED_NOT_CREDITED'));
    assert.ok(codes.includes('RECONCILIATION_EXCEPTIONS'));
    assert.ok(!codes.includes('RECONCILIATION_NEVER_RAN'));
    assert.equal(body.reconciliation.exceptions, 1);
    // Sin datos personales ni cuerpos de webhook en la respuesta.
    assert.ok(!JSON.stringify(body).includes('payload'));
  });
});
