// Autenticación del comercio en Kuota Payments: PIN (hash + bloqueo), sesiones
// cortas ligadas al dispositivo, vinculación de dispositivos con enfriamiento,
// confirmación reforzada (step-up) por acción y registro de consentimiento.
import type { NextFunction, Request, Response } from 'express';
import { paymentsDb as db, db as coreDb } from '../db/client.js';
import { config, secrets } from './config.js';
import { canonicalJson, hmac, isPinHash, randomId, randomToken, safeEqual, sha256Hex, verifyPin } from './crypto.js';
import { audit } from './audit.js';
import { alertMerchant } from './events.js';
import { clientIp, fail, headerString, type MerchantAuth } from './http.js';
import { studioCookieValue } from './studioCookies.js';
import { addHours, addMinutes, formatSoles, nowIso } from './time.js';
import {
  redisDel,
  redisGetJson,
  redisGetString,
  redisIncr,
  redisSetJson,
  upstashRedisEnabled
} from '../integrations/upstashRedis.js';

const SESSION_CACHE_TTL_SEC = 45;
const merchantRevEpochKey = (merchantId: string) => `kuota:mrev:${merchantId}`;
const sessionCacheKey = (sid: string) => `kuota:sess:${sid}`;
const closedCacheKey = (merchantId: string) => `kuota:mclosed:${merchantId}`;

/**
 * Invalida en O(1) todas las sesiones y estado de cuenta cacheados en Upstash Redis para un comercio.
 * Garantiza 0 ms de latencia de revocación al cerrar sesión, revocar dispositivo, cambiar PIN o cerrar cuenta.
 */
export async function invalidateMerchantAuthCache(merchantId: string): Promise<void> {
  if (!merchantId || !upstashRedisEnabled()) return;
  await Promise.all([
    redisIncr(merchantRevEpochKey(merchantId), 86_400),
    redisDel(closedCacheKey(merchantId))
  ]).catch(() => {});
}

export interface MerchantRow {
  id: string;
  business_name: string | null;
  kyc_status: string | null;
  user_id: string | null;
  session_id: string | null;
  ruc: string | null;
  city: string | null;
}

/** Token público de la foto de perfil del comercio (null si no tiene). */
export async function getAvatarToken(merchantId: string): Promise<string | null> {
  const r = (await db.prepare('SELECT token FROM merchant_avatars WHERE merchant_id = ?').get(merchantId)) as { token: string } | undefined;
  return r?.token ?? null;
}

export async function getMerchant(id: string): Promise<MerchantRow | null> {
  return (await db.prepare('SELECT * FROM merchant_profiles WHERE id = ?').get(id) as MerchantRow | undefined) ?? null;
}

/**
 * Identidad del comercio ANTES de autenticarse. Prioridad:
 * 1. X-Merchant-Id header (dispositivo que ya inició sesión antes)
 * 2. body.phone → busca el perfil por teléfono (dispositivo nuevo o datos borrados)
 * 3. fallback demo mer_carlos
 * Lo que protege la cuenta es el PIN; el merchant_id solo identifica al titular.
 */
export async function resolveClaimedMerchant(req: Request): Promise<MerchantRow | null> {
  const claimed = headerString(req, 'x-merchant-id') || (typeof req.body?.merchant_id === 'string' ? req.body.merchant_id : '');
  if (claimed) {
    const merchant = await getMerchant(claimed);
    if (merchant) return merchant;
    // ID obsoleto (DB reseteada, cuenta eliminada): no devolver null, seguir con el teléfono.
  }

  // Buscar por users.phone (formato +51XXXXXXXXX) → merchant_profiles.user_id.
  // merchant_profiles.phone guarda solo 9 dígitos; users.phone guarda el número completo.
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  if (phone) {
    const row = await db.prepare(`
      SELECT m.id FROM merchant_profiles m
      JOIN users u ON u.id = m.user_id
      WHERE u.phone = ?
    `).get<{ id: string }>(phone);
    if (row?.id) return getMerchant(row.id);

    // Recuperación: si el JOIN falla (user_id no fue seteado por error de servidor
    // entre INSERT users y UPDATE merchant_profiles), buscar por merchant_profiles.phone
    // (9 dígitos), priorizando los que sí tienen user_id.
    const short = phone.startsWith('+51') ? phone.slice(3) : phone.replace(/\D/g, '').slice(-9);
    if (short.length === 9) {
      const row2 = await db.prepare(`
        SELECT id FROM merchant_profiles
        WHERE phone = ?
        ORDER BY (user_id IS NOT NULL) DESC
        LIMIT 1
      `).get<{ id: string }>(short);
      if (row2?.id) return getMerchant(row2.id);
    }
  }

  // En producción mer_carlos no existe (seed.ts es solo para dev).
  // Si no se encontró el comercio por teléfono, devolver null → 404 en el caller.
  // Un login con teléfono debe coincidir con ese teléfono: el comercio demo solo responde a peticiones sin teléfono.
  if (config.isProd || phone) return null;
  return getMerchant('mer_carlos');
}

