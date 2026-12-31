// Pruebas de la política de integridad del APK (APK-067):
//   1. POST /auth/integrity/verify (el que usa el botón Cobrar) respeta el modo de despliegue:
//      en 'warn' permite y deja rastro, en 'enforce' bloquea.
//   2. Allowlist server-side de builds internas: certificado (certificateSha256Digest) + versionCode,
//      definida solo en el servidor, sin abrir la puerta a un APK reempaquetado ni a un equipo rooteado.
//   3. Compras al crédito con la misma política de modo (el bloqueo duro solo existe en 'enforce').
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-integrity-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { db, closeDatabases } = await import('../src/db/database.js');
const { normalizeCertDigest, internalBuildAllowlist, isAllowedInternalBuild, verifyPlayIntegrityToken } = await import(
  '../src/integrations/playIntegrity.js'
);
const { integrityGate } = await import('../src/security/playIntegrity.js');

let base = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;

const DEVICE_ID = 'dev_integrity_test_0001';
const PIN = '739164';
let merchantId = '';
let merchantHeaders: Record<string, string> = {};
let bearerHeaders: Record<string, string> = {};

before(async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${origin}/api/v1`;

  const session = await call('POST', '/onboarding/sessions', {
    role: 'MERCHANT',
    device_id: DEVICE_ID,
    accepted_terms_version: '2026.2',
    accepted_privacy_version: '2026.2'
  });
  const sid = session.body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, {
    doc_type: 'DNI',
    dni: '47891235',
    full_name: 'ROSA MENDOZA VILCA',
    phone: '988112244'
  });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, {
    category: 'TEXTILES',
    seniority_range: '1Y_3Y',
    business_name: 'Bordados Rosa'
  });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-location`, {
    address: 'Jr. Gamarra 640 Puesto 14',
    zone: 'Gamarra',
    district: 'La Victoria',
    lat: -12.065,
    lng: -77.014
  });
  const done = await call('POST', `/onboarding/sessions/${sid}/complete`, {}, { 'X-Device-Id': DEVICE_ID });
  merchantId = done.body.merchant_id;
  await db.run("UPDATE merchant_profiles SET kyc_status = 'APPROVED', identity_level = 2 WHERE id = ?", merchantId);
  const pin = await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN }, { 'X-Device-Id': DEVICE_ID });
  merchantHeaders = {
    'X-Merchant-Id': merchantId,
    'X-Merchant-Token': pin.body.identity_token,
    'X-Device-Id': DEVICE_ID
  };

  // POST /auth/integrity/verify exige sesión corta (Bearer), no solo el token de identidad del dispositivo.
  const pinSession = await call('POST', '/auth/sessions', { pin: PIN, phone: '+51988112244', device_id: DEVICE_ID }, merchantHeaders);
  assert.equal(pinSession.status, 201, `no se pudo abrir la sesión de PIN: ${JSON.stringify(pinSession.body)}`);
  bearerHeaders = { ...merchantHeaders, Authorization: `Bearer ${pinSession.body.access_token}` };
});

after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

/** Aplica variables de entorno y devuelve la función que las restaura. */
function withEnv(vars: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// Certificado de ejemplo: el SHA-256 de una cadena, en los dos formatos que acepta el servidor.
const CERT = crypto.createHash('sha256').update('kuota-certificado-de-prueba').digest();
const CERT_B64URL = CERT.toString('base64url');
const CERT_HEX = (CERT.toString('hex').toUpperCase().match(/.{2}/g) as string[]).join(':');

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA_JSON = JSON.stringify({
  client_email: 'integrity-test@kuota-android-pe.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
});

const realFetch = globalThis.fetch;
function stubGoogle(payload: unknown): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'sa-token', expires_in: 3600 }), { status: 200 });
    }
    if (url.includes('playintegrity.googleapis.com')) {
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    throw new Error(`fetch inesperado en la prueba: ${url}`);
  }) as typeof fetch;
}

function decodedToken(opts: { app?: string; device?: string[]; certs?: string[]; versionCode?: string } = {}) {
  return {
    tokenPayloadExternal: {
      requestDetails: { requestPackageName: 'pe.kuota.app', nonce: 'nonce-de-prueba', timestampMillis: Date.now() },
      appIntegrity: {
        appRecognitionVerdict: opts.app ?? 'PLAY_RECOGNIZED',
        packageName: 'pe.kuota.app',
        certificateSha256Digest: opts.certs ?? [CERT_B64URL],
        versionCode: opts.versionCode ?? '49'
      },
      deviceIntegrity: { deviceRecognitionVerdict: opts.device ?? ['MEETS_DEVICE_INTEGRITY'] }
    }
  };
}

