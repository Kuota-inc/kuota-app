// Plataforma sobre Postgres: migraciones, aislamiento entre el núcleo y la zona
// de dinero (roles con privilegio mínimo) y pruebas de humo de los flujos del núcleo.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-plat-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { db, closeDatabases } = await import('../src/db/database.js');
const { migrate } = await import('../src/db/migrate.js');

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

/** Ejecuta `sql` con un rol de grupo, dentro de una transacción que lo revierte todo. */
async function asRole(role: string, sql: string, ...params: unknown[]) {
  return db.tx(async () => {
    await db.exec(`SET LOCAL ROLE ${role}`);
    const rows = await db.all(sql, ...params);
    throw Object.assign(new Error('rollback'), { rows });
  }).catch((e: any) => {
    if (e.message === 'rollback') return e.rows;
    throw e;
  });
}

describe('Migraciones', () => {
  test('están registradas y volver a correrlas no hace nada', async () => {
    const before = await db.all<{ version: string }>('SELECT version FROM public.schema_migrations ORDER BY version');
    assert.deepEqual(
      before.map((r) => r.version),
      [
        '0001_core.sql',
        '0002_payments.sql',
        '0003_roles.sql',
        '0004_pay360_coupons.sql',
        '0005_kyc_didit.sql',
        '0006_provider_settlement.sql',
        '0007_openpay.sql',
        '0008_scoring_level1.sql',
        '0009_provider_access.sql',
        '0010_identity_token.sql',
        '0011_complaints.sql',
        '0012_provider_login.sql',
        '0013_plans.sql',
        '0014_profiles.sql',
        '0015_ruc_review.sql',
        '0016_identity_doc_type.sql',
        '0017_provider_rep_doc_type.sql',
        '0018_remove_demo_promotions.sql',
        '0019_merchant_avatars.sql',
        '0020_provider_avatars.sql',
        '0021_provider_qr_code.sql',
        '0022_refresh_tokens.sql',
        '0023_purchase_idempotency.sql',
        '0024_purchase_tea.sql',
        '0025_didit_session_log.sql',
        '0026_provider_token_expiry.sql',
        '0027_biometric_keys.sql',
        '0028_audit_hmac.sql',
        '0029_rate_limit_shared.sql',
        '0030_link_settlement.sql',
        '0031_security_p1.sql',
        '0032_v2_commerce_agent_buyer.sql',
        '0033_v2_1_pos_pro_ops.sql',
        '0034_v2_2_integrations_ops.sql',
        '0035_v2_3_security_hardening.sql',
        '0036_v3_agentic_bnpl_cashback_network.sql',
        '0037_v3_1_meta_whatsapp_yape_biometrics.sql',
        '0038_v3_2_agentic_commerce_actprd.sql',
        '0039_v3_4_openwa_gateway.sql',
        '0040_v3_5_ai_agent_and_avatars.sql',
        '0041_v3_6_push_tokens_and_daily_close.sql',
        '0042_v3_8_cashier_live_and_indexes.sql',
        '0043_v3_9_fiado_and_expenses.sql',
        '0044_v4_0_goals_and_barcodes.sql',
        '0045_v4_7_server_error_events.sql',
        '0046_v4_7_role_grants_hardening.sql',
        '0047_v4_7_didit_session_log_grant.sql',
        '0048_v4_8_p0_scale_and_cashback.sql',
        '0049_v4_9_desktop_store_studio.sql',
        '0050_v5_0_agentic_protocol_ap2.sql',
        '0051_v5_1_resilience_outbox_and_merchant_mcp.sql',
        '0052_v5_2_mcp_oauth21.sql',
        '0053_v5_3_product_media_and_mcp_audit.sql',
        '0054_v5_4_semantic_search_and_reconciliation.sql',
        '0055_v5_5_voucher_vision_ocr.sql',
        '0056_v5_6_object_storage_media.sql',
        '0057_v5_8_pricing_and_pos_points.sql',
        '0058_v5_8_kuota_cx_calling.sql',
        '0059_v5_8_cx_enterprise_livekit.sql',
        '0060_v5_9_agentic_buyer_guardrails.sql',
        '0061_v5_18_legal_consents_rnpdp.sql',
        '0062_v5_19_product_knowledge_graph.sql',
        '0063_v5_21_mcp_buyer_oauth.sql',
        '0064_v5_22_scale_5k_readiness.sql',
        '0065_v5_25_expense_tags_note.sql',
        '0066_face_match.sql',
        '0068_v5_25_kyc_hardening_and_biometric_consent.sql',
        '0069_v5_25_kyc_face_evaluations.sql',
        '0070_otp_send_log.sql',
        '0071_identity_level.sql',
        '0072_usage_counters.sql',
        '0073_receipts_internal_flag.sql'
      ]
    );
    await migrate(db);
    const again = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM public.schema_migrations');
    assert.equal(again!.n, 72);
  });

  test('las tablas de dinero viven en el esquema payments', async () => {
    const rows = await db.all<{ table_schema: string }>(
      "SELECT table_schema FROM information_schema.tables WHERE table_name IN ('payment_links', 'ledger_entries', 'audit_log')"
    );
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.table_schema === 'payments'));
  });
});