const DEVICE_ID = /^[A-Za-z0-9_-]{16,64}$/;
export const isValidDeviceId = (v: unknown): v is string => typeof v === 'string' && DEVICE_ID.test(v);
export const isStudioDeviceId = (deviceId: string): boolean => deviceId.startsWith('studio-');
export type DeviceSessionScope = 'all' | 'studio' | 'mobile';

function deviceScopeSql(scope: DeviceSessionScope = 'all'): string {
  if (scope === 'studio') return " AND device_id LIKE 'studio-%'";
  if (scope === 'mobile') return " AND device_id NOT LIKE 'studio-%'";
  return '';
}

// ----------------------------------------------------------------- PIN

interface Credential {
  merchant_id: string;
  pin_hash: string;
  failed_attempts: number;
  locked_until: string | null;
  cooldown_until: string | null;
}

export async function credentialFor(merchantId: string): Promise<Credential | null> {
  const cred = await db.prepare('SELECT * FROM merchant_credentials WHERE merchant_id = ?').get(merchantId) as Credential | undefined;
  return cred ?? null;
}

/** Registra (o reemplaza) el PIN de cobro de un comercio; lo usa el onboarding. */
export async function setMerchantPinHash(merchantId: string, pinHash: string) {
  await db.run(
    `INSERT INTO merchant_credentials (merchant_id, pin_hash, pin_updated_at) VALUES (?, ?, ?)
     ON CONFLICT (merchant_id) DO UPDATE SET pin_hash = excluded.pin_hash, pin_updated_at = excluded.pin_updated_at,
       failed_attempts = 0, locked_until = NULL`,
    merchantId,
    pinHash,
    nowIso()
  );
}

export type PinCheck =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string; extra?: Record<string, unknown> };

