// Recuperación de acceso: estado del PIN, recuperación con Didit (prueba de vida) y recuperación por OTP.
import { Router } from 'express';
import { normalizeDoc } from '../../security/identityDoc.js';
import { paymentsDb as db, db as coreDb } from '../../db/client.js';
import { config, isProductionEnv } from '../../security/config.js';
import { sendOtpMessage, ServiceQuotaError } from '../../integrations/messaging.js';
import { checkOtpSendAllowed, logOtpSend } from '../../services/otpGuard.service.js';
import { randomInt } from 'node:crypto';
import { hashPin, pinProblem, randomId, randomToken, safeEqual, sha256Hex } from '../../security/crypto.js';
import { audit } from '../../security/audit.js';
import {
  credentialFor,
  getDevice,
  getMerchant,
  isMerchantAccountClosed,
  isValidDeviceId,
  issueSession,
  linkDevice,
  resolveClaimedMerchant,
  issueIdentityToken,
  issueRefreshToken,
  revokeAllRefreshTokens,
  revokeIdentityTokens,
  revokeSessions,
  setMerchantPinHash
} from '../../security/auth.js';
import { didit, diditRecoveryEnabled } from '../../integrations/didit.js';
import { checkAndLogDiditSession } from '../../security/diditGuard.js';
import { alertMerchant, alertProvider } from '../../security/events.js';
import { clientIp, fail } from '../../security/http.js';
import { addHours, addMinutes, nowIso } from '../../security/time.js';
import { authLimiter } from './limiters.js';

/**
 * El código OTP solo puede viajar en la respuesta fuera de producción. Ni sandbox ni ninguna otra
 * bandera lo habilitan en producción: si el canal real no entrega, se responde error y se audita.
 * sandboxEnabled se recibe para dejar explícito que NO participa de la decisión.
 */
export function shouldExposeOtpCode(ctx: { nodeEnv?: string; isProd: boolean; sandboxEnabled: boolean }): boolean {
  void ctx.sandboxEnabled;
  if (ctx.isProd || ctx.nodeEnv === 'production') return false;
  return true;
}

export const pinRecoveryRouter = Router();

// Estado del PIN del comercio (sin sesión: la app decide si pedirlo o crearlo).
pinRecoveryRouter.get('/pin/status', async (req, res) => {
  const merchant = await resolveClaimedMerchant(req);
  if (!merchant) return fail(res, 404, 'MERCHANT_NOT_FOUND', 'Comercio no encontrado.');
  const cred = await credentialFor(merchant.id);
  res.json({
    configured: !!cred,
    locked_until: cred?.locked_until && new Date(cred.locked_until) > new Date() ? cred.locked_until : null
  });
});

// Fallos de DNI por cuenta: sin esto, el DNI (semipúblico) se podría adivinar sin límite
// cambiando de IP. En memoria, igual que el limitador por IP.
const recoverFailures = new Map<string, { count: number; resetAt: number }>();
const RECOVER_MAX_FAILURES = 5;
const RECOVER_WINDOW_MS = 15 * 60_000;
const recoverLocked = (id: string) => {
  const f = recoverFailures.get(id);
  return !!f && f.resetAt > Date.now() && f.count >= RECOVER_MAX_FAILURES;
};
const recoverFailed = (id: string) => {
  const now = Date.now();
  const f = recoverFailures.get(id);
  if (!f || f.resetAt <= now) recoverFailures.set(id, { count: 1, resetAt: now + RECOVER_WINDOW_MS });
  else f.count += 1;
};

// Recuperaciones Didit pendientes: token → { merchantId, providerId, diditSessionId, dni, expiresAt, used }
interface PendingRecovery {
  merchantId: string | null;
  providerId: string | null;
  dni: string;
  diditSessionId: string;
  expiresAt: number;
  used: boolean;
}
const pendingRecoveries = new Map<string, PendingRecovery>();
const RECOVERY_TTL_MS = 15 * 60_000;