describe('Aislamiento del módulo de pagos (roles)', () => {
  test('el núcleo no puede leer ni escribir en la zona de dinero', async () => {
    await assert.rejects(asRole('kuota_core_rw', 'SELECT * FROM payments.payment_links'), /permission denied/);
    await assert.rejects(asRole('kuota_core_rw', 'SELECT * FROM payments.merchant_credentials'), /permission denied/);
    await assert.rejects(asRole('kuota_core_rw', 'SELECT * FROM payments.didit_session_log'), /permission denied/);
    const ok = await asRole('kuota_core_rw', 'SELECT id FROM public.merchant_profiles LIMIT 1');
    assert.equal(ok.length, 1);
  });

  test('pagos no puede editar ni borrar las tablas de solo agregado (privilegio, además del trigger)', async () => {
    await assert.rejects(asRole('kuota_payments_rw', "UPDATE payments.audit_log SET result = 'OK'"), /permission denied/);
    await assert.rejects(asRole('kuota_payments_rw', 'DELETE FROM payments.ledger_entries'), /permission denied/);
  });

  test('pagos solo toca del núcleo lo que necesita', async () => {
    const merchants = await asRole('kuota_payments_rw', 'SELECT id, kyc_status FROM public.merchant_profiles LIMIT 1');
    assert.equal(merchants.length, 1);
    await assert.rejects(asRole('kuota_payments_rw', 'SELECT * FROM public.credit_purchases'), /permission denied/);
    await assert.rejects(asRole('kuota_payments_rw', 'SELECT * FROM public.complaints'), /permission denied/);
    await assert.rejects(asRole('kuota_payments_rw', 'SELECT * FROM public.server_error_events'), /permission denied/);
    await assert.rejects(asRole('kuota_payments_rw', "UPDATE public.merchant_profiles SET kyc_status = 'APPROVED'"), /permission denied/);
    await assert.rejects(asRole('kuota_payments_rw', 'UPDATE public.credit_scores SET level = 6'), /permission denied/);
    const openpayRows = await asRole(
      'kuota_payments_rw',
      "INSERT INTO openpay_webhook_events (event_id, type, status) VALUES ('evt_role_test', 'charge.succeeded', 'received') ON CONFLICT (event_id) DO NOTHING RETURNING event_id"
    );
    assert.equal(openpayRows.length, 1);
    const diditRows = await asRole(
      'kuota_payments_rw',
      "INSERT INTO didit_session_log (id, merchant_key, type) VALUES ('dsl_role_test', 'mer_test', 'KYC') RETURNING id"
    );
    assert.equal(diditRows.length, 1);
  });

  test('purga TTL de rate_limit_buckets e idempotency_keys + hashPin asíncrono', async () => {
    const { pruneSecurityTables } = await import('../src/security/guards.js');
    const { hashPin, verifyPin } = await import('../src/security/crypto.js');
    const h = await hashPin('849201');
    assert.equal(await verifyPin('849201', h), true);
    assert.equal(await verifyPin('111111', h), false);

    const oldMs = Date.now() - 2 * 60 * 60_000;
    const oldIso = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    await db.run('INSERT INTO payments.rate_limit_buckets (key, count, reset_at) VALUES (?, 5, ?)', 'expired:test', oldMs);
    await db.run(
      'INSERT INTO payments.idempotency_keys (merchant_id, idem_key, request_hash, status_code, response_json, created_at) VALUES (?, ?, ?, 201, ?, ?)',
      'mer_carlos',
      'idem_expired_test_1234',
      'hash123',
      '{"ok":true}',
      oldIso
    );
    const pruned = await pruneSecurityTables();
    assert.ok(pruned.rate_limits_deleted >= 1);
    assert.ok(pruned.idempotency_deleted >= 1);

    const { humanizeMetaError } = await import('../src/integrations/messaging.js');
    assert.match(humanizeMetaError('Invalid OAuth access token', 190), /Access Token/i);
    assert.match(humanizeMetaError('Recipient phone number not in allowed list', 131030), /lista de números/i);
  });
});

