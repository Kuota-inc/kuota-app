// Pruebas de integración PGlite para verificación facial KYC (DeepFace segunda opinión).
// Verifica todos los criterios de la sección 15:
//   - Política de tres bandas (MATCH / GRAY_ZONE / NO_MATCH)
//   - Modo shadow registra evidencia sin alterar ninguna decisión de Didit
//   - Modo enforce escala Didit APPROVED + DeepFace NO_MATCH -> IN_REVIEW (FACE_MISMATCH_SECOND_OPINION)
//   - Guarda P0-09: nunca degrada un KYC ya APPROVED
//   - FACE_UNAVAILABLE / caída del servicio nunca bloquea el KYC de Didit
//   - Topes por comercio devuelven 429 (FACE_MERCHANT_CAP_EXCEEDED)
//   - Seguridad del canal: sin firma HMAC -> 401; timestamp viejo -> 401; request_id con distinto payload -> 409
//   - Cero imágenes guardadas en face_verifications, kyc_requests ni audit_log
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-facematch-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.DIDIT_API_KEY = 'sk_test_fm';
process.env.DIDIT_WORKFLOW_ID = 'wf-fm-test';
process.env.DIDIT_WEBHOOK_SECRET = 'didit-secret-facematch-tests';
process.env.FACE_VISION_HMAC_SECRET = 'face-vision-test-secret-32chars-minimum!';
process.env.FACE_MATCH_ENABLED = '1';
process.env.FACE_MATCH_MODE = 'shadow';
process.env.FACE_AUTO_THRESHOLD = '0.30';
process.env.FACE_REJECT_THRESHOLD = '0.45';
process.env.FACE_PER_MERCHANT_DAILY_CAP = '3';
process.env.FACE_GLOBAL_DAILY_CAP = '50';

// PNG 1x1 sintético válido (> 32 bytes) en base64 — cero fotos reales.
const SYNTH_PNG_B64 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAH0lEQVR42mP8z8BQz0AEYBxVSF+FAP////9gYGBgAADs6AP/kP+6YQAAAABJRU5ErkJggg==',
  'base64'
).toString('base64');
const SYNTH_PNG_ALT_B64 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHklEQVR42mNgGAWjYBSMglEwCkbBSAMAAQAA//8DAAABAAACd6wEAAAAAElFTkSuQmCC',
  'base64'
).toString('base64');

const diditSessions: { id: string; vendor_data: string }[] = [];
const diditMock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/v3/session/') {
      const b = JSON.parse(raw || '{}');
      const id = crypto.randomUUID();
      diditSessions.push({ id, vendor_data: b.vendor_data });
      return res.writeHead(201).end(JSON.stringify({ session_id: id, url: `https://verify.example/${id}`, status: 'Not Started' }));
    }
    res.writeHead(404).end('{}');
  });
});
await new Promise<void>((r) => diditMock.listen(0, '127.0.0.1', () => r()));
process.env.DIDIT_BASE_URL = `http://127.0.0.1:${(diditMock.address() as AddressInfo).port}`;

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createFaceVisionMockServer } = await import('../tools/face-vision-mock.js');
const { extractDiditEvalRow, formatDiditEvalCsv } = await import('../tools/export-didit-eval-csv.js');
const { createApp } = await import('../src/app.js');
const { db, paymentsDb, closeDatabases } = await import('../src/db/database.js');
const { secrets } = await import('../src/security/config.js');
const { classifyFacePolicy, evaluateFaceMatch, pruneOldFaceUsageLog } = await import('../src/services/faceMatch.service.js');
const { runMaintenanceCycle } = await import('../src/services/maintenance.service.js');
const { applyDecision, startVerification } = await import('../src/services/kyc.service.js');
const { signFaceVisionPayload } = await import('../src/integrations/faceVision.js');

