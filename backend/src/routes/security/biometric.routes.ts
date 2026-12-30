// Biometría verificada en el servidor (EC P-256 Keystore / Enclave Seguro): registro, retos firmados, login sin PIN y revocación.
import { Router, type Request, type Response } from 'express';
import { paymentsDb as db, db as coreDb } from '../../db/client.js';
import { config, secrets } from '../../security/config.js';
import { createPublicKey, createVerify, randomBytes, randomInt } from 'node:crypto';
import { hmac, randomId, randomToken, safeEqual, sha256Hex } from '../../security/crypto.js';
import { audit } from '../../security/audit.js';
import {
  checkPin,
  credentialFor,
  getDevice,
  getMerchant,
  isValidDeviceId,
  issueSession,
  linkDevice,
  requireMerchant,
  issueIdentityToken,
  issueRefreshToken,
  revokeAllRefreshTokens,
  merchantTokenRequired,
  revokeIdentityTokens,
  revokeSessions,
  verifyIdentityToken
} from '../../security/auth.js';
import { sendOtpMessage } from '../../integrations/messaging.js';
import { checkOtpSendCaps, logOtpSend, smsUnitCostMicros } from '../../services/otpGuard.service.js';
import { alertMerchant } from '../../security/events.js';
import { clientIp, fail, headerString } from '../../security/http.js';
import { addHours, addMinutes, nowIso } from '../../security/time.js';
import { biometricLimiter } from './limiters.js';

export const biometricRouter = Router();

// ------------------------------------------------ P1-5: biometría verificada en el servidor
// Registro de llave pública EC P-256 del Keystore de Android y reto firmado por acción.
// La app pide un reto, lo firma con su clave biométrica y el servidor verifica la firma.

biometricRouter.post('/biometric-key', requireMerchant, async (_req, res) => {
  return fail(res, 410, 'ENDPOINT_DEPRECATED', 'Usa el flujo verificado /auth/biometric/enroll/start y /auth/biometric/enroll/complete.');
});

biometricRouter.get('/biometric-challenge', requireMerchant, async (req, res) => {
  const { merchantId, deviceId } = req.auth!;
  const keyRow = await db.prepare("SELECT id FROM biometric_keys WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL LIMIT 1").get(merchantId, deviceId) as { id: string } | undefined;
  if (!keyRow) return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'No hay llave biométrica registrada en este dispositivo.');
  const challengeId = randomId('bc', 8);
  const challengeHex = randomBytes(32).toString('hex');
  const expiresAt = addMinutes(new Date(), 5).toISOString();
  await db.prepare('INSERT INTO biometric_challenges (id, merchant_id, device_id, challenge_hex, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    challengeId, merchantId, deviceId, challengeHex, expiresAt
  );
  res.json({ challengeId, challenge: challengeHex, expiresAt });
});