export async function checkPin(merchantId: string, pin: unknown, ctx: { ip: string; deviceId?: string; purpose: string }): Promise<PinCheck> {
  const cred = await credentialFor(merchantId);
  const base = { actorType: 'MERCHANT' as const, actorId: merchantId, ip: ctx.ip, deviceId: ctx.deviceId };
  if (!cred) {
    return { ok: false, status: 409, code: 'PIN_NOT_CONFIGURED', message: 'Aún no configuraste tu PIN de seguridad.' };
  }
  const now = new Date();
  if (cred.locked_until && new Date(cred.locked_until) > now) {
    const minutes = Math.ceil((new Date(cred.locked_until).getTime() - now.getTime()) / 60_000);
    await audit({ ...base, action: 'PIN_CHECK', target: ctx.purpose, result: 'DENIED', details: { reason: 'LOCKED' } });
    return {
      ok: false,
      status: 423,
      code: 'PIN_LOCKED',
      message: `Bloqueamos el PIN por varios intentos fallidos. Inténtalo en ${minutes} min.`,
      extra: { locked_until: cred.locked_until }
    };
  }
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin) || !(await verifyPin(pin, cred.pin_hash))) {
    // Incremento atómico: intentos simultáneos no se pierden.
    const bumped = await db.get<{ failed_attempts: number }>(
      'UPDATE merchant_credentials SET failed_attempts = failed_attempts + 1 WHERE merchant_id = ? RETURNING failed_attempts',
      merchantId
    );
    const attempts = bumped?.failed_attempts ?? cred.failed_attempts + 1;
    if (attempts >= config.pinMaxAttempts) {
      const lockedUntil = addMinutes(now, config.pinLockMinutes).toISOString();
      await db.prepare('UPDATE merchant_credentials SET failed_attempts = 0, locked_until = ? WHERE merchant_id = ?').run(lockedUntil, merchantId);
      const knownDevice = ctx.deviceId ? await getDevice(merchantId, ctx.deviceId) : null;
      const unrecognizedDevice = !!(ctx.deviceId && (!knownDevice || knownDevice.revoked_at));
      await audit({ ...base, action: 'PIN_LOCKED', target: ctx.purpose, result: 'DENIED', details: { attempts, unrecognized_device: unrecognizedDevice } });
      await alertMerchant(
        merchantId,
        'PIN_LOCKED',
        unrecognizedDevice ? 'Alguien intentó tu PIN desde un dispositivo no reconocido' : 'Bloqueamos tu PIN por intentos fallidos',
        unrecognizedDevice
          ? 'Bloqueamos tu PIN tras 5 intentos fallidos desde un equipo nuevo o no vinculado. Si no fuiste tú, congela tu cuenta de inmediato.'
          : 'Si no fuiste tú, alguien intentó usar tu cuenta. Kuota nunca te pedirá tu PIN por WhatsApp ni por llamada.'
      );
      return {
        ok: false,
        status: 423,
        code: 'PIN_LOCKED',
        message: `Bloqueamos el PIN por ${config.pinLockMinutes} min por varios intentos fallidos.`,
        extra: { locked_until: lockedUntil }
      };
    }
    await audit({ ...base, action: 'PIN_CHECK', target: ctx.purpose, result: 'DENIED', details: { attempts } });
    const left = config.pinMaxAttempts - attempts;
    return {
      ok: false,
      status: 401,
      code: 'PIN_INVALID',
      message: `PIN incorrecto. Te queda${left === 1 ? '' : 'n'} ${left} intento${left === 1 ? '' : 's'}.`,
      extra: { attempts_left: left }
    };
  }
  if (cred.failed_attempts > 0 || cred.locked_until) {
    await db.prepare('UPDATE merchant_credentials SET failed_attempts = 0, locked_until = NULL WHERE merchant_id = ?').run(merchantId);
  }
  return { ok: true };
}

// ----------------------------------------------------------- dispositivos

interface DeviceRow {
  merchant_id: string;
  device_id: string;
  label: string | null;
  first_seen_at: string;
  last_seen_at: string;
  cooldown_until: string | null;
  revoked_at: string | null;
}

export async function getDevice(merchantId: string, deviceId: string): Promise<DeviceRow | null> {
  return (
    (await db.prepare('SELECT * FROM merchant_devices WHERE merchant_id = ? AND device_id = ?').get(merchantId, deviceId) as
      | DeviceRow
      | undefined) ?? null
  );
}

/** Vincula el dispositivo. Uno nuevo (si ya hay otro) entra en enfriamiento con límites reducidos. */
export function linkDevice(merchantId: string, deviceId: string, label: string | null, ip: string) {
  // Serializado por comercio: dos primeros ingresos simultáneos no se saltan el enfriamiento.
  return db.tx(async () => {
    await db.lock(`devices:${merchantId}`);
    return linkDeviceLocked(merchantId, deviceId, label, ip);
  });
}

