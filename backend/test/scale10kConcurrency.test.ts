// Pruebas de arquitectura para 10,000 usuarios simultáneos (v5.23.0):
//   1. Group-Commit Coalescing en audit(): 25 escrituras concurrentes mantienen cadena SHA-256 + HMAC 100 % íntegra
//      y preservan atomicidad de rollback dentro de paymentsDb.tx().
//   2. Caché Redis de sesiones en requireMerchant() con invalidación instantánea O(1) al ejecutar revokeSessions().
//   3. Edge CDN Cache-Control (s-maxage=30, stale-while-revalidate=120) + ETag 304 Not Modified en catálogos y /sync/state.
//   4. Protección anti-tormenta SSE (acquireSseSlot tope por instancia + jitteredSseTiming).
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-scale10k-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases, paymentsDb } = await import('../src/db/database.js');
const { audit, verifyAuditChain } = await import('../src/security/audit.js');
const { issueSession, linkDevice, revokeSessions } = await import('../src/security/auth.js');
const { acquireSseSlot, getSseStats, jitteredSseTiming } = await import('../src/services/paymentEventsBus.js');
const { mapWithConcurrency } = await import('../src/security/edgeCache.js');

let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;
let base = '';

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

describe('10K Concurrency · Group-Commit Coalescing en audit()', () => {
  test('25 llamadas concurrentes a audit() se agrupan sin romper la cadena SHA-256/HMAC', async () => {
    const beforeChain = await verifyAuditChain();
    assert.equal(beforeChain.ok, true);

    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        audit({
          actorType: 'MERCHANT',
          actorId: 'mer_carlos',
          action: 'CONCURRENT_10K_TEST',
          target: `evt_${i}`,
          result: 'OK',
          details: { idx: i }
        })
      )
    );

    const afterChain = await verifyAuditChain();
    assert.equal(afterChain.ok, true);
    assert.equal(afterChain.count, beforeChain.count + 25);
  });

  test('audit() dentro de paymentsDb.tx() se revierte atómicamente si la transacción hace rollback', async () => {
    const beforeChain = await verifyAuditChain();
    await assert.rejects(
      paymentsDb.tx(async () => {
        await audit({
          actorType: 'SYSTEM',
          action: 'SHOULD_ROLLBACK',
          result: 'OK'
        });
        throw new Error('force-rollback');
      }),
      /force-rollback/
    );
    const afterChain = await verifyAuditChain();
    assert.equal(afterChain.ok, true);
    assert.equal(afterChain.count, beforeChain.count);
  });
});

describe('10K Concurrency · Caché Redis de sesiones con invalidación instantánea', () => {
  let redisSrv: http.Server;
  let redisBase = '';
  const kvStore = new Map<string, string>();
  let redisOps = 0;

  before(async () => {
    redisSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        redisOps++;
        const execCmd = (cmd: any[]) => {
          const op = String(cmd[0] || '').toUpperCase();
          if (op === 'GET') return kvStore.get(String(cmd[1])) ?? null;
          if (op === 'SET') {
            kvStore.set(String(cmd[1]), String(cmd[2]));
            return 'OK';
          }
          if (op === 'DEL') {
            let n = 0;
            for (const k of cmd.slice(1)) {
              if (kvStore.delete(String(k))) n++;
            }
            return n;
          }
          if (op === 'INCR') {
            const k = String(cmd[1]);
            const next = Number(kvStore.get(k) || '0') + 1;
            kvStore.set(k, String(next));
            return next;
          }
          if (op === 'EXPIRE') return 1;
          if (op === 'PING') return 'PONG';
          if (op === 'EVAL') return [1, 60_000];
          return null;
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url?.endsWith('/pipeline')) {
          const cmds = JSON.parse(body || '[]') as any[][];
          res.end(JSON.stringify(cmds.map((c) => ({ result: execCmd(c) }))));
          return;
        }
        const cmd = JSON.parse(body || '[]') as any[];
        res.end(JSON.stringify({ result: execCmd(cmd) }));
      });
    });
    await new Promise<void>((r) => redisSrv.listen(0, '127.0.0.1', () => r()));
    redisBase = `http://127.0.0.1:${(redisSrv.address() as AddressInfo).port}`;
  });

  after(() => {
    redisSrv?.close();
  });

  test('requireMerchant cachea sesión en Redis y revokeSessions() invalida inmediatamente en el siguiente request', async () => {
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    try {
      process.env.UPSTASH_REDIS_REST_URL = redisBase;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'test_tok';

      const devId = 'dev_10k_redis_cache_01';
      await linkDevice('mer_carlos', devId, 'Pixel 10K', '127.0.0.1');
      const ses = await issueSession('mer_carlos', devId);
      const headers = { Authorization: `Bearer ${ses.accessToken}`, 'X-Device-Id': devId };

      // 1ra llamada: miss en Redis -> carga DB y guarda en Redis
      const r1 = await fetch(`${base}/merchants/me/payments/limits`, { headers });
      assert.equal(r1.status, 200);
      assert.ok(kvStore.has(`kuota:sess:${ses.sessionId}`), 'La sesión debe guardarse en Redis');

      // 2da llamada: acierto directo desde Redis (0 queries DB)
      const opsBefore = redisOps;
      const r2 = await fetch(`${base}/merchants/me/payments/limits`, { headers });
      assert.equal(r2.status, 200);
      assert.ok(redisOps > opsBefore);

      // Revocación instantánea: debe incrementar la época en Redis y rechazar de inmediato con 401
      await revokeSessions('mer_carlos', { deviceId: devId });
      assert.equal(kvStore.get('kuota:mrev:mer_carlos'), '1');

      const r3 = await fetch(`${base}/merchants/me/payments/limits`, { headers });
      assert.equal(r3.status, 401);
      const errBody = (await r3.json()) as Record<string, any>;
      assert.equal(errBody.error?.code, 'SESSION_REVOKED');
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevTok;
    }
  });
});