biometricRouter.post('/biometric-verify', requireMerchant, async (req, res) => {
  const { merchantId, deviceId } = req.auth!;
  const { challengeId, signature } = req.body ?? {};
  if (typeof challengeId !== 'string' || typeof signature !== 'string') {
    return fail(res, 422, 'BIOMETRIC_PARAMS_REQUIRED', 'Faltan challengeId o signature.');
  }
  const ch = await db.prepare(
    "SELECT challenge_hex, expires_at, used_at FROM biometric_challenges WHERE id = ? AND merchant_id = ? AND device_id = ?"
  ).get(challengeId, merchantId, deviceId) as { challenge_hex: string; expires_at: string; used_at: string | null } | undefined;
  if (!ch) return fail(res, 404, 'CHALLENGE_NOT_FOUND', 'El reto biométrico no existe.');
  if (ch.used_at) return fail(res, 409, 'CHALLENGE_ALREADY_USED', 'Este reto ya fue usado.');
  if (new Date(ch.expires_at) < new Date()) return fail(res, 410, 'CHALLENGE_EXPIRED', 'El reto venció. Inténtalo de nuevo.');
  const keyRow = await db.prepare(
    "SELECT public_key_spki FROM biometric_keys WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL LIMIT 1"
  ).get(merchantId, deviceId) as { public_key_spki: string } | undefined;
  if (!keyRow) return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'No hay llave biométrica registrada.');
  let valid = false;
  try {
    const pubKey = createPublicKey({ key: Buffer.from(keyRow.public_key_spki, 'base64'), format: 'der', type: 'spki' });
    const v = createVerify('SHA256');
    v.update(Buffer.from(ch.challenge_hex, 'hex'));
    valid = v.verify(pubKey, Buffer.from(signature, 'base64'));
  } catch {
    valid = false;
  }
  const ip = clientIp(req);
  const claimed = (
    await db.prepare('UPDATE biometric_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), challengeId)
  ).changes;
  if (claimed !== 1) return fail(res, 409, 'CHALLENGE_ALREADY_USED', 'Este reto ya fue usado.');
  if (!valid) {
    await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_VERIFY_FAILED', result: 'FAILED', ip, deviceId });
    return fail(res, 401, 'BIOMETRIC_SIGNATURE_INVALID', 'La firma biométrica no es válida.');
  }
  const exp = addMinutes(new Date(), 5).toISOString();
  const payload = `${merchantId}:${deviceId}:${exp}`;
  const biometricToken = `${payload}.${hmac(secrets.sessionSecret, payload)}`;
  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_VERIFIED', result: 'OK', ip, deviceId });
  res.json({ biometricToken, expiresAt: exp });
});

// ------------------------------------------------ Biometría estilo Yape (PIN + OTP + EC P-256 Challenge-Response)
// 1. POST /auth/biometric/enroll/start    -> verifica PIN del titular y envía OTP por WhatsApp/SMS
// 2. POST /auth/biometric/enroll/complete -> verifica OTP + registra llave pública EC P-256 (privada queda en Enclave Seguro/Keystore)
// 3. POST /auth/biometric/login/challenge -> emite reto aleatorio de 256 bits para el dispositivo vinculado (sin sesión previa)
// 4. POST /auth/biometric/login/verify    -> valida firma ECDSA SHA-256 con la llave pública y emite tokens de acceso sin usar PIN
// 5. POST /auth/biometric/revoke          -> revoca la llave pública biométrica del dispositivo

async function resolveMerchantIdentityForBiometric(
  req: Request,
  res: Response
): Promise<{ merchantId: string; deviceId: string } | null> {
  const claimed = headerString(req, 'x-merchant-id');
  const devHeader = headerString(req, 'x-device-id') || (typeof req.body?.device_id === 'string' ? req.body.device_id.trim() : '');
  if (!claimed) {
    fail(res, 401, 'MERCHANT_AUTH_REQUIRED', 'Tu sesión no es válida. Vuelve a iniciar sesión.');
    return null;
  }
  const merchant = await getMerchant(claimed);
  if (!merchant) {
    fail(res, 404, 'MERCHANT_NOT_FOUND', 'Comercio no encontrado.');
    return null;
  }
  if (merchantTokenRequired() && !(await verifyIdentityToken(req, merchant.id))) {
    fail(res, 401, 'MERCHANT_AUTH_REQUIRED', 'Tu sesión no es válida. Vuelve a iniciar sesión.');
    return null;
  }
  if (!isValidDeviceId(devHeader)) {
    fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');
    return null;
  }
  return { merchantId: merchant.id, deviceId: devHeader };
}