async function linkDeviceLocked(merchantId: string, deviceId: string, label: string | null, ip: string) {
  const existing = await getDevice(merchantId, deviceId);
  const now = new Date();
  if (existing) {
    if (existing.revoked_at) return { revoked: true as const };
    await db.prepare('UPDATE merchant_devices SET last_seen_at = ?, label = COALESCE(?, label) WHERE merchant_id = ? AND device_id = ?').run(
      now.toISOString(),
      label,
      merchantId,
      deviceId
    );
    return { revoked: false as const, isNew: false, cooldownUntil: existing.cooldown_until };
  }
  const others = (
    await db.prepare('SELECT COUNT(*) AS n FROM merchant_devices WHERE merchant_id = ? AND revoked_at IS NULL').get(merchantId) as { n: number }
  ).n;
  const cooldownUntil = others > 0 ? addHours(now, config.cooldownHours).toISOString() : null;
  await db.prepare(`
    INSERT INTO merchant_devices (merchant_id, device_id, label, first_seen_at, last_seen_at, cooldown_until)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(merchantId, deviceId, label, now.toISOString(), now.toISOString(), cooldownUntil);
  await audit({ actorType: 'MERCHANT', actorId: merchantId, action: 'DEVICE_LINKED', target: deviceId, result: 'OK', ip, deviceId, details: { cooldown_until: cooldownUntil } });
  if (others > 0) {
    await alertMerchant(
      merchantId,
      'NEW_DEVICE',
      'Se vinculó un dispositivo nuevo a tu cuenta',
      `${label || 'Un dispositivo'} ingresó con tu PIN. Por seguridad, tus límites de cobro estarán reducidos por ${config.cooldownHours} horas. Si no fuiste tú, desvincúlalo desde Perfil › Dispositivos.`,
      deviceId
    );
  }
  return { revoked: false as const, isNew: true, cooldownUntil };
}

// --------------------------------------------------------------- sesiones

interface SessionPayload {
  sid: string;
  mid: string;
  did: string;
  exp: number;
}

function signSession(payload: SessionPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `ks1.${body}.${hmac(secrets.sessionSecret, `ks1.${body}`, 'base64url')}`;
}

function parseSession(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'ks1') return null;
  const expected = hmac(secrets.sessionSecret, `ks1.${parts[1]}`, 'base64url');
  if (!safeEqual(parts[2], expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as SessionPayload;
    if (typeof p.exp !== 'number' || p.exp * 1000 < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

export async function issueSession(merchantId: string, deviceId: string) {
  const sid = randomId('ses', 12);
  const now = new Date();
  const expires = new Date(now.getTime() + config.sessionTtlSec * 1000);
  await db.prepare('INSERT INTO merchant_sessions (id, merchant_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    sid,
    merchantId,
    deviceId,
    now.toISOString(),
    expires.toISOString()
  );
  const token = signSession({ sid, mid: merchantId, did: deviceId, exp: Math.floor(expires.getTime() / 1000) });
  return { sessionId: sid, accessToken: token, expiresAt: expires.toISOString() };
}

export async function revokeSessions(
  merchantId: string,
  opts: { exceptSessionId?: string; exceptDeviceId?: string; deviceId?: string; scope?: DeviceSessionScope } = {}
) {
  const now = nowIso();
  const scopeClause = deviceScopeSql(opts.scope);
  let changes = 0;
  if (opts.exceptDeviceId) {
    changes = (await db
      .prepare(`UPDATE merchant_sessions SET revoked_at = ? WHERE merchant_id = ? AND device_id <> ? AND revoked_at IS NULL${scopeClause}`)
      .run(now, merchantId, opts.exceptDeviceId)).changes;
  } else if (opts.deviceId) {
    changes = (await db
      .prepare('UPDATE merchant_sessions SET revoked_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL')
      .run(now, merchantId, opts.deviceId)).changes;
  } else {
    changes = (await db
      .prepare(`UPDATE merchant_sessions SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL AND id IS DISTINCT FROM ?${scopeClause}`)
      .run(now, merchantId, opts.exceptSessionId ?? null)).changes;
  }
  await invalidateMerchantAuthCache(merchantId);
  return changes;
}

// ------------------------------------------- refresh tokens (rotación + reuse detection)
// TTL 90 días. Cada uso rota el token (el anterior se marca used_at). Si alguien presenta un token
// ya rotado, toda la familia se revoca (indica robo): el comercio debe reingresar su PIN.
const REFRESH_TTL_HOURS = 24 * 90;

export async function issueRefreshToken(
  merchantId: string,
  deviceId: string,
  familyId?: string,
): Promise<string> {
  const token = randomToken(32);
  const id = randomToken(16);
  const fid = familyId ?? randomToken(16);
  await db.prepare(
    'INSERT INTO refresh_tokens (id, family_id, merchant_id, device_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, fid, merchantId, deviceId, sha256Hex(token), nowIso(), addHours(new Date(), REFRESH_TTL_HOURS).toISOString());
  return token;
}

export interface RotateResult {
  merchantId: string;
  deviceId: string;
  newRefreshToken: string;
}

/**
 * Verifica y rota un refresh token.
 * - Válido y no usado → lo marca usado, emite sucesor en la misma familia, devuelve RotateResult.
 * - Ya usado (reuse) → revoca toda la familia y devuelve null (posible robo de token).
 * - Expirado / revocado / no existe → devuelve null.
 */
export async function rotateRefreshToken(rawToken: string): Promise<RotateResult | null> {
  const hash = sha256Hex(rawToken);
  return db.tx(async () => {
    const row = (await db
      .prepare('SELECT id, family_id, merchant_id, device_id, expires_at, used_at, revoked_at FROM refresh_tokens WHERE token_hash = ?')
      .get(hash)) as
      | { id: string; family_id: string; merchant_id: string; device_id: string; expires_at: string; used_at: string | null; revoked_at: string | null }
      | undefined;

    if (!row) return null;
    await db.lock(`rt:${row.family_id}`);

    // Reuse detection: token ya fue rotado → revocar familia entera.
    if (row.used_at) {
      await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(nowIso(), row.family_id);
      return null;
    }

    if (row.revoked_at || new Date(row.expires_at) < new Date()) return null;

    // Verificar que el dispositivo siga vinculado (no revocado).
    const dev = await getDevice(row.merchant_id, row.device_id);
    if (dev?.revoked_at) {
      await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(nowIso(), row.family_id);
      return null;
    }

    // Marcar usado atómicamente para impedir carreras concurrentes.
    const claimed = (
      await db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL').run(nowIso(), row.id)
    ).changes;
    if (claimed !== 1) {
      await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(nowIso(), row.family_id);
      return null;
    }

    const newToken = await issueRefreshToken(row.merchant_id, row.device_id, row.family_id);
    return { merchantId: row.merchant_id, deviceId: row.device_id, newRefreshToken: newToken };
  });
}

/** Revoca todos los refresh tokens activos de un comercio (en logout, cambio de PIN o por clase de dispositivo). */
export async function revokeAllRefreshTokens(merchantId: string, exceptDeviceId?: string, scope: DeviceSessionScope = 'all') {
  const scopeClause = deviceScopeSql(scope);
  if (exceptDeviceId) {
    await db
      .prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE merchant_id = ? AND device_id IS DISTINCT FROM ? AND revoked_at IS NULL${scopeClause}`)
      .run(nowIso(), merchantId, exceptDeviceId);
    await invalidateMerchantAuthCache(merchantId);
    return;
  }
  await db.prepare(`UPDATE refresh_tokens SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL${scopeClause}`).run(nowIso(), merchantId);
  await invalidateMerchantAuthCache(merchantId);
}