// Recuperar acceso paso 1: verifica teléfono + DNI → crea sesión Didit → devuelve URL.
pinRecoveryRouter.post('/pin/recover/start', authLimiter, async (req, res) => {
  const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const dni      = typeof req.body?.dni   === 'string' ? req.body.dni.trim()   : '';
  const ip       = clientIp(req);

  if (!rawPhone || !dni) return fail(res, 422, 'MISSING_FIELDS', 'Se requiere teléfono y DNI.');
  if (!diditRecoveryEnabled()) return fail(res, 503, 'DIDIT_UNAVAILABLE', 'El servicio de verificación no está disponible. Intenta más tarde.');

  const phone = rawPhone.startsWith('+51') ? rawPhone : `+51${rawPhone.replace(/\D/g, '').slice(-9)}`;

  let merchantId: string | null = null;
  let providerId: string | null = null;

  let profile = await db.prepare(`
    SELECT m.id, m.dni FROM merchant_profiles m
    JOIN users u ON u.id = m.user_id WHERE u.phone = ? LIMIT 1
  `).get<{ id: string; dni: string | null }>(phone);
  if (!profile) {
    const short = phone.slice(3);
    if (short.length === 9)
      profile = await db.prepare(`SELECT id, dni FROM merchant_profiles WHERE phone = ? ORDER BY (user_id IS NOT NULL) DESC LIMIT 1`).get<{ id: string; dni: string | null }>(short);
  }

  const mismatch = () => fail(res, 403, 'DNI_MISMATCH', 'Los datos no coinciden. Verifica tu número y tu documento.');

  if (!profile) {
    const prov = await coreDb.get<{ id: string; legal_rep_dni: string | null }>(
      `SELECT id, legal_rep_dni FROM provider_profiles WHERE right(regexp_replace(coalesce(whatsapp,''),'[^0-9]','','g'),9)=? ORDER BY created_at DESC LIMIT 1`,
      phone.slice(-9)
    );
    if (!prov) return mismatch();
    if (recoverLocked(prov.id)) return fail(res, 429, 'RECOVERY_LOCKED', 'Demasiados intentos. Inténtalo de nuevo en 15 minutos.');
    if (!prov.legal_rep_dni || normalizeDoc(prov.legal_rep_dni) !== normalizeDoc(dni)) {
      recoverFailed(prov.id);
      await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId: req.body?.device_id, details: { reason: 'DNI_MISMATCH', role: 'PROVIDER', step: 'start' } });
      return mismatch();
    }
    providerId = prov.id;
  } else {
    if (recoverLocked(profile.id)) return fail(res, 429, 'RECOVERY_LOCKED', 'Demasiados intentos. Inténtalo de nuevo en 15 minutos.');
    if (!profile.dni || normalizeDoc(profile.dni) !== normalizeDoc(dni)) {
      recoverFailed(profile.id);
      await audit({ actorType: 'MERCHANT', actorId: profile.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId: req.body?.device_id, details: { reason: 'DNI_MISMATCH', step: 'start' } });
      return mismatch();
    }
    merchantId = profile.id;
  }

  // P0-8: tope de gasto en Didit antes de crear la sesión de recuperación.
  const recoveryActorKey = 'recovery:' + (merchantId ?? providerId ?? 'unknown');
  await checkAndLogDiditSession(recoveryActorKey, 'RECOVERY');

  const recoveryToken = randomToken(32);
  const session = await didit.createRecoverySession({
    vendor_data: recoveryToken,
    expected_details: { document_number: normalizeDoc(dni) },
    language: 'es'
  });

  pendingRecoveries.set(recoveryToken, {
    merchantId,
    providerId,
    dni: normalizeDoc(dni),
    diditSessionId: session.session_id,
    expiresAt: Date.now() + RECOVERY_TTL_MS,
    used: false
  });

  const actorId = merchantId ?? providerId ?? 'unknown';
  await audit({ actorType: 'MERCHANT', actorId, action: 'PIN_RESET', result: 'OK', ip, deviceId: req.body?.device_id, details: { step: 'start', didit_session: session.session_id } });
  res.status(201).json({ recovery_token: recoveryToken, didit_url: session.url, expires_in: 900 });
});