let nextMockDecision: { decision: string; distance: number | null; status?: number } | null = null;
const faceMock = createFaceVisionMockServer({
  secret: process.env.FACE_VISION_HMAC_SECRET!,
  override: (_reqId, body) => {
    if (!nextMockDecision) return null;
    const cur = nextMockDecision;
    nextMockDecision = null;
    if (cur.status && cur.status >= 400) {
      return { status: cur.status, body: { error: { code: 'SIMULATED_ERROR', message: 'Error simulado' } } };
    }
    return {
      status: 200,
      body: {
        decision: cur.decision,
        distance: cur.distance,
        threshold_auto: 0.30,
        threshold_reject: 0.45,
        model: body.model || 'Facenet512',
        detector: body.detector || 'yunet',
        metric: 'cosine',
        service_version: '1.0.0-mock',
        anti_spoof: { document_is_real: true, selfie_is_real: true, score: 0.9 },
        faces: { document: { x: 10, y: 10, w: 60, h: 60 }, selfie: { x: 20, y: 20, w: 80, h: 80 } },
        elapsed_ms: 42
      }
    };
  }
});
await new Promise<void>((r) => faceMock.listen(0, '127.0.0.1', () => r()));
const faceMockUrl = `http://127.0.0.1:${(faceMock.address() as AddressInfo).port}`;
process.env.FACE_VISION_URL = faceMockUrl;

let base = '';
let server: http.Server;
before(async () => {
  const app = await createApp();
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(async () => {
  server?.close();
  faceMock.close();
  diditMock.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
}

async function createKycSession(dni: string, phone: string) {
  const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: 'dev_fm', accepted_terms_version: '2026.3', accepted_privacy_version: '2026.3' });
  const sid = s.body.session_id as string;
  const r = await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, {
    account_type: 'PERSONAL',
    doc_type: 'DNI',
    dni,
    full_name: 'MARIA LOPEZ QUISPE',
    phone,
    whatsapp_opt_in: true
  });
  const publicId = r.body.request_id as string;
  await startVerification(publicId);
  const kyc = (await db.get<{ id: string; provider_session_id: string }>('SELECT id, provider_session_id FROM kyc_requests WHERE public_id = ?', publicId))!;
  return { sessionId: sid, publicId, kycId: kyc.id, providerSessionId: kyc.provider_session_id };
}

const diditApproved = (dni: string) => ({
  status: 'Approved',
  id_verifications: [{ status: 'Approved', document_type: 'Identity Card', personal_number: dni, document_number: dni }],
  liveness_checks: [{ status: 'Approved', score: 0.96 }],
  face_matches: [{ status: 'Approved', score: 0.94 }]
});