/** Revoca los refresh tokens de un dispositivo específico (al desvincularlo remotamente). */
export async function revokeDeviceRefreshTokens(merchantId: string, deviceId: string) {
  await db
    .prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL')
    .run(nowIso(), merchantId, deviceId);
  await invalidateMerchantAuthCache(merchantId);
}

// ------------------------------------------- token de identidad del dispositivo
// El id del comercio (X-Merchant-Id) NO es un secreto. Quien inicia sesión recibe además un
// token aleatorio de 256 bits ligado a su dispositivo (se guarda solo su hash, vence a los 30 días)
// que el cliente envía en X-Merchant-Token junto con X-Device-Id.
const IDENTITY_TTL_HOURS = 24 * 30;

export async function issueIdentityToken(merchantId: string, deviceId: string): Promise<string> {
  const token = randomToken(32);
  await db
    .prepare('UPDATE merchant_devices SET identity_token_hash = ?, identity_token_expires_at = ? WHERE merchant_id = ? AND device_id = ? AND revoked_at IS NULL')
    .run(sha256Hex(token), addHours(new Date(), IDENTITY_TTL_HOURS).toISOString(), merchantId, deviceId);
  return token;
}

/** Invalida los tokens de identidad del comercio (todos, o los de una clase excepto un dispositivo). */
export async function revokeIdentityTokens(merchantId: string, exceptDeviceId?: string, scope: DeviceSessionScope = 'all') {
  const scopeClause = deviceScopeSql(scope);
  await db
    .prepare(`UPDATE merchant_devices SET identity_token_hash = NULL, identity_token_expires_at = NULL WHERE merchant_id = ? AND device_id IS DISTINCT FROM ?${scopeClause}`)
    .run(merchantId, exceptDeviceId ?? null);
  await invalidateMerchantAuthCache(merchantId);
}

