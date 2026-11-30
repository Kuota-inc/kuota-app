// Sesión del comercio (PIN + dispositivo), confirmación con PIN, cambio de PIN,
// dispositivos vinculados, límites de cobro y alertas de seguridad.
import { Router, type Request, type Response } from 'express';
import { normalizeDoc } from '../security/identityDoc.js';
import { paymentsDb as db, db as coreDb } from '../db/client.js';
import { config, secrets } from '../security/config.js';
import { createPublicKey, createVerify } from 'node:crypto';
import { hashPin, hmac, pinProblem, randomId, randomToken, sha256Hex, verifyPin } from '../security/crypto.js';
import { audit } from '../security/audit.js';
import {
  checkPin,
  consumeStepUp,
  credentialFor,
  getDevice,
  getMerchant,
  grantStepUp,
  isValidDeviceId,
  issueSession,
  linkDevice,
  requireMerchant,
  resolveClaimedMerchant,
  issueIdentityToken,
  issueRefreshToken,
  rotateRefreshToken,
  revokeAllRefreshTokens,
  revokeRefreshFamilyByToken,
  merchantTokenRequired,
  revokeIdentityTokens,
  revokeSessions,
  setMerchantPinHash,
  verifyIdentityToken,
  stepUpRequired
} from '../security/auth.js';
import { closeAccount, closureBlockers } from '../services/accountClosure.js';
import { didit, diditRecoveryEnabled } from '../integrations/didit.js';
import { checkAndLogDiditSession } from '../security/diditGuard.js';
import { alertMerchant, alertProvider, recentAlerts } from '../security/events.js';
import { optionalIdempotent, rateLimit } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { effectiveLimits, usageToday, validLimitValues, type LimitValues } from '../security/limits.js';
import { addHours, addMinutes, formatLimaDateTime, formatSoles, nowIso } from '../security/time.js';

export const authRouter = Router();
export const paymentSecurityRouter = Router();

const authLimiter = rateLimit({ name: 'auth', windowMs: 60_000, max: 10 });

// Valida que el merchant_id del header siga existiendo en la DB (sin fallback a Carlos).
// La app lo llama al arrancar para detectar sesiones obsoletas después de un reset de DB.
authRouter.get('/me', async (req, res) => {
  const claimed = headerString(req, 'x-merchant-id');
  if (!claimed) return fail(res, 401, 'NOT_AUTHENTICATED', 'No hay sesión activa.');
  const merchant = await getMerchant(claimed);
  if (!merchant || merchant.closed_at) return fail(res, 404, 'SESSION_EXPIRED', 'La sesión expiró. Vuelve a iniciar sesión.');
  if (merchantTokenRequired() && !(await verifyIdentityToken(req, merchant.id))) {
    return fail(res, 401, 'MERCHANT_AUTH_REQUIRED', 'Tu sesión no es válida. Vuelve a iniciar sesión.');
  }
  res.json({ merchant_id: merchant.id, business_name: merchant.business_name });
});