describe('Allowlist de builds internas', () => {
  test('normalizeCertDigest acepta hex con dos puntos y base64url, y rechaza lo que no es SHA-256', () => {
    assert.equal(normalizeCertDigest(CERT_HEX), CERT_B64URL);
    assert.equal(normalizeCertDigest(CERT_HEX.replace(/:/g, '')), CERT_B64URL);
    assert.equal(normalizeCertDigest(CERT_B64URL), CERT_B64URL);
    assert.equal(normalizeCertDigest(`${CERT_B64URL}=`), CERT_B64URL);
    assert.equal(normalizeCertDigest('no-es-un-certificado'), '');
    assert.equal(normalizeCertDigest(''), '');
  });

  test('internalBuildAllowlist lee y normaliza las variables del servidor', () => {
    const restore = withEnv({
      KUOTA_INTERNAL_BUILD_CERTS: `${CERT_HEX}, basura`,
      KUOTA_INTERNAL_BUILD_VERSION_CODES: '49, 50, x'
    });
    try {
      const allowlist = internalBuildAllowlist();
      assert.deepEqual(allowlist.certificates, [CERT_B64URL]);
      assert.deepEqual(allowlist.version_codes, ['49', '50']);
    } finally {
      restore();
    }
  });

  test('sin allowlist configurada ninguna build fuera de Play se acepta', () => {
    const restore = withEnv({ KUOTA_INTERNAL_BUILD_CERTS: undefined, KUOTA_INTERNAL_BUILD_VERSION_CODES: undefined });
    try {
      assert.equal(isAllowedInternalBuild([CERT_B64URL], '49'), false);
    } finally {
      restore();
    }
  });

  test('isAllowedInternalBuild exige certificado de la lista y respeta el filtro de versionCode', () => {
    const allowlist = { certificates: [CERT_B64URL], version_codes: [] };
    assert.equal(isAllowedInternalBuild([CERT_B64URL], '49', allowlist), true);
    assert.equal(isAllowedInternalBuild([CERT_HEX], '49', allowlist), true);
    const otro = crypto.createHash('sha256').update('otro-certificado').digest('base64url');
    assert.equal(isAllowedInternalBuild([otro], '49', allowlist), false);
    assert.equal(isAllowedInternalBuild([], '49', allowlist), false);
    assert.equal(isAllowedInternalBuild(undefined, '49', allowlist), false);

    const porVersion = { certificates: [CERT_B64URL], version_codes: ['49'] };
    assert.equal(isAllowedInternalBuild([CERT_B64URL], '49', porVersion), true);
    assert.equal(isAllowedInternalBuild([CERT_B64URL], '50', porVersion), false);
    assert.equal(isAllowedInternalBuild([CERT_B64URL], undefined, porVersion), false);
  });
});

describe('integrityGate: el modo de despliegue decide si bloquea', () => {
  test('enforce bloquea cualquier veredicto que no sea PASS', () => {
    assert.deepEqual(integrityGate('PASS', 'enforce').block, false);
    const block = integrityGate('BLOCK', 'enforce');
    assert.equal(block.block, true);
    assert.equal(block.degraded, false);
    assert.equal(block.reason, 'INTEGRITY_BLOCKED');
    assert.equal(integrityGate('WARN', 'enforce').block, true);
  });

  test('warn y off permiten y marcan la operación como degradada', () => {
    for (const mode of ['warn', 'off'] as const) {
      const decision = integrityGate('BLOCK', mode);
      assert.equal(decision.block, false, `modo ${mode} no debe bloquear`);
      assert.equal(decision.degraded, true);
      assert.equal(decision.mode, mode);
    }
    assert.equal(integrityGate('PASS', 'warn').degraded, false);
  });
});