/** Invalida el token de identidad de un dispositivo concreto (p. ej. al cerrar sesión). */
export async function revokeDeviceIdentityToken(merchantId: string, deviceId: string) {
  await db
    .prepare('UPDATE merchant_devices SET identity_token_hash = NULL, identity_token_expires_at = NULL WHERE merchant_id = ? AND device_id = ?')
    .run(merchantId, deviceId);
}

/** Revoca las llaves biométricas EC P-256 registradas del comercio. */
export async function revokeBiometricKeys(merchantId: string, exceptDeviceId?: string) {
  await db
    .prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND device_id IS DISTINCT FROM ? AND revoked_at IS NULL')
    .run(nowIso(), merchantId, exceptDeviceId ?? null);
}

/** Comprueba si la cuenta de usuario asociada al comercio está cerrada o en eliminación (ARCO). */
export async function isMerchantAccountClosed(merchantId: string): Promise<boolean> {
  if (upstashRedisEnabled()) {
    const cached = await redisGetJson<{ closed: boolean }>(closedCacheKey(merchantId));
    if (cached !== null) return Boolean(cached.closed);
  }
  const row = await coreDb.get<{ status: string | null }>(
    'SELECT u.status FROM merchant_profiles m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?',
    merchantId
  );
  const closed = row?.status === 'DELETION_REQUESTED' || row?.status === 'CLOSED';
  if (upstashRedisEnabled()) {
    void redisSetJson(closedCacheKey(merchantId), { closed }, SESSION_CACHE_TTL_SEC).catch(() => {});
  }
  return closed;
}

export function merchantTokenRequired(): boolean {
  const flag = process.env.KUOTA_REQUIRE_MERCHANT_TOKEN;
  return config.isProd ? flag !== '0' : flag === '1';
}

/** Comprueba X-Merchant-Token + X-Device-Id (o cookies HttpOnly de Kuota Studio) contra el comercio indicado. */
export async function verifyIdentityToken(req: Request, merchantId: string): Promise<boolean> {
  const token = headerString(req, 'x-merchant-token') || studioCookieValue(req, 'identityToken');
  const deviceId = headerString(req, 'x-device-id') || studioCookieValue(req, 'deviceId');
  if (!token || !deviceId || !isValidDeviceId(deviceId)) return false;
  const row = (await db
    .prepare('SELECT identity_token_hash, identity_token_expires_at, revoked_at FROM merchant_devices WHERE merchant_id = ? AND device_id = ?')
    .get(merchantId, deviceId)) as { identity_token_hash: string | null; identity_token_expires_at: string | null; revoked_at: string | null } | undefined;
  if (!row?.identity_token_hash || row.revoked_at) return false;
  if (!row.identity_token_expires_at || new Date(row.identity_token_expires_at) < new Date()) return false;
  return safeEqual(row.identity_token_hash, sha256Hex(token));
}