describe('Verificación facial KYC (DeepFace segunda opinión)', () => {
  test('política de tres bandas separa distancia de decisión y firma HMAC coincide con Python/Rust', () => {
    assert.equal(classifyFacePolicy('MATCH', 0.22, 0.30, 0.45), 'MATCH');
    assert.equal(classifyFacePolicy('MATCH', 0.37, 0.30, 0.45), 'GRAY_ZONE');
    assert.equal(classifyFacePolicy('MATCH', 0.52, 0.30, 0.45), 'NO_MATCH');
    assert.equal(classifyFacePolicy('NO_FACE', null, 0.30, 0.45), 'NO_FACE');
    assert.equal(classifyFacePolicy('MULTIPLE_FACES', null, 0.30, 0.45), 'MULTIPLE_FACES');
    assert.equal(classifyFacePolicy('INCONCLUSIVE', null, 0.30, 0.45), 'INCONCLUSIVE');

    // Vector exacto interoperable Python <-> Rust <-> Node:
    const expectedHmac = crypto
      .createHmac('sha256', 'test-secret-key')
      .update('1700000000.{"a":1,"b":"hello"}', 'utf8')
      .digest('hex');
    assert.equal(signFaceVisionPayload('test-secret-key', 1700000000, { b: 'hello', a: 1 }), expectedHmac);
  });

  test('seguridad del canal del mock: sin firma 401, timestamp viejo 401, request_id con distinto payload 409', async () => {
    const body = {
      request_id: 'req_contract_sec_01',
      reference: 'DNI_CARD',
      document_image: SYNTH_PNG_B64,
      selfie_image: SYNTH_PNG_B64
    };
    // Sin firma -> 401
    const rNoSig = await fetch(`${faceMockUrl}/v1/face/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(rNoSig.status, 401);

    // Timestamp viejo (> 300s) -> 401
    const oldTs = Math.floor(Date.now() / 1000) - 400;
    const rOld = await fetch(`${faceMockUrl}/v1/face/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Timestamp': String(oldTs),
        'X-Signature-V2': signFaceVisionPayload(process.env.FACE_VISION_HMAC_SECRET!, oldTs, body)
      },
      body: JSON.stringify(body)
    });
    assert.equal(rOld.status, 401);

    // Válida -> 200; mismo request_id + mismo payload -> 200 replay; distinto payload -> 409
    const nowTs = Math.floor(Date.now() / 1000);
    const sig = signFaceVisionPayload(process.env.FACE_VISION_HMAC_SECRET!, nowTs, body);
    const rOk = await fetch(`${faceMockUrl}/v1/face/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timestamp': String(nowTs), 'X-Signature-V2': sig },
      body: JSON.stringify(body)
    });
    assert.equal(rOk.status, 200);
    const rReplay = await fetch(`${faceMockUrl}/v1/face/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timestamp': String(nowTs), 'X-Signature-V2': sig },
      body: JSON.stringify(body)
    });
    assert.equal(rReplay.status, 200);
    assert.equal(rReplay.headers.get('idempotent-replayed'), 'true');

    const conflictBody = { ...body, selfie_image: SYNTH_PNG_ALT_B64 };
    const rConflict = await fetch(`${faceMockUrl}/v1/face/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Timestamp': String(nowTs),
        'X-Signature-V2': signFaceVisionPayload(process.env.FACE_VISION_HMAC_SECRET!, nowTs, conflictBody)
      },
      body: JSON.stringify(conflictBody)
    });
    assert.equal(rConflict.status, 409);
  });

  test('modo shadow guarda evidencia pero NO altera decisión de Didit aunque DeepFace dé NO_MATCH', async () => {
    process.env.FACE_MATCH_MODE = 'shadow';
    const ctx = await createKycSession('43111222', '944111222');
    nextMockDecision = { decision: 'NO_MATCH', distance: 0.64 };
    const fv = await evaluateFaceMatch({
      sessionId: ctx.sessionId,
      kycRequestId: ctx.kycId,
      merchantKey: 'mer_shadow_1',
      documentImageBase64: SYNTH_PNG_B64,
      selfieImageBase64: SYNTH_PNG_B64
    });
    assert.equal(fv?.decision, 'NO_MATCH');
    assert.equal(fv?.mode, 'shadow');

    const applied = await applyDecision(ctx.providerSessionId, 'Approved', diditApproved('43111222'));
    assert.equal(applied?.outcome, 'APPROVED');

    const row = await db.get<{ decision_summary_json: string }>('SELECT decision_summary_json FROM kyc_requests WHERE id = ?', ctx.kycId);
    const summary = JSON.parse(row!.decision_summary_json);
    assert.equal(summary.face_second_opinion.decision, 'NO_MATCH');
    assert.equal(summary.face_match.status, 'Approved');
    assert.ok(!row!.decision_summary_json.includes(SYNTH_PNG_B64), 'Jamás se debe guardar base64 de imagen');
  });

  test('modo enforce mueve Didit APPROVED + DeepFace NO_MATCH a IN_REVIEW con FACE_MISMATCH_SECOND_OPINION', async () => {
    process.env.FACE_MATCH_MODE = 'enforce';
    const ctx = await createKycSession('43222333', '944222333');
    nextMockDecision = { decision: 'NO_MATCH', distance: 0.68 };
    const fv = await evaluateFaceMatch({
      sessionId: ctx.sessionId,
      kycRequestId: ctx.kycId,
      merchantKey: 'mer_enforce_1',
      documentImageBase64: SYNTH_PNG_B64,
      selfieImageBase64: SYNTH_PNG_B64
    });
    assert.equal(fv?.decision, 'NO_MATCH');

    const applied = await applyDecision(ctx.providerSessionId, 'Approved', diditApproved('43222333'));
    assert.equal(applied?.outcome, 'IN_REVIEW');
    assert.equal(applied?.reason, 'FACE_MISMATCH_SECOND_OPINION');
  });

  test('FACE_UNAVAILABLE por caída 500 del servicio NO bloquea la aprobación de Didit', async () => {
    process.env.FACE_MATCH_MODE = 'enforce';
    const ctx = await createKycSession('43333444', '944333444');
    // Fallo 500 en ambos intentos (1 reintento máx.)
    process.env.FACE_VISION_URL = 'http://127.0.0.1:1';
    const fv = await evaluateFaceMatch({
      sessionId: ctx.sessionId,
      kycRequestId: ctx.kycId,
      merchantKey: 'mer_unavail_1',
      documentImageBase64: SYNTH_PNG_B64,
      selfieImageBase64: SYNTH_PNG_B64
    });
    process.env.FACE_VISION_URL = faceMockUrl;

    assert.equal(fv?.decision, 'FACE_UNAVAILABLE');
    const applied = await applyDecision(ctx.providerSessionId, 'Approved', diditApproved('43333444'));
    assert.equal(applied?.outcome, 'APPROVED');
  });

  test('topes por comercio devuelven 429 y ninguna imagen aparece en BD ni bitácora', async () => {
    process.env.FACE_MATCH_MODE = 'shadow';
    const key = 'mer_cap_test_1';
    for (let i = 0; i < 3; i++) {
      await evaluateFaceMatch({
        merchantKey: key,
        documentImageBase64: SYNTH_PNG_B64,
        selfieImageBase64: SYNTH_PNG_B64
      });
    }
    await assert.rejects(
      () =>
        evaluateFaceMatch({
          merchantKey: key,
          documentImageBase64: SYNTH_PNG_B64,
          selfieImageBase64: SYNTH_PNG_B64
        }),
      (err: any) => err?.status === 429 && err?.code === 'FACE_MERCHANT_CAP_EXCEEDED'
    );

    const fvRows = await db.all<Record<string, any>>('SELECT * FROM face_verifications');
    for (const r of fvRows) {
      const serialized = JSON.stringify(r);
      assert.ok(!serialized.includes(SYNTH_PNG_B64), 'No debe persistirse imagen en face_verifications');
    }
    const auditRows = await paymentsDb.all<{ details_json: string | null }>(
      "SELECT details_json FROM audit_log WHERE action LIKE 'FACE_MATCH_%'"
    );
    assert.ok(auditRows.length > 0);
    for (const a of auditRows) {
      assert.ok(!(a.details_json || '').includes(SYNTH_PNG_B64), 'No debe persistirse imagen en audit_log');
    }
  });

  test('consentimiento biométrico expreso (Ley 29733), respuesta sin scores numéricos y revocatoria ARCO', async () => {
    process.env.FACE_MATCH_ENABLED = '1';
    process.env.FACE_MATCH_MODE = 'shadow';
    const deviceId = 'dev_fm_consent_01';
    const s = await call('POST', '/onboarding/sessions', {
      role: 'MERCHANT',
      device_id: deviceId,
      accepted_terms_version: '2026.3',
      accepted_privacy_version: '2026.3'
    });
    const sid = s.body.session_id as string;
    await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, {
      account_type: 'PERSONAL',
      doc_type: 'DNI',
      dni: '43555666',
      full_name: 'ROSA QUISPE HUAMAN',
      phone: '944555666',
      whatsapp_opt_in: true
    });
    await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, {
      category: 'FOOD',
      seniority_range: 'CONSOLIDATED',
      business_name: 'Bodega Rosa Biometría'
    });
    await call('PUT', `/onboarding/sessions/${sid}/products`, {
      products: [{ name: 'Arroz', price_cents: 450, is_frequent: true }]
    });
    const done = await call('POST', `/onboarding/sessions/${sid}/complete`, {
      business_name: 'Bodega Rosa Biometría',
      phone: '944555666'
    });
    assert.equal(done.status, 201);
    const merchantId = done.body.merchant_id as string;
    assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: '739164' })).status, 200);
    const login = await call('POST', '/auth/sessions', { pin: '739164', phone: '+51944555666', device_id: deviceId });
    assert.equal(login.status, 201);
    const authHeaders = {
      'X-Merchant-Id': merchantId,
      'X-Merchant-Token': String(login.body.identity_token),
      'X-Device-Id': deviceId
    };

    // Sin consentimiento biométrico expreso -> 422 BIOMETRIC_CONSENT_REQUIRED
    const noConsent = await call(
      'POST',
      '/merchants/me/kyc/documents',
      { dni_front: SYNTH_PNG_B64, selfie: SYNTH_PNG_B64 },
      authHeaders
    );
    assert.equal(noConsent.status, 422);
    assert.equal(noConsent.body.error?.code, 'BIOMETRIC_CONSENT_REQUIRED');

    // Con consentimiento expreso -> 201, nunca filtra distance ni scores al cliente
    nextMockDecision = { decision: 'GRAY_ZONE', distance: 0.36 };
    const withConsent = await call(
      'POST',
      '/merchants/me/kyc/documents',
      {
        dni_front: SYNTH_PNG_B64,
        selfie: SYNTH_PNG_B64,
        biometric_face_consent: true,
        biometric_consent_version: '2026.3'
      },
      authHeaders
    );
    assert.equal(withConsent.status, 201);
    const clientJson = JSON.stringify(withConsent.body);
    assert.ok(!clientJson.includes('0.36'), 'Jamás se muestra distancia biométrica al usuario');
    assert.ok(!clientJson.includes(SYNTH_PNG_B64), 'Jamás se devuelve la imagen al usuario');

    // Revocatoria ARCO directa (Ley 29733 art. 13.6) sin borrar cuenta
    const revoked = await call('DELETE', '/merchants/me/biometric-consent', undefined, authHeaders);
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.revoked, true);
    assert.ok(Number(revoked.body.revoked_count) >= 1);

    const consentRow = await db.get<{ biometric_revoked_at: string | null }>(
      "SELECT biometric_revoked_at FROM legal_consents WHERE actor_id = ? AND biometric_face_accepted = TRUE ORDER BY created_at DESC LIMIT 1",
      merchantId
    );
    assert.ok(consentRow?.biometric_revoked_at, 'Debe persistir biometric_revoked_at tras revocatoria ARCO');
  });

  test('métricas semanales de deriva, revisión Ops etiquetada sin degradar APPROVED y purga de retención', async () => {
    const adminHeaders = { Authorization: `Bearer ${secrets.adminToken}`, 'X-Admin-Actor': 'ops_qa_01' };

    // Sin token admin -> 401
    const unauth = await call('GET', '/internal/kyc/face-metrics');
    assert.equal(unauth.status, 401);

    // Con token admin -> métricas agregadas sin PII ni imágenes
    const metricsRes = await call('GET', '/internal/kyc/face-metrics?days=7', undefined, adminHeaders);
    assert.equal(metricsRes.status, 200);
    assert.ok(Number(metricsRes.body.total) >= 3);
    assert.equal(metricsRes.body.shadow_gate_100_reached, false);
    assert.ok(typeof metricsRes.body.by_decision === 'object');
    assert.ok(!JSON.stringify(metricsRes.body).includes(SYNTH_PNG_B64));

    // Crear un caso IN_REVIEW en modo enforce y resolverlo con etiqueta obligatoria
    process.env.FACE_MATCH_MODE = 'enforce';
    const ctx = await createKycSession('43666777', '944666777');
    nextMockDecision = { decision: 'NO_MATCH', distance: 0.71 };
    await evaluateFaceMatch({
      sessionId: ctx.sessionId,
      kycRequestId: ctx.kycId,
      merchantKey: 'mer_ops_review_1',
      documentImageBase64: SYNTH_PNG_B64,
      selfieImageBase64: SYNTH_PNG_B64
    });
    const applied = await applyDecision(ctx.providerSessionId, 'Approved', diditApproved('43666777'));
    assert.equal(applied?.outcome, 'IN_REVIEW');

    // Etiqueta faltante o inválida -> 422
    const badLabel = await call(
      'POST',
      `/internal/kyc/${ctx.publicId}/review`,
      { decision: 'approve', label: 'INVALID' },
      adminHeaders
    );
    assert.equal(badLabel.status, 422);

    // Resolución válida con etiqueta GENUINE -> 200 APPROVED + guarda ops_label
    const okReview = await call(
      'POST',
      `/internal/kyc/${ctx.publicId}/review`,
      { decision: 'approve', label: 'GENUINE' },
      adminHeaders
    );
    assert.equal(okReview.status, 200);
    assert.equal(okReview.body.status, 'APPROVED');
    assert.equal(okReview.body.label, 'GENUINE');

    const fvRow = await db.get<{ ops_label: string | null; ops_reviewed_by: string | null }>(
      'SELECT ops_label, ops_reviewed_by FROM face_verifications WHERE kyc_request_id = ? ORDER BY created_at DESC LIMIT 1',
      ctx.kycId
    );
    assert.equal(fvRow?.ops_label, 'GENUINE');
    assert.equal(fvRow?.ops_reviewed_by, 'ops_qa_01');

    // Guardia P0-09: intentar degradar un KYC ya APPROVED -> 409 KYC_ALREADY_APPROVED
    const downgrade = await call(
      'POST',
      `/internal/kyc/${ctx.publicId}/review`,
      { decision: 'reject', label: 'IMPOSTOR' },
      adminHeaders
    );
    assert.equal(downgrade.status, 409);
    assert.equal(downgrade.body.error?.code, 'KYC_ALREADY_APPROVED');

    // Job de retención automática purga filas antiguas de face_usage_log
    await db.run(
      "INSERT INTO face_usage_log (id, merchant_key, created_at) VALUES (?, ?, '2020-01-01T00:00:00.000Z')",
      'ful_old_retention_test',
      'mer_old'
    );
    const pruned = await pruneOldFaceUsageLog(30);
    assert.ok(pruned.deleted >= 1);
    const maint = await runMaintenanceCycle({ executionId: 'test_face_retention' });
    assert.equal(maint.jobs.face_usage_prune.ok, true);
  });

  test('export-didit-eval-csv anonimiza puntajes Didit para Fase 2 sin PII ni fórmulas peligrosas', () => {
    const row = extractDiditEvalRow({
      public_id: 'kyc_pub_001',
      decision_status: 'Approved',
      decision_summary_json: JSON.stringify({
        face_match: { status: 'Approved', score: 0.9412345 },
        liveness: { status: 'Approved', score: 0.98 },
        face_second_opinion: { decision: 'MATCH', distance: 0.2451 },
        document: { personal_number: '43111222', full_name: 'NO DEBE EXPORTARSE' }
      }),
      ops_label: '=CMD|hack',
      created_at: '2026-12-30T00:00:00.000Z'
    });
    const csv = formatDiditEvalCsv([row]);
    assert.ok(csv.includes('kyc_pub_001'));
    assert.ok(csv.includes('0.941234'));
    assert.ok(csv.includes("'=CMD|hack"), 'Debe neutralizar prefijos de fórmula en CSV');
    assert.ok(!csv.includes('43111222'), 'Jamás debe exportar DNI');
    assert.ok(!csv.includes('NO DEBE EXPORTARSE'), 'Jamás debe exportar nombres');
  });
});