// Recuperar acceso paso 2: comprueba decisión Didit → resetea PIN → emite sesión.
pinRecoveryRouter.post('/pin/recover/complete', authLimiter, async (req, res) => {
  const recoveryToken = typeof req.body?.recovery_token === 'string' ? req.body.recovery_token : '';
  const newPin        = req.body?.new_pin;
  const deviceId      = req.body?.device_id;
  const ip            = clientIp(req);

  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');

  const pending = recoveryToken ? pendingRecoveries.get(recoveryToken) : undefined;
  if (!pending || pending.used || pending.expiresAt < Date.now())
    return fail(res, 403, 'RECOVERY_TOKEN_INVALID', 'El enlace de recuperación expiró o ya fue usado. Vuelve a iniciar.');

  const pinErr = pinProblem(newPin, { dni: pending.dni });
  if (pinErr) return fail(res, 422, 'PIN_WEAK', pinErr);

  if (pending.merchantId && (await isMerchantAccountClosed(pending.merchantId))) {
    return fail(res, 403, 'ACCOUNT_CLOSED', 'Esta cuenta fue cerrada o está en proceso de eliminación.');
  }

  // CORE-05: reclamar token antes de la llamada externa para impedir redención concurrente (TOCTOU).
  pending.used = true;

  // Verificar decisión Didit
  let decision;
  try {
    decision = await didit.getDecision(pending.diditSessionId);
  } catch {
    pending.used = false;
    return fail(res, 503, 'DIDIT_UNAVAILABLE', 'No se pudo verificar tu identidad. Intenta de nuevo.');
  }

  if (decision.status !== 'APPROVED') {
    pending.used = false;
    const actorId = pending.merchantId ?? pending.providerId ?? 'unknown';
    await audit({ actorType: 'MERCHANT', actorId, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DIDIT_NOT_APPROVED', didit_status: decision.status } });
    return fail(res, 403, 'IDENTITY_NOT_VERIFIED', 'La verificación de identidad no fue aprobada. Inténtalo de nuevo.');
  }
  // Exigir prueba de vida aprobada y validación estricta de documento en producción (CORE-05 / P0-09).
  const livenessOk = decision.liveness_checks?.some(c => c.status === 'passed' || c.status === 'APPROVED');
  if (!livenessOk) {
    pending.used = false;
    return fail(res, 403, 'LIVENESS_FAILED', 'No se pudo confirmar la prueba de vida. Inténtalo de nuevo con mejor iluminación.');
  }
  const faceMatches = (decision as { face_matches?: Array<{ status?: string }> }).face_matches;
  if (Array.isArray(faceMatches) && faceMatches.length > 0 && !faceMatches.some((f) => f.status === 'passed' || f.status === 'APPROVED' || f.status === 'Approved')) {
    pending.used = false;
    return fail(res, 403, 'FACE_MATCH_FAILED', 'No pudimos confirmar la coincidencia facial con tu documento.');
  }
  const idDocs = (decision.id_verifications ?? [])
    .flatMap(d => [d.document_number, d.personal_number])
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim().toUpperCase());
  if (pending.dni && ((config.isProd && idDocs.length === 0) || (idDocs.length > 0 && !idDocs.includes(pending.dni.trim().toUpperCase())))) {
    pending.used = false;
    const actorId = pending.merchantId ?? pending.providerId ?? 'unknown';
    await audit({ actorType: 'MERCHANT', actorId, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: idDocs.length === 0 ? 'DIDIT_ID_MISSING' : 'DIDIT_DNI_MISMATCH' } });
    return fail(res, 403, 'IDENTITY_MISMATCH', 'El documento verificado no coincide con el titular de la cuenta.');
  }

  // --- Ruta proveedor ---
  if (pending.providerId) {
    const token = randomToken(32);
    await coreDb.run(
      'UPDATE provider_profiles SET pin_hash=?, access_token_hash=?, provider_token_expires_at=?, pin_failed_attempts=0, pin_locked_until=NULL WHERE id=?',
      await hashPin(newPin), sha256Hex(token), addHours(new Date(), 90 * 24).toISOString(), pending.providerId
    );
    recoverFailures.delete(pending.providerId);
    await audit({ actorType: 'MERCHANT', actorId: pending.providerId, action: 'PIN_RESET', result: 'OK', ip, deviceId, details: { method: 'DIDIT_LIVENESS', role: 'PROVIDER' } });
    alertProvider(pending.providerId, 'PIN_CHANGED', 'Restableciste tu PIN con verificación de identidad', 'Si no fuiste tú, escríbenos de inmediato.');
    return res.status(201).json({ role: 'PROVIDER', provider_id: pending.providerId, provider_token: token });
  }

  // --- Ruta comercio ---
  const merchant = await getMerchant(pending.merchantId!);
  if (!merchant) return fail(res, 404, 'MERCHANT_NOT_FOUND', 'Cuenta no encontrada.');

  const existing = await getDevice(merchant.id, deviceId);
  if (existing?.revoked_at) {
    await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DEVICE_REVOKED' } });
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta. Comunícate con Kuota por el WhatsApp oficial.');
  }

  const cooldownUntil = addHours(new Date(), config.cooldownHours).toISOString();
  await setMerchantPinHash(merchant.id, await hashPin(newPin));
  await db.prepare('UPDATE merchant_credentials SET cooldown_until=? WHERE merchant_id=?').run(cooldownUntil, merchant.id);
  const closed = await revokeSessions(merchant.id);
  await revokeIdentityTokens(merchant.id);
  await db.prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL').run(nowIso(), merchant.id);
  recoverFailures.delete(merchant.id);

  const label = typeof req.body?.device_label === 'string' ? req.body.device_label.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) : null;
  const device = await linkDevice(merchant.id, deviceId, label, ip);
  const sess   = await issueSession(merchant.id, deviceId);
  const identityToken = await issueIdentityToken(merchant.id, deviceId);
  await revokeAllRefreshTokens(merchant.id);
  const refreshToken = await issueRefreshToken(merchant.id, deviceId);
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'PIN_RESET', result: 'OK', ip, deviceId, details: { method: 'DIDIT_LIVENESS', sessions_closed: closed, cooldown_until: cooldownUntil } });
  await alertMerchant(merchant.id, 'PIN_CHANGED', 'Restableciste tu PIN con verificación de identidad',
    `Cerramos tus otras sesiones y tus límites estarán reducidos por ${config.cooldownHours} horas. Si no fuiste tú, escríbenos de inmediato.`);
  res.status(201).json({
    access_token: sess.accessToken, token_type: 'Bearer', expires_at: sess.expiresAt,
    merchant_id: merchant.id, identity_token: identityToken, refresh_token: refreshToken,
    device: { new_device: device.isNew, cooldown_until: device.cooldownUntil ?? null }
  });
});