biometricRouter.post('/biometric/enroll/start', biometricLimiter, async (req, res) => {
  const identity = await resolveMerchantIdentityForBiometric(req, res);
  if (!identity) return;
  const { merchantId, deviceId } = identity;
  const ip = clientIp(req);
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  const channel: 'WHATSAPP' | 'SMS' = req.body?.channel === 'SMS' ? 'SMS' : 'WHATSAPP';

  const check = await checkPin(merchantId, pin, { ip, deviceId, purpose: 'BIOMETRIC_ENROLL' });
  if (!check.ok) return fail(res, check.status, check.code, check.message, check.extra);

  const merchantUser = await coreDb.get<{ phone: string | null }>(
    'SELECT u.phone FROM merchant_profiles m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?',
    merchantId
  );
  const rawPhone = String(merchantUser?.phone || '').replace(/\D/g, '').slice(-9);
  if (rawPhone.length !== 9) {
    return fail(res, 422, 'PHONE_NOT_REGISTERED', 'No encontramos un celular verificado asociado a tu cuenta.');
  }
  const phoneE164 = `+51${rawPhone}`;

  const cap = await checkOtpSendCaps(phoneE164);
  if (!cap.allowed) {
    if (cap.retryAfterSec) res.setHeader('Retry-After', String(cap.retryAfterSec));
    return fail(res, cap.status, cap.code, cap.message);
  }

  const code = String(randomInt(100000, 1000000));
  const otpId = randomId('otp', 8);
  const expiresAt = addMinutes(new Date(), 10).toISOString();

  const delivery = await sendOtpMessage(phoneE164, code, channel, { merchantId, purpose: 'BIOMETRIC_ENROLL', ip });
  const realDelivered = delivery.delivered === true && delivery.simulated !== true;
  await logOtpSend({
    phone: phoneE164,
    ip,
    purpose: 'BIOMETRIC_ENROLL',
    provider: delivery.provider,
    delivered: realDelivered,
    errorCode: delivery.error_code ?? null,
    costUsdMicros: delivery.provider === 'TWILIO_SMS' && realDelivered ? smsUnitCostMicros() : 0
  });

  if (config.isProd && !realDelivered) {
    await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_ENROLL_OTP_FAILED', result: 'FAILED', ip, deviceId, details: { channel, provider: delivery.provider, error_code: delivery.error_code ?? null } });
    return fail(res, 502, 'OTP_DELIVERY_FAILED', 'No pudimos enviar el código de verificación. Inténtalo nuevamente.', {
      provider: delivery.provider,
      error_code: delivery.error_code ?? null
    });
  }

  await coreDb.run(
    `INSERT INTO public.phone_otps (id, phone, purpose, code_hash, attempts, expires_at, created_at)
     VALUES (?, ?, 'BIOMETRIC_ENROLL', ?, 0, ?, ?)`,
    otpId,
    phoneE164,
    sha256Hex(`${otpId}:${code}`),
    expiresAt,
    nowIso()
  );

  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_ENROLL_OTP_SENT', result: 'OK', ip, deviceId, details: { channel, provider: delivery.provider, simulated: delivery.simulated } });

  res.status(201).json({
    otp_id: otpId,
    phone_masked: `+51 ••• ••• ${rawPhone.slice(-3)}`,
    channel,
    delivered: delivery.delivered,
    simulated: delivery.simulated,
    delivery_provider: delivery.provider,
    error_code: delivery.error_code ?? null,
    expires_at: expiresAt,
    // CORE-13: dev_code jamás puede viajar en respuestas HTTP de producción (ni siquiera con KUOTA_SANDBOX=1).
    ...(!config.isProd && process.env.NODE_ENV !== 'production' ? { dev_code: code } : {})
  });
});

