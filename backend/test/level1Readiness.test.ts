// Pruebas unitarias de preparación Nivel 1 Google Play Store (0 – 5,000 usuarios):
// 1. Meta WhatsApp Cloud API: plantilla oficial AUTHENTICATION para OTP + fallback automático a SMS.
// 2. SUNAT RUC pagado: normalización de Decolecta, apis.net.pe v2, apiperu.dev y Factiliza.
// 3. Sentry ligero: parser DSN, Envelope API y redacción de PII/secretos.
// 4. Play Integrity gradual: modos off / warn / enforce respetando tráfico web vs Android APK.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sendOtpMessage, sendWhatsAppOtpTemplate } from '../src/integrations/messaging.js';
import { parseSunatProviderPayload, sunatPaidProviderName } from '../src/services/sunat.service.js';
import { buildSentryEnvelope, parseSentryDsn, scrubSentryText } from '../src/services/sentryClient.js';
import { playIntegrityMode } from '../src/security/playIntegrity.js';
import {
  DEFAULT_KUOTA_ANDROID_CERT_SHA256_COLON,
  formatCertSha256ColonUpper,
  getAssetLinksCertFingerprints,
  normalizeCertDigest
} from '../src/integrations/playIntegrity.js';

describe('Nivel 1 · Meta WhatsApp OTP Template (anti-#131047)', () => {
  const origPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const origToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const origTpl = process.env.WHATSAPP_OTP_TEMPLATE_NAME;

  after(() => {
    if (origPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = origPhoneId;
    if (origToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = origToken;
    if (origTpl === undefined) delete process.env.WHATSAPP_OTP_TEMPLATE_NAME;
    else process.env.WHATSAPP_OTP_TEMPLATE_NAME = origTpl;
  });

  test('sendWhatsAppOtpTemplate construye y envía plantilla oficial con botón de código en modo test', async () => {
    process.env.NODE_ENV = 'test';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '10987654321';
    process.env.WHATSAPP_ACCESS_TOKEN = 'EAATEST_kuota_otp';
    process.env.WHATSAPP_OTP_TEMPLATE_NAME = 'kuota_otp_auth';

    const res = await sendWhatsAppOtpTemplate('987654321', '482910');
    assert.equal(res.delivered, true);
    assert.equal(res.simulated, false);
    assert.equal(res.provider, 'META_WHATSAPP');

    const otp = await sendOtpMessage('987654321', '482910', 'WHATSAPP');
    assert.equal(otp.delivered, true);
    assert.equal(otp.simulated, false);
    assert.equal(otp.provider, 'META_WHATSAPP');
  });

  test('sin credenciales Meta opera en sandbox honesto (simulated=true, delivered=false) sin lanzar errores', async () => {
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    const res = await sendOtpMessage('987654321', '123456', 'WHATSAPP');
    assert.equal(res.delivered, false);
    assert.equal(res.simulated, true);
    assert.equal(res.provider, 'SANDBOX');
    assert.equal(res.error_code, 'SIMULATED_SANDBOX');
  });
});

describe('Nivel 1 · SUNAT RUC pagado (Decolecta / ApiPeru / Factiliza / apis.net.pe v2)', () => {
  test('normaliza payloads de los 4 proveedores peruanos de RUC', () => {
    const deco = parseSunatProviderPayload('20601234561', {
      razon_social: 'CONFECCIONES GAMARRA SAC',
      numero_documento: '20601234561',
      estado: 'ACTIVO',
      condicion: 'HABIDO',
      direccion: 'JR. GAMARRA 640',
      ubigeo: '150115',
      departamento: 'LIMA',
      provincia: 'LIMA',
      distrito: 'LA VICTORIA'
    });
    assert.equal(deco?.nombre_razon_social, 'CONFECCIONES GAMARRA SAC');
    assert.equal(deco?.estado_contribuyente, 'ACTIVO');
    assert.equal(deco?.distrito, 'LA VICTORIA');

    const apiperu = parseSunatProviderPayload('10478912345', {
      success: true,
      data: {
        ruc: '10478912345',
        nombre_o_razon_social: 'MENDOZA QUISPE CARLOS ALBERTO',
        estado: 'ACTIVO',
        condicion: 'HABIDO',
        direccion_completa: 'AV. AVIACION 1200, LA VICTORIA'
      }
    });
    assert.equal(apiperu?.nombre_razon_social, 'MENDOZA QUISPE CARLOS ALBERTO');
    assert.equal(apiperu?.tipo_contribuyente, 'PERSONA NATURAL CON NEGOCIO');

    const apisnet = parseSunatProviderPayload('20100070970', {
      razonSocial: 'SUPERMERCADOS PERUANOS S.A.',
      numeroDocumento: '20100070970',
      estado: 'ACTIVO',
      condicion: 'HABIDO'
    });
    assert.equal(apisnet?.nombre_razon_social, 'SUPERMERCADOS PERUANOS S.A.');

    assert.equal(parseSunatProviderPayload('20100070970', { success: false }), null);
  });

  test('detecta proveedor SUNAT compartiendo KUOTA_RENIEC_API_TOKEN', () => {
    const prevReniec = process.env.KUOTA_RENIEC_API_TOKEN;
    const prevProv = process.env.KUOTA_RENIEC_PROVIDER;
    const prevSunat = process.env.KUOTA_SUNAT_API_TOKEN;
    try {
      delete process.env.KUOTA_SUNAT_API_TOKEN;
      process.env.KUOTA_RENIEC_API_TOKEN = 'tok_test';
      process.env.KUOTA_RENIEC_PROVIDER = 'DECOLECTA';
      assert.equal(sunatPaidProviderName(), 'DECOLECTA');
      process.env.KUOTA_RENIEC_PROVIDER = 'APIPERU';
      assert.equal(sunatPaidProviderName(), 'APIPERU');
    } finally {
      if (prevReniec === undefined) delete process.env.KUOTA_RENIEC_API_TOKEN;
      else process.env.KUOTA_RENIEC_API_TOKEN = prevReniec;
      if (prevProv === undefined) delete process.env.KUOTA_RENIEC_PROVIDER;
      else process.env.KUOTA_RENIEC_PROVIDER = prevProv;
      if (prevSunat === undefined) delete process.env.KUOTA_SUNAT_API_TOKEN;
      else process.env.KUOTA_SUNAT_API_TOKEN = prevSunat;
    }
  });
});

describe('Nivel 1 · Sentry Envelope Client y Play Integrity modes', () => {
  test('parseSentryDsn extrae endpoint Envelope y scrubSentryText redacta secretos/CCI', () => {
    const parsed = parseSentryDsn('https://abc123key@o450123.ingest.us.sentry.io/450987654321');
    assert.ok(parsed);
    assert.equal(parsed.publicKey, 'abc123key');
    assert.equal(parsed.projectId, '450987654321');
    assert.equal(parsed.envelopeUrl, 'https://o450123.ingest.us.sentry.io/api/450987654321/envelope/');
    assert.equal(parseSentryDsn('not-a-url'), null);

    const scrubbed = scrubSentryText('Auth Bearer eyJhbGci.12345.abc key sk_live_secret123456 CCI 00219100123456789012');
    assert.ok(!scrubbed.includes('eyJhbGci'));
    assert.ok(!scrubbed.includes('sk_live_secret'));
    assert.ok(!scrubbed.includes('00219100123456789012'));
    assert.ok(scrubbed.includes('[REDACTED]'));

    const env = buildSentryEnvelope(parsed, new Error('Fallo con Bearer secret123'), { route: '/api/v1/test', status: 500 });
    const lines = env.trim().split('\n');
    assert.equal(lines.length, 3);
    const payload = JSON.parse(lines[2]);
    assert.equal(payload.tags.route, '/api/v1/test');
    assert.ok(!payload.exception.values[0].value.includes('secret123'));
  });

  test('playIntegrityMode respeta KUOTA_PLAY_INTEGRITY_MODE (off / warn / enforce)', () => {
    const prev = process.env.KUOTA_PLAY_INTEGRITY_MODE;
    try {
      process.env.KUOTA_PLAY_INTEGRITY_MODE = 'off';
      assert.equal(playIntegrityMode(), 'off');
      process.env.KUOTA_PLAY_INTEGRITY_MODE = 'warn';
      assert.equal(playIntegrityMode(), 'warn');
      process.env.KUOTA_PLAY_INTEGRITY_MODE = 'enforce';
      assert.equal(playIntegrityMode(), 'enforce');
    } finally {
      if (prev === undefined) delete process.env.KUOTA_PLAY_INTEGRITY_MODE;
      else process.env.KUOTA_PLAY_INTEGRITY_MODE = prev;
    }
  });
});

describe('Nivel 1 · Envío real de Sentry Envelope contra mock HTTPS/HTTP', () => {
  let srv: http.Server;
  let receivedAuth = '';
  let receivedBody = '';
  const prevDsn = process.env.SENTRY_DSN;

  before(async () => {
    srv = http.createServer((req, res) => {
      receivedAuth = String(req.headers['x-sentry-auth'] || '');
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        receivedBody = raw;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    process.env.SENTRY_DSN = `http://pub999@127.0.0.1:${port}/777123`;
  });

  after(() => {
    srv?.close();
    if (prevDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = prevDsn;
  });

  test('captureBackendException entrega Envelope válido al servidor Sentry', async () => {
    const { captureBackendException } = await import('../src/services/sentryClient.js');
    const ok = await captureBackendException(new Error('Error controlado de prueba'), { route: '/api/v1/ping', method: 'GET', status: 500 });
    assert.equal(ok, true);
    assert.ok(receivedAuth.includes('sentry_key=pub999'));
    assert.ok(receivedBody.includes('Error controlado de prueba'));
  });
});

describe('Nivel 1 · Digital Asset Links SHA-256 normalizado (pe.kuota.app)', () => {
  const releaseHex = 'a6ac9d5ded5acd7879eb0821a868ff175eefe19148c39bd415a3bae9c8645f32';
  const releaseColon = DEFAULT_KUOTA_ANDROID_CERT_SHA256_COLON;
  const playSigningHex = '11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff';
  const playSigningColon = '11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';

  test('formatCertSha256ColonUpper acepta hex sin dos puntos, hex con dos puntos y base64url', () => {
    const b64url = normalizeCertDigest(releaseHex);
    assert.ok(b64url);
    assert.equal(formatCertSha256ColonUpper(releaseHex), releaseColon);
    assert.equal(formatCertSha256ColonUpper(releaseColon), releaseColon);
    assert.equal(formatCertSha256ColonUpper(b64url), releaseColon);
    assert.equal(formatCertSha256ColonUpper('not-a-valid-sha256'), '');
  });

  test('getAssetLinksCertFingerprints combina múltiples formatos, deduplica y respeta fallback', () => {
    const b64url = normalizeCertDigest(releaseHex);
    const list = getAssetLinksCertFingerprints(`${releaseHex}, ${releaseColon}, ${b64url}, ${playSigningHex}`);
    assert.deepEqual(list, [releaseColon, playSigningColon]);
  });
});