// Recuperar acceso: verifica teléfono + DNI → resetea PIN → emite sesión.
// No requiere PIN actual; la identidad se prueba con el DNI del registro.
pinRecoveryRouter.post('/pin/recover', authLimiter, async (_req, res) => {
  // Reemplazado por /pin/recover/start + /pin/recover/complete (P0-1: factor de posesión con Didit).
  return fail(res, 410, 'ENDPOINT_DEPRECATED', 'Usa /auth/pin/recover/start y /auth/pin/recover/complete.');
});

// ── APK-056 · Recuperación de PIN por OTP (alternativa sin depender solo de Didit) ──────────────
pinRecoveryRouter.post('/pin/recover/otp/start', authLimiter, async (req, res) => {
  const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.replace(/\D/g, '') : '';
  const p9 = rawPhone.length === 11 && rawPhone.startsWith('51') ? rawPhone.slice(2) : rawPhone;
  if (!/^9\d{8}$/.test(p9)) {
    return fail(res, 422, 'PHONE_INVALID', 'Ingresa un celular peruano válido de 9 dígitos.');
  }
  const phone = `+51${p9}`;
  const ip = clientIp(req);
  const channel = req.body?.channel === 'SMS' ? 'SMS' : 'WHATSAPP';

  // Frente 2: topes por teléfono (60 s, 5/h, 10/día) y tope global diario en otp_send_log.
  const rate = await checkOtpSendAllowed(phone);
  if (!rate.allowed) {
    if (rate.retryAfterSec) res.setHeader('Retry-After', String(rate.retryAfterSec));
    return fail(res, rate.status ?? 429, rate.code ?? 'OTP_RATE_LIMITED', rate.message ?? 'Demasiados intentos de envío.');
  }

  const code = String(randomInt(100000, 1000000));
  const otpId = randomId('otp', 8);
  const expiresAt = addMinutes(new Date(), 10).toISOString();

  let delivery;
  try {
    delivery = await sendOtpMessage(phone, code, channel);
  } catch (err) {
    if (err instanceof ServiceQuotaError) {
      await logOtpSend({ phone, ip, purpose: 'PIN_RECOVER', provider: channel, delivered: false, simulated: false, errorCode: err.code });
      return fail(res, 429, err.code, err.message);
    }
    throw err;
  }

  await logOtpSend({
    phone,
    ip,
    purpose: 'PIN_RECOVER',
    provider: delivery.provider,
    delivered: delivery.delivered,
    simulated: delivery.simulated,
    errorCode: delivery.error_code ?? null
  });

  // En producción el código nunca sale en la respuesta y simulated:true jamás cuenta como entrega.
  if (isProductionEnv() && (!delivery.delivered || delivery.simulated)) {
    await audit({
      actorType: 'SYSTEM',
      action: 'PIN_RECOVERY_OTP_UNDELIVERED',
      result: 'FAILED',
      ip,
      details: { channel, provider: delivery.provider, simulated: delivery.simulated, error_code: delivery.error_code ?? null, phone: `+51 ••• ••• ${p9.slice(-3)}` }
    });
    return fail(res, 502, 'OTP_DELIVERY_FAILED', 'No pudimos enviar el código de recuperación. Escríbenos por el WhatsApp oficial de soporte.');
  }

  await coreDb
    .prepare(
      `INSERT INTO public.phone_otps (id, phone, purpose, code_hash, attempts, expires_at, created_at)
       VALUES (?, ?, 'PIN_RECOVER', ?, 0, ?, ?)`
    )
    .run(otpId, phone, sha256Hex(`${otpId}:${code}`), expiresAt, nowIso());

  const exposeCode = shouldExposeOtpCode({ nodeEnv: process.env.NODE_ENV, isProd: isProductionEnv(), sandboxEnabled: config.sandboxEnabled });
  res.status(201).json({
    otp_id: otpId,
    phone_masked: `+51 ••• ••• ${p9.slice(-3)}`,
    channel,
    delivered: delivery.delivered,
    simulated: delivery.simulated,
    delivery_provider: delivery.provider,
    expires_at: expiresAt,
    ...(exposeCode ? { dev_code: code } : {})
  });
});