describe('10K Concurrency · Edge CDN Cache, ETag 304, SSE Anti-Storm y /health/deep', () => {
  test('GET /store/public/directory y /buyer/network/stores emiten Cache-Control s-maxage y devuelven 304 con If-None-Match', async () => {
    for (const ep of ['/store/public/directory', '/buyer/network/stores']) {
      const r1 = await fetch(`${base}${ep}`);
      assert.equal(r1.status, 200, `${ep} debe devolver 200`);
      const cc = r1.headers.get('cache-control') || '';
      const etag = r1.headers.get('etag') || '';
      assert.ok(cc.includes('s-maxage=30'), `${ep} debe tener s-maxage=30 (actual: ${cc})`);
      assert.ok(cc.includes('stale-while-revalidate=120'), `${ep} debe tener stale-while-revalidate=120`);
      assert.ok(etag.startsWith('W/"'), `${ep} debe emitir ETag débil`);

      const r2 = await fetch(`${base}${ep}`, { headers: { 'If-None-Match': etag } });
      assert.equal(r2.status, 304, `${ep} debe responder 304 Not Modified con ETag igual`);
    }
  });

  test('acquireSseSlot respeta KUOTA_MAX_SSE_PER_INSTANCE y jitteredSseTiming distribuye tiempos', async () => {
    const prevMax = process.env.KUOTA_MAX_SSE_PER_INSTANCE;
    try {
      process.env.KUOTA_MAX_SSE_PER_INSTANCE = '2';
      const rel1 = acquireSseSlot();
      const rel2 = acquireSseSlot();
      const rel3 = acquireSseSlot();
      assert.ok(rel1 !== null);
      assert.ok(rel2 !== null);
      assert.equal(rel3, null, 'El 3er slot debe ser rechazado al alcanzar tope 2');
      assert.equal(getSseStats().active, 2);
      rel1!();
      rel2!();
      assert.equal(getSseStats().active, 0);

      const t = jitteredSseTiming();
      assert.ok(t.retryMs >= 3000 && t.retryMs <= 7500);
      assert.ok(t.recycleMs >= 42_000 && t.recycleMs <= 52_000);
    } finally {
      if (prevMax === undefined) delete process.env.KUOTA_MAX_SSE_PER_INSTANCE;
      else process.env.KUOTA_MAX_SSE_PER_INSTANCE = prevMax;
    }

    const mapped = await mapWithConcurrency([1, 2, 3, 4, 5], 3, async (x) => x * 10);
    assert.deepEqual(mapped, [10, 20, 30, 40, 50]);
  });

  test('/api/v1/health/deep expone métricas concurrency_10k', async () => {
    const res = await fetch(`${base}/health/deep`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.checks.concurrency_10k.audit_group_commit, true);
    assert.equal(body.checks.concurrency_10k.edge_catalog_cache, true);
    assert.equal(typeof body.checks.concurrency_10k.sse.max_per_instance, 'number');
  });
});