/** Exige sesión válida, no revocada y del mismo dispositivo que la abrió (header Bearer o cookie HttpOnly de Studio). */
export async function requireMerchant(req: Request, res: Response, next: NextFunction) {
  const header = headerString(req, 'authorization');
  const bearerToken = header?.startsWith('Bearer ') ? header.slice(7).trim() : studioCookieValue(req, 'accessToken');
  if (!bearerToken) {
    return fail(res, 401, 'SESSION_REQUIRED', 'Ingresa tu PIN para continuar.');
  }
  const payload = parseSession(bearerToken);
  if (!payload) return fail(res, 401, 'SESSION_EXPIRED', 'Tu sesión venció. Ingresa tu PIN otra vez.');
  const deviceId = headerString(req, 'x-device-id') || studioCookieValue(req, 'deviceId');
  if (!deviceId || deviceId !== payload.did) {
    return fail(res, 401, 'DEVICE_MISMATCH', 'Esta sesión pertenece a otro dispositivo. Ingresa tu PIN otra vez.');
  }

  // v5.23 (10K concurrentes): caché Redis de sesión verificada (TTL 45s) ligada a la época de revocación del comercio.
  // En acierto de caché = 0 consultas a PostgreSQL; cualquier revocación/logout incrementa la época al instante (<5 ms).
  const redisActive = upstashRedisEnabled();
  let curEpoch = '0';
  if (redisActive) {
    const [cached, epoch] = await Promise.all([
      redisGetJson<{ mid: string; did: string; expMs: number; epoch: string; closed: boolean }>(sessionCacheKey(payload.sid)),
      redisGetString(merchantRevEpochKey(payload.mid))
    ]);
    curEpoch = epoch ?? '0';
    if (
      cached &&
      cached.mid === payload.mid &&
      cached.did === payload.did &&
      cached.epoch === curEpoch &&
      cached.expMs > Date.now()
    ) {
      if (cached.closed) {
        return fail(res, 403, 'ACCOUNT_CLOSED', 'Esta cuenta fue cerrada o está en proceso de eliminación.');
      }
      req.auth = { merchantId: payload.mid, sessionId: payload.sid, deviceId: payload.did };
      return next();
    }
  }

  // En fallo de caché: 1 solo JOIN (merchant_sessions + merchant_devices) en vez de 2 consultas separadas.
  const row = (await db
    .prepare(
      `SELECT s.revoked_at AS s_revoked, s.expires_at AS s_expires, d.device_id AS d_id, d.revoked_at AS d_revoked
       FROM merchant_sessions s
       LEFT JOIN merchant_devices d ON d.merchant_id = s.merchant_id AND d.device_id = s.device_id
       WHERE s.id = ? AND s.merchant_id = ? AND s.device_id = ?`
    )
    .get(payload.sid, payload.mid, payload.did)) as
    | { s_revoked: string | null; s_expires: string; d_id: string | null; d_revoked: string | null }
    | undefined;
  const expMs = row ? new Date(row.s_expires).getTime() : 0;
  if (!row || row.s_revoked || expMs < Date.now() || !row.d_id || row.d_revoked) {
    return fail(res, 401, 'SESSION_REVOKED', 'Tu sesión fue cerrada. Ingresa tu PIN otra vez.');
  }
  const closed = await isMerchantAccountClosed(payload.mid);
  if (redisActive) {
    const remainingSec = Math.max(1, Math.floor((expMs - Date.now()) / 1000));
    await redisSetJson(
      sessionCacheKey(payload.sid),
      { mid: payload.mid, did: payload.did, expMs, epoch: curEpoch, closed },
      Math.min(SESSION_CACHE_TTL_SEC, remainingSec)
    ).catch(() => {});
  }
  if (closed) {
    return fail(res, 403, 'ACCOUNT_CLOSED', 'Esta cuenta fue cerrada o está en proceso de eliminación.');
  }
  req.auth = { merchantId: payload.mid, sessionId: payload.sid, deviceId: payload.did };
  next();
}

// ------------------------------------------------- step-up y consentimiento

export type StepUpAction = 'CREATE_LINK' | 'RAISE_LIMITS' | 'REVOKE_DEVICE';
export const STEP_UP_ACTIONS: StepUpAction[] = ['CREATE_LINK', 'RAISE_LIMITS', 'REVOKE_DEVICE'];

type Params = Record<string, string | number>;