describe('verifyPlayIntegrityToken con allowlist de builds internas', () => {
  test('root detectado bloquea siempre, incluso con allowlist', async () => {
    const restore = withEnv({ KUOTA_INTERNAL_BUILD_CERTS: CERT_B64URL });
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: true, emulator: false });
      assert.equal(res.verdict, 'BLOCK');
      assert.equal(res.reason, 'ROOTED_DEVICE');
    } finally {
      restore();
    }
  });

  test('en producción con SA configurada, un token ausente bloquea', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON,
      KUOTA_PLAY_INTEGRITY_STRICT: undefined
    });
    try {
      const res = await verifyPlayIntegrityToken({ token: undefined, rooted: false, emulator: false });
      assert.equal(res.verdict, 'BLOCK');
      assert.equal(res.reason, 'INTEGRITY_TOKEN_MISSING');
    } finally {
      restore();
    }
  });

  test('una build reconocida por Play pasa', async () => {
    const restore = withEnv({ NODE_ENV: 'production', GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON });
    stubGoogle(decodedToken());
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: false, emulator: false });
      assert.equal(res.verdict, 'PASS');
      assert.equal(res.internal_build, false);
    } finally {
      restore();
      globalThis.fetch = realFetch;
    }
  });

  test('APK fuera de Play con el certificado en la allowlist pasa marcado como build interna', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON,
      KUOTA_INTERNAL_BUILD_CERTS: CERT_HEX,
      KUOTA_INTERNAL_BUILD_VERSION_CODES: undefined
    });
    stubGoogle(decodedToken({ app: 'UNRECOGNIZED_VERSION' }));
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: false, emulator: false });
      assert.equal(res.verdict, 'PASS');
      assert.equal(res.internal_build, true);
      assert.equal(res.reason, 'INTERNAL_BUILD_ALLOWLIST');
      assert.deepEqual(res.certificate_digests, [CERT_B64URL]);
      assert.equal(res.version_code, '49');
    } finally {
      restore();
      globalThis.fetch = realFetch;
    }
  });

  test('APK fuera de Play con certificado desconocido sigue bloqueado', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON,
      KUOTA_INTERNAL_BUILD_CERTS: CERT_B64URL
    });
    stubGoogle(decodedToken({ app: 'UNRECOGNIZED_VERSION', certs: ['otro-certificado-distinto'] }));
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: false, emulator: false });
      assert.equal(res.verdict, 'BLOCK');
      assert.equal(res.internal_build, false);
    } finally {
      restore();
      globalThis.fetch = realFetch;
    }
  });

  test('la allowlist no exime del veredicto de dispositivo: emulador o root siguen bloqueados', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON,
      KUOTA_INTERNAL_BUILD_CERTS: CERT_B64URL
    });
    stubGoogle(decodedToken({ app: 'UNRECOGNIZED_VERSION', device: [] }));
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: false, emulator: false });
      assert.equal(res.verdict, 'BLOCK');
      assert.equal(res.internal_build, false);
    } finally {
      restore();
      globalThis.fetch = realFetch;
    }
  });

  test('el filtro de versionCode evita que la allowlist sirva para otra build', async () => {
    const restore = withEnv({
      NODE_ENV: 'production',
      GOOGLE_PLAY_INTEGRITY_SA_JSON: SA_JSON,
      KUOTA_INTERNAL_BUILD_CERTS: CERT_B64URL,
      KUOTA_INTERNAL_BUILD_VERSION_CODES: '99'
    });
    stubGoogle(decodedToken({ app: 'UNRECOGNIZED_VERSION', versionCode: '49' }));
    try {
      const res = await verifyPlayIntegrityToken({ token: 'token', rooted: false, emulator: false });
      assert.equal(res.verdict, 'BLOCK');
      assert.equal(res.internal_build, false);
    } finally {
      restore();
      globalThis.fetch = realFetch;
    }
  });
});

describe('POST /auth/integrity/verify respeta el modo de despliegue', () => {
  test('en enforce un veredicto BLOCK bloquea los cobros POS', async () => {
    const restore = withEnv({ KUOTA_PLAY_INTEGRITY_MODE: 'enforce', KUOTA_PLAY_INTEGRITY_STRICT: undefined });
    try {
      const res = await call('POST', '/auth/integrity/verify', { rooted: true, emulator: false }, bearerHeaders);
      assert.equal(res.status, 200);
      assert.equal(res.body.verdict, 'BLOCK');
      assert.equal(res.body.rollout_mode, 'enforce');
      assert.equal(res.body.allow_pos_charges, false);
      assert.match(res.body.message, /entorno no seguro/);
    } finally {
      restore();
    }
  });

  test('en warn el mismo veredicto permite cobrar y avisa', async () => {
    const restore = withEnv({ KUOTA_PLAY_INTEGRITY_MODE: 'warn', KUOTA_PLAY_INTEGRITY_STRICT: undefined });
    try {
      const res = await call('POST', '/auth/integrity/verify', { rooted: true, emulator: false }, bearerHeaders);
      assert.equal(res.status, 200);
      assert.equal(res.body.verdict, 'BLOCK');
      assert.equal(res.body.rollout_mode, 'warn');
      assert.equal(res.body.allow_pos_charges, true);
      assert.match(res.body.message, /modo aviso/);
    } finally {
      restore();
    }
  });

  test('sin modo configurado y sin SA, un equipo limpio pasa', async () => {
    const restore = withEnv({
      KUOTA_PLAY_INTEGRITY_MODE: undefined,
      KUOTA_PLAY_INTEGRITY_STRICT: undefined,
      GOOGLE_PLAY_INTEGRITY_SA_JSON: undefined
    });
    try {
      const res = await call('POST', '/auth/integrity/verify', { rooted: false, emulator: false }, bearerHeaders);
      assert.equal(res.status, 200);
      assert.equal(res.body.verdict, 'PASS');
      assert.equal(res.body.allow_pos_charges, true);
      assert.equal(res.body.internal_build, false);
    } finally {
      restore();
    }
  });
});

describe('Compras al crédito usan la misma política de integridad', () => {
  test('la compuerta de integridad no bloquea en modo warn y el pedido sigue al proveedor', async () => {
    const restore = withEnv({ KUOTA_PLAY_INTEGRITY_MODE: 'warn' });
    try {
      const res = await call(
        'POST',
        '/credit/purchases',
        {
          provider_id: 'proveedor-inexistente',
          total_cents: 10000,
          installments: 3,
          pin: PIN,
          idempotency_key: 'idem-integrity-warn-1'
        },
        merchantHeaders
      );
      assert.notEqual(res.body?.error?.code, 'INTEGRITY_FAILED');
      assert.equal(res.status, 422);
      assert.equal(res.body.error.code, 'PROVIDER_INVALID');
    } finally {
      restore();
    }
  });
});
