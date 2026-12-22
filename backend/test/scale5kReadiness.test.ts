// Pruebas integrales de preparación para 5,000+ comercios (v5.22):
//   1. Bloqueadores al apagar KUOTA_SANDBOX=0: planes S/ 0 (FREE_PLAN) y registro CCI (format_plus_360pay vs strict_cce)
//   2. Caché L2 persistente RENIEC en PostgreSQL (public.reniec_identity_cache) para ahorrar créditos Decolecta
//   3. PgBouncer pooler en Vercel serverless + desactivación automática de pg_listen en serverless
//   4. Upstash Redis REST rate limiting atómico + fallback transparente a PostgreSQL
//   5. Escala de cierre diario 9 PM Lima (filtro SQL EXISTS + lotes + concurrencia) y outbox paralelo + audit tail
//   6. Boletas OSE/SUNAT multi-comercio con token cifrado AES-256-GCM por comercio y validación anti-SSRF
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-scale5k-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { db, closeDatabases } = await import('../src/db/database.js');
const { isPoolerActive, resolveMigrationPostgresUrl, resolvePrimaryPostgresUrl } = await import('../src/db/client.js');
const { chargeRecurringSubscription, verifyBankAccountOwnership } = await import('../src/integrations/billingAndBank.js');
const { clearReniecCache, lookupReniecDni } = await import('../src/integrations/reniec.js');
const { emitElectronicBoleta, isValidPublicOseUrl } = await import('../src/integrations/sunatBilling.js');
const { redisPing, redisRateLimitIncrement } = await import('../src/integrations/upstashRedis.js');
const { encryptSecret } = await import('../src/security/crypto.js');
const { verifyAuditChainTail } = await import('../src/security/audit.js');
const { config } = await import('../src/security/config.js');
const { getRealtimeBusStatus, startRealtimeEventBridge } = await import('../src/services/paymentEventsBus.js');
const { enqueueOutboxJob, processPendingOutboxJobs, registerOutboxHandler } = await import('../src/services/resilience.service.js');
const { runDueDailyCloses } = await import('../src/services/dailyClose.service.js');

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

describe('5K Readiness · Bloqueadores al apagar KUOTA_SANDBOX=0', () => {
  test('chargeRecurringSubscription permite planes S/ 0 (Freemium/Promo) incluso en producción sin pasarela de suscripciones', async () => {
    const prevProd = config.isProd;
    const prevSandbox = config.sandboxEnabled;
    const prevUrl = process.env.KUOTA_BILLING_API_URL;
    const prevSecret = process.env.KUOTA_BILLING_SECRET_KEY;
    try {
      (config as any).isProd = true;
      (config as any).sandboxEnabled = false;
      delete process.env.KUOTA_BILLING_API_URL;
      delete process.env.KUOTA_BILLING_SECRET_KEY;

      const freeRes = await chargeRecurringSubscription({
        merchant_id: 'mer_test',
        product_code: 'KUOTA_POS',
        plan_code: 'FREEMIUM',
        billing_cycle: 'MONTHLY',
        amount_cents: 0
      });
      assert.equal(freeRes.status, 'ACTIVE');
      assert.equal(freeRes.provider, 'FREE_PLAN');

      const paidRes = await chargeRecurringSubscription({
        merchant_id: 'mer_test',
        product_code: 'KUOTA_POS',
        plan_code: 'BASIC',
        billing_cycle: 'MONTHLY',
        amount_cents: 8000
      });
      assert.equal(paidRes.status, 'FAILED');
    } finally {
      (config as any).isProd = prevProd;
      (config as any).sandboxEnabled = prevSandbox;
      if (prevUrl !== undefined) process.env.KUOTA_BILLING_API_URL = prevUrl;
      if (prevSecret !== undefined) process.env.KUOTA_BILLING_SECRET_KEY = prevSecret;
    }
  });

  test('verifyBankAccountOwnership permite alta CCI por formato+360Pay en producción por defecto, y bloquea solo en strict_cce', async () => {
    const prevProd = config.isProd;
    const prevSandbox = config.sandboxEnabled;
    const prevUrl = process.env.KUOTA_CCI_VERIFY_URL;
    const prevMode = process.env.KUOTA_CCI_VERIFY_MODE;
    const prevStrict = process.env.KUOTA_REQUIRE_EXTERNAL_CCE;
    try {
      (config as any).isProd = true;
      (config as any).sandboxEnabled = false;
      delete process.env.KUOTA_CCI_VERIFY_URL;
      delete process.env.KUOTA_CCI_VERIFY_MODE;
      delete process.env.KUOTA_REQUIRE_EXTERNAL_CCE;

      const defaultRes = await verifyBankAccountOwnership({
        ruc: '20601234561',
        bank: 'BCP',
        cci: '00219100123456789012'
      });
      assert.equal(defaultRes.verified, true);
      assert.equal(defaultRes.provider, 'FORMAT_AND_360PAY_PENDING');

      process.env.KUOTA_CCI_VERIFY_MODE = 'strict_cce';
      const strictRes = await verifyBankAccountOwnership({
        ruc: '20601234561',
        bank: 'BCP',
        cci: '00219100123456789012'
      });
      assert.equal(strictRes.verified, false);
      assert.equal(strictRes.provider, 'EXTERNAL_CCE');
    } finally {
      (config as any).isProd = prevProd;
      (config as any).sandboxEnabled = prevSandbox;
      if (prevUrl !== undefined) process.env.KUOTA_CCI_VERIFY_URL = prevUrl;
      if (prevMode === undefined) delete process.env.KUOTA_CCI_VERIFY_MODE;
      else process.env.KUOTA_CCI_VERIFY_MODE = prevMode;
      if (prevStrict === undefined) delete process.env.KUOTA_REQUIRE_EXTERNAL_CCE;
      else process.env.KUOTA_REQUIRE_EXTERNAL_CCE = prevStrict;
    }
  });
});