biometricRouter.post('/biometric/enroll/complete', biometricLimiter, async (req, res) => {
  const identity = await resolveMerchantIdentityForBiometric(req, res);
  if (!identity) return;
  const { merchantId, deviceId } = identity;
  const ip = clientIp(req);
  const otpId = typeof req.body?.otp_id === 'string' ? req.body.otp_id.trim() : '';
  const otpCode = typeof req.body?.otp_code === 'string' ? req.body.otp_code.trim() : '';
  const publicKey = typeof req.body?.publicKey === 'string' ? req.body.publicKey.trim() : '';

  if (!otpId || !/^\d{6}$/.test(otpCode)) {
    return fail(res, 422, 'OTP_REQUIRED', 'Ingresa el código de 6 dígitos enviado a tu celular.');
  }
  if (!publicKey) {
    return fail(res, 422, 'BIOMETRIC_KEY_REQUIRED', 'Falta la llave pública EC P-256 generada en tu dispositivo.');
  }

  let keyObj: ReturnType<typeof createPublicKey>;
  try {
    keyObj = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'ec') throw new Error('NOT_EC');
  } catch {
    return fail(res, 422, 'BIOMETRIC_KEY_INVALID', 'La llave pública biométrica debe ser EC P-256 en formato SPKI DER base64.');
  }

  const merchantUser = await coreDb.get<{ phone: string | null }>(
    'SELECT u.phone FROM merchant_profiles m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?',
    merchantId
  );
  const expectedPhone = `+51${String(merchantUser?.phone || '').replace(/\D/g, '').slice(-9)}`;

  const otpRow = await coreDb.get<{ id: string; phone: string; code_hash: string; attempts: number; expires_at: string; verified_at: string | null }>(
    "SELECT id, phone, code_hash, attempts, expires_at, verified_at FROM public.phone_otps WHERE id = ? AND purpose = 'BIOMETRIC_ENROLL'",
    otpId
  );
  if (!otpRow || otpRow.phone !== expectedPhone) {
    return fail(res, 404, 'OTP_NOT_FOUND', 'Código de validación no encontrado. Solicita uno nuevo.');
  }
  if (otpRow.verified_at) {
    return fail(res, 409, 'OTP_ALREADY_USED', 'Este código ya fue utilizado. Solicita uno nuevo.');
  }
  if (new Date(otpRow.expires_at) < new Date()) {
    return fail(res, 410, 'OTP_EXPIRED', 'El código venció. Solicita uno nuevo.');
  }
  // CORE-13: incremento atómico de attempts antes de comparar el hash para evitar fuerza bruta concurrente.
  const attemptClaim = await coreDb.get<{ id: string; code_hash: string }>(
    'UPDATE public.phone_otps SET attempts = attempts + 1 WHERE id = ? AND verified_at IS NULL AND attempts < 5 RETURNING id, code_hash',
    otpRow.id
  );
  if (!attemptClaim) {
    return fail(res, 423, 'OTP_LOCKED', 'Demasiados intentos fallidos con el código. Solicita uno nuevo.');
  }
  const expectedHash = sha256Hex(`${otpRow.id}:${otpCode}`);
  if (!safeEqual(attemptClaim.code_hash, expectedHash)) {
    return fail(res, 401, 'OTP_INVALID', 'El código de validación no es correcto.');
  }

  const ts = nowIso();
  const claimed = await coreDb.run('UPDATE public.phone_otps SET verified_at = ? WHERE id = ? AND verified_at IS NULL', ts, otpRow.id);
  if (claimed.changes !== 1) return fail(res, 409, 'OTP_ALREADY_USED', 'Este código ya fue utilizado.');

  await db.prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL').run(ts, merchantId, deviceId);
  const keyId = randomId('bk', 8);
  await db.prepare('INSERT INTO biometric_keys (id, merchant_id, device_id, public_key_spki, registered_at) VALUES (?, ?, ?, ?, ?)').run(
    keyId,
    merchantId,
    deviceId,
    publicKey,
    ts
  );

  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_KEY_REGISTERED', target: keyId, result: 'OK', ip, deviceId, details: { method: 'PIN_OTP_EC_P256' } });
  await alertMerchant(
    merchantId,
    'SECURITY',
    'Activaste el acceso con huella o rostro',
    'Tu dispositivo registró una llave criptográfica en su chip seguro. Si cambias las huellas de tu teléfono deberás vincularla nuevamente.'
  );

  res.status(201).json({
    enrolled: true,
    key_id: keyId,
    device_id: deviceId,
    algorithm: 'ECDSA_P256_SHA256',
    registered_at: ts
  });
});

biometricRouter.post('/biometric/revoke', biometricLimiter, async (req, res) => {
  const identity = await resolveMerchantIdentityForBiometric(req, res);
  if (!identity) return;
  const { merchantId, deviceId } = identity;
  const ip = clientIp(req);
  const ts = nowIso();
  const upd = await db
    .prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL')
    .run(ts, merchantId, deviceId);
  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_KEY_REVOKED', result: 'OK', ip, deviceId, details: { revoked_count: upd.changes } });
  res.json({ revoked: true, count: upd.changes });
});