// Estado del PIN del comercio (sin sesión: la app decide si pedirlo o crearlo).
authRouter.get('/pin/status', async (req, res) => {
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
authRouter.post('/pin/recover/start', authLimiter, async (req, res) => {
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
authRouter.post('/pin/recover/complete', authLimiter, async (req, res) => {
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

  // Verificar decisión Didit
  let decision;
  try {
    decision = await didit.getDecision(pending.diditSessionId);
  } catch {
    return fail(res, 503, 'DIDIT_UNAVAILABLE', 'No se pudo verificar tu identidad. Intenta de nuevo.');
  }

  if (decision.status !== 'APPROVED') {
    const actorId = pending.merchantId ?? pending.providerId ?? 'unknown';
    await audit({ actorType: 'MERCHANT', actorId, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DIDIT_NOT_APPROVED', didit_status: decision.status } });
    return fail(res, 403, 'IDENTITY_NOT_VERIFIED', 'La verificación de identidad no fue aprobada. Inténtalo de nuevo.');
  }
  // Exigir al menos una prueba de vida pasada
  const livenessOk = decision.liveness_checks?.some(c => c.status === 'passed' || c.status === 'APPROVED');
  if (!livenessOk) {
    return fail(res, 403, 'LIVENESS_FAILED', 'No se pudo confirmar la prueba de vida. Inténtalo de nuevo con mejor iluminación.');
  }

  pending.used = true;

  // --- Ruta proveedor ---
  if (pending.providerId) {
    const token = randomToken(32);
    await coreDb.run(
      'UPDATE provider_profiles SET pin_hash=?, access_token_hash=?, provider_token_expires_at=?, pin_failed_attempts=0, pin_locked_until=NULL WHERE id=?',
      hashPin(newPin), sha256Hex(token), addHours(new Date(), 90 * 24).toISOString(), pending.providerId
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
  await setMerchantPinHash(merchant.id, hashPin(newPin));
  await db.prepare('UPDATE merchant_credentials SET cooldown_until=? WHERE merchant_id=?').run(cooldownUntil, merchant.id);
  const closed = await revokeSessions(merchant.id);
  await revokeIdentityTokens(merchant.id);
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
authRouter.post('/pin/recover', authLimiter, async (_req, res) => {
  // Reemplazado por /pin/recover/start + /pin/recover/complete (P0-1: factor de posesión con Didit).
  return fail(res, 410, 'ENDPOINT_DEPRECATED', 'Usa /auth/pin/recover/start y /auth/pin/recover/complete.');
});
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function _legacyPinRecover(req: Request, res: Response) {
  const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const dni      = typeof req.body?.dni   === 'string' ? req.body.dni.trim()   : '';
  const newPin   = req.body?.new_pin;
  const deviceId = req.body?.device_id;
  const ip       = clientIp(req);

  if (!rawPhone || !dni) return fail(res, 422, 'MISSING_FIELDS', 'Se requiere teléfono y DNI.');
  const pinErr = pinProblem(newPin);
  if (pinErr) return fail(res, 422, 'PIN_WEAK', pinErr);
  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');

  const phone = rawPhone.startsWith('+51') ? rawPhone : `+51${rawPhone.replace(/\D/g, '').slice(-9)}`;

  // Buscar por teléfono completo (JOIN con users)
  let profile = await db.prepare(`
    SELECT m.id, m.dni FROM merchant_profiles m
    JOIN users u ON u.id = m.user_id
    WHERE u.phone = ?
    LIMIT 1
  `).get<{ id: string; dni: string | null }>(phone);

  // Fallback: estado inconsistente (user_id nunca se enlazó), buscar por merchant_profiles.phone
  if (!profile) {
    const short = phone.slice(3);
    if (short.length === 9) {
      profile = await db.prepare(`
        SELECT id, dni FROM merchant_profiles
        WHERE phone = ?
        ORDER BY (user_id IS NOT NULL) DESC
        LIMIT 1
      `).get<{ id: string; dni: string | null }>(short);
    }
  }

  // Misma respuesta si la cuenta no existe o el DNI no coincide: no revela qué teléfonos están registrados.
  const mismatch = () => fail(res, 403, 'DNI_MISMATCH', 'Los datos no coinciden. Verifica tu número y tu documento (DNI o carnet de extranjería).');
  if (!profile) {
    // ¿Es un proveedor? Se recupera con el DNI del representante legal registrado.
    const prov = await coreDb.get<{ id: string; legal_rep_dni: string | null }>(
      `SELECT id, legal_rep_dni FROM provider_profiles
       WHERE right(regexp_replace(coalesce(whatsapp, ''), '[^0-9]', '', 'g'), 9) = ? ORDER BY created_at DESC LIMIT 1`,
      phone.slice(-9)
    );
    if (!prov) return mismatch();
    if (recoverLocked(prov.id)) return fail(res, 429, 'RECOVERY_LOCKED', 'Demasiados intentos. Inténtalo de nuevo en 15 minutos.');
    if (!prov.legal_rep_dni || normalizeDoc(prov.legal_rep_dni) !== normalizeDoc(dni)) {
      recoverFailed(prov.id);
      await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DNI_MISMATCH', role: 'PROVIDER' } });
      return mismatch();
    }
    const token = randomToken(32);
    await coreDb.run(
      'UPDATE provider_profiles SET pin_hash = ?, access_token_hash = ?, provider_token_expires_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = ?',
      hashPin(newPin),
      sha256Hex(token),
      addHours(new Date(), 90 * 24).toISOString(),
      prov.id
    );
    recoverFailures.delete(prov.id);
    await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'PIN_RESET', result: 'OK', ip, deviceId, details: { method: 'DNI_RECOVERY', role: 'PROVIDER' } });
    alertProvider(prov.id, 'PIN_CHANGED', 'Restableciste tu PIN', 'Si no fuiste tú, escríbenos de inmediato.');
    return res.status(201).json({ role: 'PROVIDER', provider_id: prov.id, provider_token: token });
  }

  if (recoverLocked(profile.id)) {
    await audit({ actorType: 'MERCHANT', actorId: profile.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'RECOVERY_LOCKED' } });
    return fail(res, 429, 'RECOVERY_LOCKED', 'Demasiados intentos. Inténtalo de nuevo en 15 minutos.');
  }
  // DNI o carnet de extranjería: se compara el documento normalizado (mayúsculas, solo letras y dígitos).
  if (!profile.dni || normalizeDoc(profile.dni) !== normalizeDoc(dni)) {
    recoverFailed(profile.id);
    await audit({ actorType: 'MERCHANT', actorId: profile.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DNI_MISMATCH' } });
    return mismatch();
  }

  const merchant = await getMerchant(profile.id);
  if (!merchant) return mismatch();

  // Un dispositivo desvinculado no puede usar la recuperación para volver a entrar.
  const existing = await getDevice(merchant.id, deviceId);
  if (existing?.revoked_at) {
    await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'PIN_RESET', result: 'DENIED', ip, deviceId, details: { reason: 'DEVICE_REVOKED' } });
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta. Comunícate con Kuota por el WhatsApp oficial.');
  }

  const cooldownUntil = addHours(new Date(), config.cooldownHours).toISOString();
  await setMerchantPinHash(merchant.id, hashPin(newPin));
  await db.prepare('UPDATE merchant_credentials SET cooldown_until = ? WHERE merchant_id = ?').run(cooldownUntil, merchant.id);
  const closed = await revokeSessions(merchant.id);
  await revokeIdentityTokens(merchant.id);
  recoverFailures.delete(merchant.id);

  const label = typeof req.body?.device_label === 'string' ? req.body.device_label.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) : null;
  const device = await linkDevice(merchant.id, deviceId, label, ip);
  const session = await issueSession(merchant.id, deviceId);
  const identityToken = await issueIdentityToken(merchant.id, deviceId);
  await revokeAllRefreshTokens(merchant.id);
  const refreshToken = await issueRefreshToken(merchant.id, deviceId);
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'PIN_RESET', result: 'OK', ip, deviceId, details: { method: 'DNI_RECOVERY', sessions_closed: closed, cooldown_until: cooldownUntil } });
  await alertMerchant(
    merchant.id,
    'PIN_CHANGED',
    'Restableciste tu PIN con tu DNI',
    `Cerramos tus otras sesiones y tus límites estarán reducidos por ${config.cooldownHours} horas. Si no fuiste tú, escríbenos de inmediato.`
  );
  res.status(201).json({
    access_token: session.accessToken,
    token_type: 'Bearer',
    expires_at: session.expiresAt,
    merchant_id: merchant.id,
    identity_token: identityToken,
    refresh_token: refreshToken,
    device: { new_device: device.isNew, cooldown_until: device.cooldownUntil ?? null }
  });
}

// Abrir sesión: PIN + dispositivo. Sesión corta (15 min) ligada al dispositivo.
// Login de proveedores: mismo teléfono + PIN. Devuelve el id y un token NUEVO (el anterior deja de valer:
// una sola sesión por cuenta). Responde por sí mismo y devuelve true si el teléfono es de un proveedor.
async function providerLogin(req: Request, res: Response): Promise<boolean> {
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.replace(/[^0-9]/g, '').slice(-9) : '';
  if (phone.length !== 9) return false;
  const prov = await coreDb.get<{
    id: string; legal_name: string | null; kyc_status: string | null; pin_hash: string | null;
    pin_failed_attempts: number; pin_locked_until: string | null;
  }>(
    `SELECT id, legal_name, kyc_status, pin_hash, pin_failed_attempts, pin_locked_until FROM provider_profiles
     WHERE right(regexp_replace(coalesce(whatsapp, ''), '[^0-9]', '', 'g'), 9) = ? ORDER BY created_at DESC LIMIT 1`,
    phone
  );
  if (!prov) return false;
  const ip = clientIp(req);
  const now = new Date();
  if (prov.pin_locked_until && new Date(prov.pin_locked_until) > now) {
    const minutes = Math.ceil((new Date(prov.pin_locked_until).getTime() - now.getTime()) / 60_000);
    fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por varios intentos fallidos. Inténtalo en ${minutes} min.`, { locked_until: prov.pin_locked_until });
    return true;
  }
  if (!prov.pin_hash) {
    fail(res, 409, 'PIN_NOT_CONFIGURED', 'Tu registro no terminó: no llegaste a crear tu PIN. Regístrate de nuevo o escríbenos por WhatsApp.');
    return true;
  }
  const pin = req.body?.pin;
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin) || !verifyPin(pin, prov.pin_hash)) {
    const bumped = await coreDb.get<{ pin_failed_attempts: number }>(
      'UPDATE provider_profiles SET pin_failed_attempts = pin_failed_attempts + 1 WHERE id = ? RETURNING pin_failed_attempts',
      prov.id
    );
    const attempts = bumped?.pin_failed_attempts ?? prov.pin_failed_attempts + 1;
    if (attempts >= config.pinMaxAttempts) {
      const lockedUntil = addMinutes(now, config.pinLockMinutes).toISOString();
      await coreDb.run('UPDATE provider_profiles SET pin_failed_attempts = 0, pin_locked_until = ? WHERE id = ?', lockedUntil, prov.id);
      await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'PIN_LOCKED', result: 'DENIED', ip, details: { role: 'PROVIDER' } });
      alertProvider(prov.id, 'PIN_LOCKED', 'Tu PIN fue bloqueado', `Demasiados intentos fallidos. Bloqueado ${config.pinLockMinutes} min. Si no fuiste tú, contáctanos.`);
      fail(res, 423, 'PIN_LOCKED', `Bloqueamos el PIN por ${config.pinLockMinutes} min por varios intentos fallidos.`, { locked_until: lockedUntil });
      return true;
    }
    const left = config.pinMaxAttempts - attempts;
    fail(res, 401, 'PIN_INVALID', `PIN incorrecto. Te queda${left === 1 ? '' : 'n'} ${left} intento${left === 1 ? '' : 's'}.`, { attempts_left: left });
    return true;
  }
  const token = randomToken(32);
  await coreDb.run(
    'UPDATE provider_profiles SET access_token_hash = ?, provider_token_expires_at = ?, pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = ?',
    sha256Hex(token),
    addHours(new Date(), 90 * 24).toISOString(),
    prov.id
  );
  await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'SESSION_OPEN', result: 'OK', ip, details: { role: 'PROVIDER' } });
  res.status(201).json({
    role: 'PROVIDER',
    profiles: ['PROVIDER'],
    provider_id: prov.id,
    provider_token: token,
    business_name: prov.legal_name,
    kyc_status: prov.kyc_status
  });
  return true;
}

// Si el mismo teléfono también tiene perfil Provider y la clave coincide, se abre ese perfil con un token nuevo
// (así el cambio de perfil dentro de la app no vuelve a pedir la clave).
async function dualProviderLogin(phoneRaw: unknown, pin: unknown) {
  const phone = typeof phoneRaw === 'string' ? phoneRaw.replace(/[^0-9]/g, '').slice(-9) : '';
  if (phone.length !== 9 || typeof pin !== 'string') return null;
  const prov = await coreDb.get<{ id: string; legal_name: string | null; kyc_status: string | null; pin_hash: string | null }>(
    `SELECT id, legal_name, kyc_status, pin_hash FROM provider_profiles
     WHERE right(regexp_replace(coalesce(whatsapp, ''), '[^0-9]', '', 'g'), 9) = ? ORDER BY created_at DESC LIMIT 1`,
    phone
  );
  if (!prov?.pin_hash || !verifyPin(pin, prov.pin_hash)) return null;
  const token = randomToken(32);
  await coreDb.run('UPDATE provider_profiles SET access_token_hash = ?, provider_token_expires_at = ? WHERE id = ?', sha256Hex(token), addHours(new Date(), 90 * 24).toISOString(), prov.id);
  return { provider_id: prov.id, provider_token: token, business_name: prov.legal_name, kyc_status: prov.kyc_status };
}

authRouter.post('/sessions', authLimiter, async (req, res) => {
  const merchant = await resolveClaimedMerchant(req);
  if (!merchant) {
    if (await providerLogin(req, res)) return;
    return fail(res, 404, 'MERCHANT_NOT_FOUND', 'No encontramos una cuenta con ese número.');
  }
  const { device_id: deviceId } = req.body ?? {};
  if (!isValidDeviceId(deviceId)) return fail(res, 422, 'DEVICE_ID_INVALID', 'Identificador de dispositivo inválido.');
  const label = typeof req.body?.device_label === 'string' ? req.body.device_label.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) : null;
  const ip = clientIp(req);

  const existing = await getDevice(merchant.id, deviceId);
  if (existing?.revoked_at) {
    await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'SESSION_OPEN', result: 'DENIED', ip, deviceId, details: { reason: 'DEVICE_REVOKED' } });
    return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta. Comunícate con Kuota por el WhatsApp oficial.');
  }
  const check = await checkPin(merchant.id, req.body?.pin, { ip, deviceId, purpose: 'SESSION_OPEN' });
  if (!check.ok) return fail(res, check.status, check.code, check.message, check.extra);

  const device = await linkDevice(merchant.id, deviceId, label, ip);
  if (device.revoked) return fail(res, 403, 'DEVICE_REVOKED', 'Este dispositivo fue desvinculado de tu cuenta.');
  const session = await issueSession(merchant.id, deviceId);
  const identityToken = await issueIdentityToken(merchant.id, deviceId);
  // Una sola sesión por cuenta: entrar aquí cierra las sesiones y los tokens de cualquier otro dispositivo.
  const closedElsewhere = await revokeSessions(merchant.id, { exceptDeviceId: deviceId });
  await revokeIdentityTokens(merchant.id, deviceId);
  await revokeAllRefreshTokens(merchant.id);
  const refreshToken = await issueRefreshToken(merchant.id, deviceId);
  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'SESSION_OPEN', target: session.sessionId, result: 'OK', ip, deviceId, details: { new_device: device.isNew, sessions_closed_elsewhere: closedElsewhere } });
  const dual = await dualProviderLogin((merchant as { phone?: string | null }).phone ?? req.body?.phone, req.body?.pin);
  res.status(201).json({
    access_token: session.accessToken,
    token_type: 'Bearer',
    expires_at: session.expiresAt,
    merchant_id: merchant.id,
    identity_token: identityToken,
    refresh_token: refreshToken,
    profiles: dual ? ['EMPRENDEDOR', 'PROVIDER'] : ['EMPRENDEDOR'],
    provider: dual,
    device: { new_device: device.isNew, cooldown_until: device.cooldownUntil ?? null }
  });
});

// Cierra la sesión en todos los demás dispositivos (la de este sigue activa).
authRouter.post('/sessions/others/close', requireMerchant, async (req, res) => {
  const auth = req.auth!;
  const closed = await revokeSessions(auth.merchantId, { exceptDeviceId: auth.deviceId });
  await revokeIdentityTokens(auth.merchantId, auth.deviceId);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'SESSIONS_CLOSED_ELSEWHERE', result: 'OK', ip: clientIp(req), deviceId: auth.deviceId, details: { sessions_closed: closed } });
  res.json({ success: true, sessions_closed: closed });
});

authRouter.delete('/sessions/current', requireMerchant, async (req, res) => {
  const auth = req.auth!;
  await db.prepare('UPDATE merchant_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso(), auth.sessionId);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'SESSION_CLOSE', target: auth.sessionId, result: 'OK', ip: clientIp(req), deviceId: auth.deviceId });
  res.status(204).end();
});

// Refresh del identity token sin PIN: valida el refresh token, rota y emite uno nuevo.
// Si el refresh token fue reutilizado (ya estaba usado), se revoca toda la familia → forzar PIN.
authRouter.post('/token/refresh', authLimiter, async (req, res) => {
  const rawToken = typeof req.body?.refresh_token === 'string' ? req.body.refresh_token : null;
  if (!rawToken) return fail(res, 400, 'REFRESH_TOKEN_REQUIRED', 'Falta el refresh token.');
  const result = await rotateRefreshToken(rawToken);
  if (!result) return fail(res, 401, 'REFRESH_TOKEN_INVALID', 'El refresh token es inválido, expiró o fue revocado. Ingresa tu PIN para continuar.');
  const identityToken = await issueIdentityToken(result.merchantId, result.deviceId);
  await audit({ actorType: 'MERCHANT', actorId: result.merchantId, action: 'TOKEN_REFRESHED', result: 'OK', ip: clientIp(req), deviceId: result.deviceId });
  res.json({ identity_token: identityToken, refresh_token: result.newRefreshToken });
});

// Cierre de sesión de este teléfono: invalida su refresh token en el servidor. Siempre 204 (no revela si existía).
authRouter.post('/token/revoke', authLimiter, async (req, res) => {
  const rawToken = typeof req.body?.refresh_token === 'string' ? req.body.refresh_token : null;
  if (rawToken) {
    const revoked = await revokeRefreshFamilyByToken(rawToken);
    if (revoked) {
      await audit({ actorType: 'MERCHANT', actorId: revoked.merchantId, action: 'TOKEN_REVOKED', result: 'OK', ip: clientIp(req), deviceId: revoked.deviceId });
    }
  }
  res.status(204).end();
});

// Confirmación reforzada: PIN + resumen de la acción → permiso de un solo uso.
authRouter.post('/step-up', authLimiter, requireMerchant, async (req, res) => {
  const result = await grantStepUp(req, req.auth!, req.body?.pin, req.body?.action, req.body?.params);
  if (!result.ok) return fail(res, result.status, result.code, result.message, 'extra' in result ? result.extra : {});
  res.status(201).json({ step_up_token: result.token, expires_at: result.expiresAt, summary: result.summary, consent_id: result.consentId });
});

// Cambio de PIN: exige el PIN actual; cierra las demás sesiones y aplica enfriamiento.
authRouter.post('/pin/change', authLimiter, requireMerchant, async (req, res) => {
  const auth = req.auth!;
  const ip = clientIp(req);
  const check = await checkPin(auth.merchantId, req.body?.current_pin, { ip, deviceId: auth.deviceId, purpose: 'PIN_CHANGE' });
  if (!check.ok) return fail(res, check.status, check.code, check.message, check.extra);
  const newPin = req.body?.new_pin;
  const ownerRow = await coreDb.get<{ dni: string | null; phone: string | null }>(
    'SELECT dni, phone FROM merchant_profiles WHERE id = ?',
    auth.merchantId
  );
  const problem = pinProblem(newPin, { dni: ownerRow?.dni, phone: ownerRow?.phone });
  if (problem) return fail(res, 422, 'PIN_WEAK', problem);
  const cred = (await credentialFor(auth.merchantId))!;
  if (verifyPin(newPin, cred.pin_hash)) return fail(res, 422, 'PIN_UNCHANGED', 'El nuevo PIN debe ser distinto del actual.');

  const cooldownUntil = addHours(new Date(), config.cooldownHours).toISOString();
  await db.prepare('UPDATE merchant_credentials SET pin_hash = ?, pin_updated_at = ?, cooldown_until = ?, failed_attempts = 0, locked_until = NULL WHERE merchant_id = ?').run(
    hashPin(newPin),
    nowIso(),
    cooldownUntil,
    auth.merchantId
  );
  const closed = await revokeSessions(auth.merchantId, { exceptSessionId: auth.sessionId });
  await revokeIdentityTokens(auth.merchantId, auth.deviceId);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'PIN_CHANGED', result: 'OK', ip, deviceId: auth.deviceId, details: { sessions_closed: closed, cooldown_until: cooldownUntil } });
  await alertMerchant(
    auth.merchantId,
    'PIN_CHANGED',
    'Cambiaste tu PIN de seguridad',
    `Cerramos tus otras sesiones y tus límites estarán reducidos por ${config.cooldownHours} horas. Si no fuiste tú, escríbenos de inmediato.`
  );
  res.json({ success: true, sessions_closed: closed, cooldown_until: cooldownUntil });
});

// Baja de cuenta: primero qué la impide (para mostrarlo antes de pedir el PIN)…
authRouter.get('/account/closure-check', requireMerchant, async (req, res) => {
  const blockers = await closureBlockers(req.auth!.merchantId);
  res.json({ can_close: blockers.length === 0, blockers });
});

// …y luego el cierre, confirmado con el PIN. Anonimiza los datos personales y conserva lo que la ley obliga.
authRouter.post('/account/close', authLimiter, requireMerchant, async (req, res) => {
  const auth = req.auth!;
  const ip = clientIp(req);
  if (req.body?.confirm !== true) return fail(res, 422, 'CONFIRM_REQUIRED', 'Confirma que quieres cerrar tu cuenta.');
  const check = await checkPin(auth.merchantId, req.body?.current_pin, { ip, deviceId: auth.deviceId, purpose: 'ACCOUNT_CLOSE' });
  if (!check.ok) return fail(res, check.status, check.code, check.message, check.extra);
  const blockers = await closureBlockers(auth.merchantId);
  if (blockers.length > 0) {
    await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'ACCOUNT_CLOSE', result: 'DENIED', ip, deviceId: auth.deviceId, details: { blockers: blockers.map((b) => b.code) } });
    return fail(res, 409, 'ACCOUNT_HAS_OBLIGATIONS', 'Todavía no puedes cerrar tu cuenta.', { blockers });
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 200) || null : null;
  const closed = await closeAccount(auth.merchantId, reason);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'ACCOUNT_CLOSE', result: 'OK', ip, deviceId: auth.deviceId });
  res.json({ success: true, closed_at: closed?.closedAt ?? null });
});

// P1-3: Congelamiento inmediato de la propia cuenta por el usuario (comercio o proveedor).
// En caso de robo o extravío del celular, o sospecha de compromiso, el titular puede congelar
// su cuenta desde cualquier sesión abierta: revoca todas las sesiones, tokens de identidad y
// refresh tokens, y bloquea el PIN hasta que restablezca el acceso con prueba de vida (Didit).
authRouter.post('/freeze', authLimiter, async (req, res) => {
  const ip = clientIp(req);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : 'USER_REQUESTED';
  const freezeUntil = addHours(new Date(), 24 * 365).toISOString();

  // ¿Es un proveedor autenticado con X-Provider-Id + X-Provider-Token?
  const providerId = headerString(req, 'x-provider-id');
  const providerToken = headerString(req, 'x-provider-token');
  if (providerId && providerToken) {
    const prov = await coreDb.get<{ id: string; user_id: string | null; access_token_hash: string | null; provider_token_expires_at: string | null }>(
      'SELECT id, user_id, access_token_hash, provider_token_expires_at FROM provider_profiles WHERE id = ?',
      providerId
    );
    const tokenOk =
      !!prov?.access_token_hash &&
      prov.access_token_hash.length === sha256Hex(providerToken).length &&
      Buffer.from(prov.access_token_hash).equals(Buffer.from(sha256Hex(providerToken)));
    const fresh = !prov?.provider_token_expires_at || new Date(prov.provider_token_expires_at) > new Date();
    if (!tokenOk || !fresh) {
      return fail(res, 401, 'PROVIDER_AUTH_REQUIRED', 'No pudimos validar tu sesión de proveedor.');
    }
    await coreDb.run(
      'UPDATE provider_profiles SET access_token_hash = NULL, provider_token_expires_at = NULL, pin_locked_until = ? WHERE id = ?',
      freezeUntil,
      prov.id
    );
    let closed = 0;
    if (prov.user_id) {
      const linkedMerchant = await coreDb.get<{ id: string }>('SELECT id FROM merchant_profiles WHERE user_id = ?', prov.user_id);
      if (linkedMerchant) {
        closed = await revokeSessions(linkedMerchant.id);
        await revokeIdentityTokens(linkedMerchant.id);
        await revokeAllRefreshTokens(linkedMerchant.id);
        await db.prepare('UPDATE merchant_credentials SET locked_until = ? WHERE merchant_id = ?').run(freezeUntil, linkedMerchant.id);
      }
    }
    await audit({ actorType: 'MERCHANT', actorId: prov.id, action: 'ACCOUNT_FROZEN', result: 'OK', ip, details: { role: 'PROVIDER', reason, sessions_closed: closed } });
    alertProvider(prov.id, 'ACCOUNT_FROZEN', 'Congelaste tu cuenta Kuota', 'Cerramos todas tus sesiones y bloqueamos el acceso. Para reactivarla usa "¿Olvidé mi PIN?" con verificación de identidad.');
    return res.json({ frozen: true, role: 'PROVIDER', provider_id: prov.id, sessions_closed: closed, frozen_until: freezeUntil });
  }

  // Comercio: acepta sesión corta (Bearer) o token de identidad del dispositivo (X-Merchant-Id + X-Merchant-Token + X-Device-Id).
  let merchantId: string | null = null;
  let deviceId: string | undefined = headerString(req, 'x-device-id') || undefined;
  const authHeader = headerString(req, 'authorization');
  if (authHeader?.startsWith('Bearer ')) {
    let passed = false;
    await requireMerchant(req, res, () => { passed = true; });
    if (!passed) return;
    merchantId = req.auth!.merchantId;
    deviceId = req.auth!.deviceId;
  } else {
    const claimed = headerString(req, 'x-merchant-id');
    if (!claimed || !(await verifyIdentityToken(req, claimed))) {
      return fail(res, 401, 'SESSION_REQUIRED', 'Inicia sesión o envía tu credencial de dispositivo para congelar la cuenta.');
    }
    merchantId = claimed;
  }

  const closed = await revokeSessions(merchantId);
  await revokeIdentityTokens(merchantId);
  await revokeAllRefreshTokens(merchantId);
  await db.prepare('UPDATE merchant_credentials SET locked_until = ? WHERE merchant_id = ?').run(freezeUntil, merchantId);
  await coreDb.run("UPDATE credit_lines SET status = 'FROZEN' WHERE merchant_id = ?", merchantId);
  // Si el mismo usuario tiene perfil Proveedor enlazado, congelarlo también.
  const merchantRow = await coreDb.get<{ user_id: string | null }>('SELECT user_id FROM merchant_profiles WHERE id = ?', merchantId);
  if (merchantRow?.user_id) {
    await coreDb.run(
      'UPDATE provider_profiles SET access_token_hash = NULL, provider_token_expires_at = NULL, pin_locked_until = ? WHERE user_id = ?',
      freezeUntil,
      merchantRow.user_id
    );
  }
  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'ACCOUNT_FROZEN', result: 'OK', ip, deviceId, details: { reason, sessions_closed: closed } });
  await alertMerchant(
    merchantId,
    'ACCOUNT_FROZEN',
    'Congelaste tu cuenta Kuota',
    'Cerramos todas tus sesiones, bloqueamos el PIN y pausamos tu línea de crédito. Para reactivar tu cuenta usa "¿Olvidé mi PIN?" con verificación biométrica.'
  );
  res.json({ frozen: true, role: 'MERCHANT', merchant_id: merchantId, sessions_closed: closed, frozen_until: freezeUntil });
});

// ------------------------------------------------ P1-5: biometría verificada en el servidor
// Registro de llave pública EC P-256 del Keystore de Android y reto firmado por acción.
// La app pide un reto, lo firma con su clave biométrica y el servidor verifica la firma.

authRouter.post('/biometric-key', requireMerchant, async (req, res) => {
  const { merchantId, deviceId } = req.auth!;
  const publicKey = typeof req.body?.publicKey === 'string' ? req.body.publicKey.trim() : '';
  if (!publicKey) return fail(res, 422, 'BIOMETRIC_KEY_REQUIRED', 'Falta la llave pública biométrica.');
  try {
    createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return fail(res, 422, 'BIOMETRIC_KEY_INVALID', 'La llave pública no es válida (debe ser SPKI DER base64).');
  }
  const ip = clientIp(req);
  await db.prepare("UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL").run(nowIso(), merchantId, deviceId);
  await db.prepare('INSERT INTO biometric_keys (id, merchant_id, device_id, public_key_spki, registered_at) VALUES (?, ?, ?, ?, ?)').run(
    randomId('bk', 8), merchantId, deviceId, publicKey, nowIso()
  );
  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'BIOMETRIC_KEY_REGISTERED', result: 'OK', ip, deviceId });
  res.json({ ok: true });
});

authRouter.get('/biometric-challenge', requireMerchant, async (req, res) => {
  const { merchantId, deviceId } = req.auth!;
  const keyRow = await db.prepare("SELECT id FROM biometric_keys WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL LIMIT 1").get(merchantId, deviceId) as { id: string } | undefined;
  if (!keyRow) return fail(res, 404, 'BIOMETRIC_KEY_NOT_FOUND', 'No hay llave biométrica registrada en este dispositivo.');
  const challengeId = randomId('bc', 8);
  const challengeHex = randomToken(32);
  const expiresAt = addMinutes(new Date(), 5).toISOString();
  await db.prepare('INSERT INTO biometric_challenges (id, merchant_id, device_id, challenge_hex, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    challengeId, merchantId, deviceId, challengeHex, expiresAt
  );
  res.json({ challengeId, challenge: challengeHex, expiresAt });
});

authRouter.post('/biometric-verify', requireMerchant, async (req, res) => {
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
  await db.prepare("UPDATE biometric_challenges SET used_at = ? WHERE id = ?").run(nowIso(), challengeId);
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

// ------------------------------------------------ /merchants/me/payments/...
paymentSecurityRouter.use(requireMerchant);

paymentSecurityRouter.get('/limits', async (req, res) => {
  const merchant = (await getMerchant(req.auth!.merchantId))!;
  res.json({ ...await effectiveLimits(merchant, req.auth!.deviceId), usage_today: await usageToday(merchant.id) });
});

// Bajar un límite rige de inmediato; subirlo exige PIN y entra en vigor tras la espera.
paymentSecurityRouter.put('/limits', optionalIdempotent, async (req, res) => {
  const auth = req.auth!;
  const merchant = (await getMerchant(auth.merchantId))!;
  const requested = validLimitValues(req.body);
  if (!requested) return fail(res, 422, 'LIMITS_INVALID', 'Ingresa montos y cantidades válidos.');
  const current = await effectiveLimits(merchant, auth.deviceId);
  const max = current.tier_max;
  if (requested.per_tx_cents > max.per_tx_cents || requested.daily_cents > max.daily_cents || requested.daily_count > max.daily_count) {
    return fail(res, 422, 'ABOVE_TIER', `Tu nivel ${current.tier_label} permite hasta ${formatSoles(max.per_tx_cents)} por cobro y ${formatSoles(max.daily_cents)} por día. Completa la verificación ampliada para subirlos.`, { tier_max: max });
  }
  if (requested.per_tx_cents > requested.daily_cents) {
    return fail(res, 422, 'LIMITS_INCONSISTENT', 'El límite por cobro no puede ser mayor que el diario.');
  }
  const own = current.own;
  const keys: (keyof LimitValues)[] = ['per_tx_cents', 'daily_cents', 'daily_count'];
  const raises = keys.filter((k) => requested[k] > own[k]);
  const now = new Date();

  let consentId: string | null = null;
  if (raises.length) {
    consentId = await consumeStepUp(req, 'RAISE_LIMITS', { ...requested });
    if (!consentId) return stepUpRequired(res, 'RAISE_LIMITS', { ...requested });
  }
  // Las bajas se aplican ya; las subidas quedan pendientes con fecha de vigencia.
  const immediate: LimitValues = {
    per_tx_cents: Math.min(requested.per_tx_cents, own.per_tx_cents),
    daily_cents: Math.min(requested.daily_cents, own.daily_cents),
    daily_count: Math.min(requested.daily_count, own.daily_count)
  };
  const effectiveAt = raises.length ? addHours(now, config.limitRaiseDelayHours).toISOString() : null;
  await db.prepare(`
    INSERT INTO merchant_limit_settings (merchant_id, per_tx_cents, daily_cents, daily_count, pending_json, pending_effective_at, updated_at)
    VALUES (@m, @per_tx_cents, @daily_cents, @daily_count, @pending, @effective_at, @now)
    ON CONFLICT(merchant_id) DO UPDATE SET
      per_tx_cents = excluded.per_tx_cents, daily_cents = excluded.daily_cents, daily_count = excluded.daily_count,
      pending_json = excluded.pending_json, pending_effective_at = excluded.pending_effective_at, updated_at = excluded.updated_at
  `).run({ m: merchant.id, ...immediate, pending: raises.length ? JSON.stringify(requested) : null, effective_at: effectiveAt, now: now.toISOString() });

  await audit({ actorType: 'MERCHANT', actorId: merchant.id, action: 'LIMITS_CHANGED', result: 'OK', ip: clientIp(req), deviceId: auth.deviceId, details: { requested, applied_now: immediate, raise_effective_at: effectiveAt, consent_id: consentId } });
  await alertMerchant(
    merchant.id,
    'LIMITS_CHANGED',
    raises.length ? 'Pediste subir tus límites de cobro' : 'Bajaste tus límites de cobro',
    raises.length
      ? `Si no fuiste tú, cancélalas desde Perfil › Límites de cobro. Rigen desde el ${formatLimaDateTime(effectiveAt!)}`
      : 'El cambio ya está activo.'
  );
  res.json({ ...await effectiveLimits(merchant, auth.deviceId), usage_today: await usageToday(merchant.id) });
});

// Cancelar una subida pendiente (protege: no requiere PIN).
paymentSecurityRouter.delete('/limits/pending', async (req, res) => {
  const auth = req.auth!;
  await db.prepare('UPDATE merchant_limit_settings SET pending_json = NULL, pending_effective_at = NULL, updated_at = ? WHERE merchant_id = ?').run(nowIso(), auth.merchantId);
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'LIMITS_RAISE_CANCELLED', result: 'OK', ip: clientIp(req), deviceId: auth.deviceId });
  const merchant = (await getMerchant(auth.merchantId))!;
  res.json({ ...await effectiveLimits(merchant, auth.deviceId), usage_today: await usageToday(merchant.id) });
});

paymentSecurityRouter.get('/devices', async (req, res) => {
  const auth = req.auth!;
  const rows = await db
    .prepare('SELECT device_id, label, first_seen_at, last_seen_at, cooldown_until FROM merchant_devices WHERE merchant_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC')
    .all(auth.merchantId) as { device_id: string; label: string | null; first_seen_at: string; last_seen_at: string; cooldown_until: string | null }[];
  res.json({
    data: rows.map((d) => ({
      // Para mostrar basta el sufijo; `ref` sirve para desvincular (el actual no se desvincula).
      id_suffix: d.device_id.slice(-6),
      ref: d.device_id === auth.deviceId ? 'current' : d.device_id,
      label: d.label ?? 'Dispositivo',
      current: d.device_id === auth.deviceId,
      first_seen_at: d.first_seen_at,
      last_seen_at: d.last_seen_at,
      cooldown_until: d.cooldown_until && new Date(d.cooldown_until) > new Date() ? d.cooldown_until : null
    }))
  });
});

// Desvincular otro dispositivo: cierra sus sesiones (cierre remoto). Exige PIN.
paymentSecurityRouter.delete('/devices/:deviceId', async (req, res) => {
  const auth = req.auth!;
  const deviceId = req.params.deviceId;
  if (deviceId === 'current' || deviceId === auth.deviceId) {
    return fail(res, 409, 'CANNOT_REVOKE_CURRENT', 'No puedes desvincular el dispositivo que estás usando.');
  }
  const device = isValidDeviceId(deviceId) ? await getDevice(auth.merchantId, deviceId) : null;
  if (!device || device.revoked_at) return fail(res, 404, 'DEVICE_NOT_FOUND', 'Dispositivo no encontrado.');
  const consentId = await consumeStepUp(req, 'REVOKE_DEVICE', { device_id: deviceId });
  if (!consentId) return stepUpRequired(res, 'REVOKE_DEVICE', { device_id: deviceId });
  await db.prepare('UPDATE merchant_devices SET revoked_at = ? WHERE merchant_id = ? AND device_id = ?').run(nowIso(), auth.merchantId, deviceId);
  const closed = await revokeSessions(auth.merchantId, { deviceId });
  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'DEVICE_REVOKED', target: deviceId, result: 'OK', ip: clientIp(req), deviceId: auth.deviceId, details: { sessions_closed: closed, consent_id: consentId } });
  await alertMerchant(auth.merchantId, 'DEVICE_REVOKED', 'Desvinculaste un dispositivo', `${device.label ?? 'El dispositivo'} ya no puede operar tu cuenta.`);
  res.json({ success: true, sessions_closed: closed });
});

paymentSecurityRouter.get('/alerts', async (req, res) => {
  res.json({ data: await recentAlerts(req.auth!.merchantId) });
});