describe('5K Readiness · Postgres Pooler & Serverless Realtime Bus', () => {
  test('resolvePrimaryPostgresUrl prefiere pooler en Vercel y resolveMigrationPostgresUrl usa conexión directa', () => {
    const poolerUrl = 'postgres://user:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true';
    const directUrl = 'postgres://user:pass@db.proj.supabase.co:5432/postgres';

    const envVercel = { VERCEL: '1', DATABASE_URL: poolerUrl, DATABASE_URL_UNPOOLED: directUrl };
    assert.equal(resolvePrimaryPostgresUrl(envVercel), poolerUrl);
    assert.equal(isPoolerActive(envVercel), true);
    assert.equal(resolveMigrationPostgresUrl(envVercel), directUrl);

    const envForceUnpooled = { VERCEL: '1', KUOTA_PG_PREFER_POOLER: '0', DATABASE_URL: poolerUrl, DATABASE_URL_UNPOOLED: directUrl };
    assert.equal(resolvePrimaryPostgresUrl(envForceUnpooled), directUrl);
    assert.equal(isPoolerActive(envForceUnpooled), false);
  });

  test('startRealtimeEventBridge nunca abre pg_listen en Vercel serverless y reporta local_serverless / upstash_redis', async () => {
    const prevVercel = process.env.VERCEL;
    const prevRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevRedisTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    try {
      process.env.VERCEL = '1';
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      await startRealtimeEventBridge();
      assert.equal(getRealtimeBusStatus().mode, 'local_serverless');

      process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'tok_test';
      assert.equal(getRealtimeBusStatus().mode, 'upstash_redis');
    } finally {
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevRedisUrl;
      if (prevRedisTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevRedisTok;
    }
  });
});

describe('5K Readiness · Caché RENIEC L2 en Postgres + Upstash Redis Mock + OSE Multi-Comercio', () => {
  let mockSrv: http.Server;
  let mockBase = '';
  let reniecHits = 0;
  let redisCount = 0;
  let lastOseAuth = '';

  before(async () => {
    mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url?.startsWith('/reniec')) {
          reniecHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              first_name: 'MARIA ELENA',
              first_last_name: 'QUISPE',
              second_last_name: 'RAMOS',
              full_name: 'MARIA ELENA QUISPE RAMOS',
              document_number: '74125896'
            })
          );
          return;
        }
        if (req.url?.startsWith('/redis')) {
          const cmd = JSON.parse(body || '[]');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (cmd[0] === 'PING') {
            res.end(JSON.stringify({ result: 'PONG' }));
          } else {
            redisCount++;
            res.end(JSON.stringify({ result: [redisCount, 59_000] }));
          }
          return;
        }
        if (req.url?.startsWith('/ose-merchant')) {
          lastOseAuth = String(req.headers.authorization || '');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              aceptada_por_sunat: true,
              codigo_hash: 'HASH-MERCHANT-OSE-OK',
              enlace_del_pdf: 'https://ose.example.pe/b001-1.pdf',
              enlace_del_xml: 'https://ose.example.pe/b001-1.xml'
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', () => r()));
    mockBase = `http://127.0.0.1:${(mockSrv.address() as AddressInfo).port}`;
  });

  after(() => {
    mockSrv?.close();
  });

  test('lookupReniecDni persiste en PostgreSQL (reniec_identity_cache) y sobrevive al borrado de caché L1', async () => {
    const prevTok = process.env.KUOTA_RENIEC_API_TOKEN;
    const prevUrl = process.env.KUOTA_RENIEC_API_URL;
    const prevProv = process.env.KUOTA_RENIEC_PROVIDER;
    try {
      clearReniecCache();
      process.env.KUOTA_RENIEC_API_TOKEN = 'tok_deco_test';
      process.env.KUOTA_RENIEC_PROVIDER = 'DECOLECTA';
      process.env.KUOTA_RENIEC_API_URL = `${mockBase}/reniec?numero={dni}`;

      const first = await lookupReniecDni('74125896');
      assert.equal(first.full_name, 'MARIA ELENA QUISPE RAMOS');
      assert.equal(reniecHits, 1);

      // Simular cold start serverless limpiando el Map en memoria: debe servir desde PostgreSQL sin volver a llamar a Decolecta
      clearReniecCache();
      const second = await lookupReniecDni('74125896');
      assert.equal(second.full_name, 'MARIA ELENA QUISPE RAMOS');
      assert.equal(second.cached, true);
      assert.equal(reniecHits, 1);
    } finally {
      if (prevTok === undefined) delete process.env.KUOTA_RENIEC_API_TOKEN;
      else process.env.KUOTA_RENIEC_API_TOKEN = prevTok;
      if (prevUrl === undefined) delete process.env.KUOTA_RENIEC_API_URL;
      else process.env.KUOTA_RENIEC_API_URL = prevUrl;
      if (prevProv === undefined) delete process.env.KUOTA_RENIEC_PROVIDER;
      else process.env.KUOTA_RENIEC_PROVIDER = prevProv;
    }
  });

  test('Upstash Redis REST ejecuta PING y rate limit atómico en 1 round-trip (soporta UPSTASH_* y KV_REST_API_*)', async () => {
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    const prevKvUrl = process.env.KV_REST_API_URL;
    const prevKvTok = process.env.KV_REST_API_TOKEN;
    try {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      process.env.KV_REST_API_URL = `${mockBase}/redis`;
      process.env.KV_REST_API_TOKEN = 'kv_tok';
      const ping = await redisPing();
      assert.equal(ping.configured, true);
      assert.equal(ping.ok, true);

      const hit1 = await redisRateLimitIncrement('login:1.2.3.4', 60_000);
      const hit2 = await redisRateLimitIncrement('login:1.2.3.4', 60_000);
      assert.equal(hit1?.count, 1);
      assert.equal(hit2?.count, 2);
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevTok;
      if (prevKvUrl === undefined) delete process.env.KV_REST_API_URL;
      else process.env.KV_REST_API_URL = prevKvUrl;
      if (prevKvTok === undefined) delete process.env.KV_REST_API_TOKEN;
      else process.env.KV_REST_API_TOKEN = prevKvTok;
    }
  });

  test('emitElectronicBoleta usa credenciales OSE cifradas propias del comercio y bloquea URLs privadas', async () => {
    const encTok = encryptSecret('nubefact_merchant_secret_999');
    const res = await emitElectronicBoleta({
      merchantRuc: '20601234561',
      merchantName: 'Bodega Gamarra SAC',
      series: 'B001',
      correlative: 1,
      concept: 'Polo pima',
      amountCents: 5000,
      issuedAtIso: new Date().toISOString(),
      merchantOse: { apiUrl: `${mockBase}/ose-merchant`, apiTokenEnc: encTok }
    });
    assert.equal(res.provider, 'NUBEFACT_OSE_MERCHANT');
    assert.equal(res.status, 'EMITIDA_SUNAT');
    assert.equal(res.sunat_accepted, true);
    assert.ok(lastOseAuth.includes('nubefact_merchant_secret_999'));

    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.equal(isValidPublicOseUrl('http://127.0.0.1:8080/ose'), false);
      assert.equal(isValidPublicOseUrl('https://169.254.169.254/latest'), false);
      assert.equal(isValidPublicOseUrl('https://api.nubefact.com/api/v1/abc'), true);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

describe('5K Readiness · Outbox paralelo, Cierre diario paginado, Audit Tail y /health/deep', () => {
  test('processPendingOutboxJobs drena lote en paralelo y reporta remaining', async () => {
    let handled = 0;
    registerOutboxHandler('SCALE_5K_TEST_JOB', async () => {
      handled++;
    });
    for (let i = 0; i < 12; i++) {
      await enqueueOutboxJob({
        jobType: 'SCALE_5K_TEST_JOB',
        dedupeKey: `scale5k_job_${i}_${Date.now()}`,
        payload: { idx: i }
      });
    }
    const r = await processPendingOutboxJobs(10, { concurrency: 4, maxDurationMs: 5000 });
    assert.equal(r.completed, 10);
    assert.equal(handled, 10);
    assert.ok(r.remaining >= 2);

    const r2 = await processPendingOutboxJobs(20, { concurrency: 4, maxDurationMs: 5000 });
    assert.ok(r2.completed >= 2);
    assert.equal(r2.remaining, 0);
  });

  test('runDueDailyCloses pagina de forma segura y verifyAuditChainTail valida cola', async () => {
    const closeRes = await runDueDailyCloses({ batchSize: 50, concurrency: 4, maxDurationMs: 5000 });
    assert.equal(typeof closeRes.dispatched, 'number');
    assert.equal(typeof closeRes.remaining, 'number');
    assert.equal(closeRes.timed_out, false);

    const tail = await verifyAuditChainTail(500);
    assert.equal(tail.ok, true);
    assert.equal(typeof tail.total_rows, 'number');
  });

  test('/api/v1/health/deep expone diagnósticos de escala 5K (pooler, rate_limiter, redis, fcm, reniec_db_cache)', async () => {
    const res = await fetch(`${base}/health/deep`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.checks.postgres.pooler, 'boolean');
    assert.equal(body.checks.rate_limiter.backend, 'postgres');
    assert.equal(body.checks.reniec_db_cache.enabled, true);
    assert.equal(typeof body.checks.fcm_push.configured, 'boolean');
  });
});