biometricRouter.post('/biometric/login/challenge', biometricLimiter, async (req, res) => {
  const deviceId = req.body?.device_id;
  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');

  let merchantId = typeof req.body?.merchant_id === 'string' && req.body.merchant_id.trim() ? req.body.merchant_id.trim() : null;
  if (!merchantId && typeof req.body?.phone === 'string') {
    const p9 = req.body.phone.replace(/\D/g, '').slice(-9);
    if (p9.length === 9) {
      const m = await coreDb.get<{ id: string }>(
        `SELECT m.id FROM merchant_profiles m
         LEFT JOIN users u ON u.id = m.user_id
         WHERE right(regexp_replace(coalesce(u.phone, ''), '[^0-9]', '', 'g'), 9) = ?
         LIMIT 1`,
        p9
      );
      merchantId = m?.id ?? null;
    }
  }
  if (!merchantId) {
    return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'No hay biometría vinculada a esta cuenta en este dispositivo.');
  }

  const dev = await getDevice(merchantId, deviceId);
  if (dev?.revoked_at) {
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');
  }
  const cred = await credentialFor(merchantId);
  if (cred?.locked_until && new Date(cred.locked_until) > new Date()) {
    return fail(res, 423, 'ACCOUNT_LOCKED', 'Tu cuenta está bloqueada temporalmente. Usa tu PIN o recupéralo.');
  }

  const keyRow = (await db
    .prepare('SELECT id FROM biometric_keys WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL LIMIT 1')
    .get(merchantId, deviceId)) as { id: string } | undefined;
  if (!keyRow) {
    return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'Activa tu huella en Mi cuenta para ingresar sin PIN desde este dispositivo.');
  }

  const challengeId = randomId('bcl', 8);
  const challengeHex = randomBytes(32).toString('hex');
  const expiresAt = addMinutes(new Date(), 2).toISOString();
  await db
    .prepare('INSERT INTO biometric_challenges (id, merchant_id, device_id, challenge_hex, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(challengeId, merchantId, deviceId, challengeHex, expiresAt);

  res.status(201).json({
    challenge_id: challengeId,
    challenge: challengeHex,
    merchant_id: merchantId,
    expires_at: expiresAt
  });
});