describe('Flujos del núcleo sobre Postgres', () => {
  test('inicio, catálogos y crédito de la cuenta demo', async () => {
    for (const url of ['/health', '/public/stats', '/catalogs/business-categories', '/merchants/me/home', '/merchants/me/kuotear', '/credit/line', '/credit/levels']) {
      const r = await call('GET', url);
      assert.equal(r.status, 200, url);
    }
    const sim = await call('POST', '/credit/simulations', { purchase_cents: 30000, installments: 3 });
    assert.equal(sim.status, 200);
  });

  test('venta manual y búsqueda sin distinguir mayúsculas', async () => {
    const created = await call('POST', '/merchants/me/sales', { amount_cents: 1500, concept: 'Venta Manual Polo', source: 'MANUAL' });
    assert.equal(created.status, 201);
    const found = await call('GET', '/merchants/me/sales?q=manual');
    assert.equal(found.status, 200);
    const list = Array.isArray(found.body) ? found.body : found.body.data ?? found.body.sales;
    assert.ok(JSON.stringify(list).includes('Venta Manual Polo'));
  });

  test('pagar una cuota y liquidar la compra activa', async () => {
    assert.equal((await call('POST', '/credit/installments/inst_02/pay')).status, 200);
    assert.equal((await call('POST', '/credit/purchases/pur_active_01/settle')).status, 200);
  });

  test('onboarding de comercio completo, con RUC provisional numérico y PIN', async () => {
    const s = await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: 'test', accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' });
    assert.equal(s.status, 201);
    const id = s.body.id ?? s.body.session_id;
    const identity = await call('POST', `/onboarding/sessions/${id}/merchant-identity`, {
      account_type: 'PERSONAL',
      dni: '47891234',
      full_name: 'CARLOS ALBERTO MENDOZA QUISPE',
      phone: '911222333',
      whatsapp_opt_in: true
    });
    assert.equal(identity.status, 201);
    assert.equal((await call('PUT', `/onboarding/sessions/${id}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Bodega Test' })).status, 200);
    assert.equal((await call('PUT', `/onboarding/sessions/${id}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] })).status, 200);
    const done = await call('POST', `/onboarding/sessions/${id}/complete`, { business_name: 'Bodega Test', phone: '911222333' });
    assert.equal(done.status, 201);
    const profile = await call('GET', `/onboarding/sessions/${id}`);
    assert.equal(profile.body.merchant_profile.ruc, null);
    const again = await call('POST', `/onboarding/sessions/${id}/complete`, { business_name: 'Bodega Test', phone: '911222333' });
    assert.ok(again.status < 500, 'repetir el cierre no es un error del servidor');
    const pin = await call('POST', `/onboarding/sessions/${id}/security-pin`, { pin: '739164' });
    assert.equal(pin.status, 200);
    const cred = await db.get<{ pin_hash: string }>('SELECT pin_hash FROM merchant_credentials WHERE merchant_id = ?', done.body.merchant_id);
    assert.match(cred!.pin_hash, /^scrypt\$/);

    // Con su identificador, el comercio nuevo ve SU panel: sin deudas ni compras demo.
    const me = { 'X-Merchant-Id': done.body.merchant_id };
    const home = await call('GET', '/merchants/me/home', undefined, me);
    assert.equal(home.body.greeting_name, 'CARLOS');
    assert.equal(home.body.credit.used_cents, 0);
    assert.equal(home.body.next_installment, null);
    assert.equal((await call('GET', '/credit/purchases/active', undefined, me)).body, null);
    assert.equal((await call('GET', '/merchants/me/welcome-summary', undefined, me)).body.business.name, 'Bodega Test');
  });

  test('onboarding de proveedor con RUC del padrón local', async () => {
    const s = await call('POST', '/onboarding/sessions', { role: 'PROVIDER', device_id: 'test', accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' });
    const id = s.body.id ?? s.body.session_id;
    assert.equal((await call('GET', '/kyc/business-lookup/20519482711')).status, 200);
    const kyc = await call('POST', '/kyc/requests', { session_id: id, ruc: '20519482711', legal_rep_dni: '47891234', whatsapp: '984521893' });
    assert.equal(kyc.status, 201);
    for (const [method, url, body] of [
      ['PUT', '/providers/activity', { category: 'TEXTILES', seniority_range: 'GT_3Y' }],
      ['PUT', '/providers/notifications', { consent: 'GRANTED' }],
      ['GET', '/providers/savings-estimate', undefined],
      ['POST', '/providers/activate', undefined],
      ['GET', '/providers/recommended', undefined]
    ] as const) {
      const r = await call(method, url, body);
      assert.ok(r.status < 300, `${method} ${url} → ${r.status}`);
    }
  });

  test('preferencias de notificación persisten', async () => {
    assert.equal((await call('PUT', '/merchants/me/notifications/preferences', { push_enabled: false, workshop_reminder: true })).status, 200);
    const r = await call('GET', '/merchants/me/notifications/preferences');
    assert.equal(r.body.push_enabled, false);
    assert.equal(r.body.workshop.reminder_set, true);
  });
});