pinRecoveryRouter.post('/pin/recover/otp/complete', authLimiter, async (req, res) => {
  const otpId = typeof req.body?.otp_id === 'string' ? req.body.otp_id.trim() : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
  const newPin = typeof req.body?.new_pin === 'string' ? req.body.new_pin : '';
  const deviceId = req.body?.device_id;
  const ip = clientIp(req);

  if (!otpId || code.length !== 6) return fail(res, 422, 'OTP_INVALID', 'Ingresa el código OTP de 6 dígitos.');
  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');

  const row = (await coreDb.prepare("SELECT * FROM public.phone_otps WHERE id = ? AND purpose = 'PIN_RECOVER'").get(otpId)) as
    | { id: string; phone: string; code_hash: string; attempts: number; expires_at: string; verified_at: string | null }
    | undefined;
  if (!row || row.verified_at) return fail(res, 404, 'OTP_NOT_FOUND', 'El código ya fue usado o no existe.');
  if (new Date(row.expires_at) < new Date()) return fail(res, 410, 'OTP_EXPIRED', 'El código expiró. Pide uno nuevo.');
  if (row.attempts >= 5) return fail(res, 429, 'OTP_LOCKED', 'Demasiados intentos incorrectos. Solicita otro código.');

  if (!safeEqual(row.code_hash, sha256Hex(`${row.id}:${code}`))) {
    await coreDb.prepare('UPDATE public.phone_otps SET attempts = attempts + 1 WHERE id = ? AND attempts < 5').run(row.id);
    return fail(res, 401, 'OTP_MISMATCH', 'Código incorrecto. Revisa tu WhatsApp o SMS.');
  }

  // Buscar Comercio y/o Comprador asociados al teléfono ANTES de mutar estado
  const shortPhone = row.phone.slice(3);
  let merchantProfile = (await coreDb
    .prepare('SELECT m.id, m.dni FROM public.merchant_profiles m JOIN public.users u ON u.id = m.user_id WHERE u.phone = ? LIMIT 1')
    .get(row.phone)) as { id: string; dni: string | null } | undefined;
  if (!merchantProfile) {
    merchantProfile = (await coreDb
      .prepare('SELECT id, dni FROM public.merchant_profiles WHERE phone = ? ORDER BY (user_id IS NOT NULL) DESC LIMIT 1')
      .get(shortPhone)) as { id: string; dni: string | null } | undefined;
  }
  const buyerProfile = (await coreDb
    .prepare("SELECT id FROM public.buyer_profiles WHERE phone = ? AND status <> 'CLOSED' LIMIT 1")
    .get(row.phone)) as { id: string } | undefined;

  if (!merchantProfile && !buyerProfile) {
    return fail(res, 404, 'ACCOUNT_NOT_FOUND', 'No encontramos ninguna cuenta registrada con ese celular.');
  }

  const pinErr = pinProblem(newPin, { dni: merchantProfile?.dni ?? null, phone: shortPhone });
  if (pinErr) return fail(res, 422, 'PIN_WEAK', pinErr);

  // H2: Verificar revocación de dispositivo y congelamiento de cuenta ANTES de consumir OTP o mutar buyer_profiles.
  if (merchantProfile) {
    const existing = await getDevice(merchantProfile.id, deviceId);
    if (existing?.revoked_at) {
      return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');
    }
    const cred = await credentialFor(merchantProfile.id);
    if (cred?.locked_until && new Date(cred.locked_until).getTime() > Date.now() + 30 * 86_400_000) {
      return fail(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada por seguridad. Reactívala con verificación biométrica Didit.');
    }
  }

  // Consumir OTP atómicamente para evitar replay concurrente.
  const otpClaimed = (
    await coreDb.prepare('UPDATE public.phone_otps SET verified_at = ? WHERE id = ? AND verified_at IS NULL AND attempts < 5').run(nowIso(), row.id)
  ).changes;
  if (otpClaimed !== 1) return fail(res, 404, 'OTP_NOT_FOUND', 'El código ya fue usado o expiró.');

  const accounts: ('COMMERCE' | 'BUYER')[] = [];
  let buyerPayload: Record<string, unknown> | undefined;
  if (buyerProfile) {
    const bToken = randomToken(32);
    await coreDb
      .prepare('UPDATE public.buyer_profiles SET pin_hash = ?, access_token_hash = ?, token_expires_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL, updated_at = ? WHERE id = ?')
      .run(await hashPin(newPin), sha256Hex(bToken), addHours(new Date(), 90 * 24).toISOString(), nowIso(), buyerProfile.id);
    accounts.push('BUYER');
    buyerPayload = { buyer_id: buyerProfile.id, buyer_token: bToken };
  }

  if (merchantProfile) {
    const merchant = await getMerchant(merchantProfile.id);
    if (merchant) {
      const existing = await getDevice(merchant.id, deviceId);
      if (existing?.revoked_at) {
        return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');
      }
      const cooldownUntil = addHours(new Date(), config.cooldownHours).toISOString();
      await setMerchantPinHash(merchant.id, await hashPin(newPin));
      await db.prepare('UPDATE merchant_credentials SET cooldown_until = ? WHERE merchant_id = ?').run(cooldownUntil, merchant.id);
      const closed = await revokeSessions(merchant.id);
      await revokeIdentityTokens(merchant.id);
      await db.prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL').run(nowIso(), merchant.id);
      const label = typeof req.body?.device_label === 'string' ? req.body.device_label.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) : null;
      const device = await linkDevice(merchant.id, deviceId, label, ip);
      const sess = await issueSession(merchant.id, deviceId);
      const identityToken = await issueIdentityToken(merchant.id, deviceId);
      await revokeAllRefreshTokens(merchant.id);
      const refreshToken = await issueRefreshToken(merchant.id, deviceId);
      accounts.unshift('COMMERCE');
      await audit({
        actorType: 'MERCHANT',
        actorId: merchant.id,
        action: 'PIN_RESET',
        result: 'OK',
        ip,
        deviceId,
        details: { method: 'OTP_FALLBACK', sessions_closed: closed }
      });
      await alertMerchant(
        merchant.id,
        'PIN_CHANGED',
        'Restableciste tu PIN mediante código OTP',
        'Cerramos tus otras sesiones por seguridad. Si no fuiste tú, escríbenos de inmediato.'
      );
      return res.status(201).json({
        access_token: sess.accessToken,
        token_type: 'Bearer',
        expires_at: sess.expiresAt,
        merchant_id: merchant.id,
        identity_token: identityToken,
        refresh_token: refreshToken,
        device: { new_device: device.isNew, cooldown_until: device.cooldownUntil ?? null },
        accounts,
        ...(buyerPayload ? { buyer: buyerPayload } : {})
      });
    }
  }

  return res.status(201).json({
    role: 'BUYER',
    accounts,
    buyer: buyerPayload
  });
});