/** Resumen que ve el comercio y que queda en su registro de consentimiento. */
export function describeAction(action: StepUpAction, params: Params): string | null {
  const n = (k: string) => (typeof params[k] === 'number' && Number.isInteger(params[k]) && (params[k] as number) > 0 ? (params[k] as number) : null);
  switch (action) {
    case 'CREATE_LINK': {
      const amount = n('amount_cents');
      return amount ? `Crear un link de cobro por ${formatSoles(amount)}` : null;
    }
    case 'RAISE_LIMITS': {
      const perTx = n('per_tx_cents');
      const daily = n('daily_cents');
      const count = n('daily_count');
      if (!perTx || !daily || !count) return null;
      return `Cambiar tus límites a ${formatSoles(perTx)} por cobro, ${formatSoles(daily)} por día y ${count} cobros por día (las subidas rigen en ${config.limitRaiseDelayHours} h)`;
    }
    case 'REVOKE_DEVICE': {
      const id = params.device_id;
      return typeof id === 'string' && isValidDeviceId(id) ? 'Cerrar sesión y desvincular un dispositivo de tu cuenta' : null;
    }
  }
}

const paramsHash = (action: string, params: Params) => sha256Hex(`${action}|${canonicalJson(params)}`);

export function stepUpRequired(res: Response, action: StepUpAction, params: Params, reason?: string) {
  return fail(res, 403, 'STEP_UP_REQUIRED', 'Confirma esta operación con tu PIN.', {
    step_up: { action, params, summary: describeAction(action, params), reason: reason ?? null }
  });
}

/** Verifica el PIN, registra el consentimiento y emite un permiso de un solo uso para esa acción exacta. */
export async function grantStepUp(req: Request, auth: MerchantAuth, pin: unknown, action: unknown, params: unknown) {
  if (typeof action !== 'string' || !STEP_UP_ACTIONS.includes(action as StepUpAction)) {
    return { ok: false as const, status: 422, code: 'ACTION_INVALID', message: 'Acción no reconocida.' };
  }
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { ok: false as const, status: 422, code: 'PARAMS_INVALID', message: 'Parámetros de la acción inválidos.' };
  }
  const p = params as Params;
  const summary = describeAction(action as StepUpAction, p);
  if (!summary) return { ok: false as const, status: 422, code: 'PARAMS_INVALID', message: 'Parámetros de la acción inválidos.' };

  const ip = clientIp(req);
  const check = await checkPin(auth.merchantId, pin, { ip, deviceId: auth.deviceId, purpose: `STEP_UP:${action}` });
  if (!check.ok) return check;

  const now = new Date();
  const consentId = randomId('cns', 10);
  await db.prepare(`
    INSERT INTO consent_records (id, merchant_id, device_id, session_id, action, summary, params_json, ip, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(consentId, auth.merchantId, auth.deviceId, auth.sessionId, action, summary, canonicalJson(p), ip, now.toISOString());

  const token = randomToken(24);
  const expiresAt = new Date(now.getTime() + config.stepUpTtlSec * 1000).toISOString();
  await db.prepare(`
    INSERT INTO step_up_grants (id, session_id, merchant_id, action, params_hash, consent_id, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(sha256Hex(token), auth.sessionId, auth.merchantId, action, paramsHash(action, p), consentId, expiresAt);

  await audit({ actorType: 'MERCHANT', actorId: auth.merchantId, action: 'STEP_UP_GRANTED', target: action, result: 'OK', ip, deviceId: auth.deviceId, details: { consent_id: consentId, summary } });
  return { ok: true as const, token, expiresAt, summary, consentId };
}

/** Consume el permiso de X-Step-Up-Token si coincide con esta sesión, acción y parámetros. */
export async function consumeStepUp(req: Request, action: StepUpAction, params: Params): Promise<string | null> {
  const token = headerString(req, 'x-step-up-token');
  if (!token || !req.auth) return null;
  const grant = await db.prepare('SELECT * FROM step_up_grants WHERE id = ?').get(sha256Hex(token)) as
    | { session_id: string; action: string; params_hash: string; consent_id: string; expires_at: string; used_at: string | null }
    | undefined;
  if (
    !grant ||
    grant.used_at ||
    grant.session_id !== req.auth.sessionId ||
    grant.action !== action ||
    grant.params_hash !== paramsHash(action, params) ||
    new Date(grant.expires_at) < new Date()
  ) {
    return null;
  }
  const used = await db.prepare('UPDATE step_up_grants SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), sha256Hex(token));
  return used.changes === 1 ? grant.consent_id : null;
}