biometricRouter.post('/biometric/login/verify', biometricLimiter, async (req, res) => {
  const challengeId = typeof req.body?.challenge_id === 'string' ? req.body.challenge_id.trim() : '';
  const signature = typeof req.body?.signature === 'string' ? req.body.signature.trim() : '';
  const deviceId = req.body?.device_id;
  const label = typeof req.body?.device_label === 'string' ? req.body.device_label.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) : null;
  const ip = clientIp(req);

  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');
  if (!challengeId || !signature) return fail(res, 422, 'BIOMETRIC_PARAMS_REQUIRED', 'Faltan challenge_id o signature.');

  const ch = (await db
    .prepare('SELECT merchant_id, device_id, challenge_hex, expires_at, used_at FROM biometric_challenges WHERE id = ? AND device_id = ?')
    .get(challengeId, deviceId)) as
    | { merchant_id: string; device_id: string; challenge_hex: string; expires_at: string; used_at: string | null }
    | undefined;
  if (!ch) return fail(res, 404, 'CHALLENGE_NOT_FOUND', 'El desafío biométrico no existe.');
  if (ch.used_at) return fail(res, 409, 'CHALLENGE_ALREADY_USED', 'Este desafío ya fue utilizado.');
  if (new Date(ch.expires_at) < new Date()) return fail(res, 410, 'CHALLENGE_EXPIRED', 'El desafío expiró. Vuelve a colocar tu huella.');

  const dev = await getDevice(ch.merchant_id, deviceId);
  if (dev?.revoked_at) {
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');
  }
  const cred = await credentialFor(ch.merchant_id);
  if (cred?.locked_until && new Date(cred.locked_until) > new Date()) {
    return fail(res, 423, 'ACCOUNT_LOCKED', 'Tu cuenta está bloqueada temporalmente.');
  }

  const keyRow = (await db
    .prepare('SELECT public_key_spki FROM biometric_keys WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL LIMIT 1')
    .get(ch.merchant_id, deviceId)) as { public_key_spki: string } | undefined;
  if (!keyRow) return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'Tu huella fue revocada. Ingresa con tu PIN y vuelve a vincularla.');

  const claimed = (await db.prepare('UPDATE biometric_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), challengeId)).changes;
  if (claimed !== 1) return fail(res, 409, 'CHALLENGE_ALREADY_USED', 'Este desafío ya fue utilizado.');

  let valid = false;
  try {
    const pubKey = createPublicKey({ key: Buffer.from(keyRow.public_key_spki, 'base64'), format: 'der', type: 'spki' });
    const verifier = createVerify('SHA256');
    verifier.update(Buffer.from(ch.challenge_hex, 'hex'));
    valid = verifier.verify(pubKey, Buffer.from(signature, 'base64'));
  } catch {
    valid = false;
  }

  if (!valid) {
    await audit({ actorType: 'MERCHANT', actorId: ch.merchant_id, action: 'BIOMETRIC_LOGIN_FAILED', result: 'DENIED', ip, deviceId });
    return fail(res, 401, 'BIOMETRIC_SIGNATURE_INVALID', 'La firma criptográfica biométrica no es válida.');
  }

  // CORE-14: validar estado de la cuenta ANTES de vincular el dispositivo o emitir sesiones.
  const merchantUser = await coreDb.get<{ phone: string | null; status: string | null }>(
    'SELECT u.phone, u.status FROM merchant_profiles m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?',
    ch.merchant_id
  );
  if (merchantUser?.status === 'DELETION_REQUESTED' || merchantUser?.status === 'CLOSED') {
    return fail(res, 403, 'ACCOUNT_CLOSED', 'Esta cuenta fue cerrada o está en proceso de eliminación.');
  }

  const device = await linkDevice(ch.merchant_id, deviceId, label, ip);
  if (device.revoked) return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');

  const session = await issueSession(ch.merchant_id, deviceId);
  const identityToken = await issueIdentityToken(ch.merchant_id, deviceId);
  const closedElsewhere = await revokeSessions(ch.merchant_id, { exceptDeviceId: deviceId });
  await revokeIdentityTokens(ch.merchant_id, deviceId);
  await revokeAllRefreshTokens(ch.merchant_id);
  const refreshToken = await issueRefreshToken(ch.merchant_id, deviceId);

  let dualBuyer: { buyer_id: string; buyer_token: string; full_name: string; status: string } | null = null;
  const p9 = String(merchantUser?.phone || '').replace(/\D/g, '').slice(-9);
  if (p9.length === 9) {
    const buyer = await coreDb.get<{ id: string; full_name: string; status: string; pin_locked_until: string | null }>(
      `SELECT id, full_name, status, pin_locked_until FROM buyer_profiles
       WHERE right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 9) = ? AND status <> 'CLOSED' LIMIT 1`,
      p9
    );
    const buyerLocked = buyer?.pin_locked_until && new Date(buyer.pin_locked_until) > new Date();
    if (buyer && !buyerLocked) {
      const bTok = randomToken(32);
      await coreDb.run(
        'UPDATE buyer_profiles SET access_token_hash = ?, token_expires_at = ? WHERE id = ?',
        sha256Hex(bTok),
        addHours(new Date(), 90 * 24).toISOString(),
        buyer.id
      );
      dualBuyer = { buyer_id: buyer.id, buyer_token: bTok, full_name: buyer.full_name, status: buyer.status };
    }
  }

  await audit({
    actorType: 'MERCHANT',
    actorId: ch.merchant_id,
    action: 'BIOMETRIC_LOGIN_OK',
    target: session.sessionId,
    result: 'OK',
    ip,
    deviceId,
    details: { sessions_closed_elsewhere: closedElsewhere }
  });

  res.status(201).json({
    access_token: session.accessToken,
    token_type: 'Bearer',
    expires_at: session.expiresAt,
    merchant_id: ch.merchant_id,
    identity_token: identityToken,
    refresh_token: refreshToken,
    profiles: ['EMPRENDEDOR'],
    accounts: dualBuyer ? ['COMMERCE', 'BUYER'] : ['COMMERCE'],
    provider: null,
    buyer: dualBuyer,
    biometric_verified: true,
    device: { new_device: device.isNew, cooldown_until: device.cooldownUntil ?? null }
  });
});
