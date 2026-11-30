// Verificación del PIN del proveedor con bloqueo por intentos. La usan todas las acciones que lo exigen
// (cuenta de liquidación, baja de cuenta): una sola regla de intentos y bloqueo.
import { db } from '../db/database.js';
import { audit } from '../security/audit.js';
import { config } from '../security/config.js';
import { verifyPin } from '../security/crypto.js';

export type ProviderPinResult = { ok: true } | { ok: false; status: 401 | 409 | 423; code: string; message: string };

export async function checkProviderPin(providerId: string, pin: unknown, purpose: string, ip: string | null): Promise<ProviderPinResult> {
  const prov = (await db.prepare('SELECT pin_hash, pin_failed_attempts, pin_locked_until FROM provider_profiles WHERE id = ?').get(providerId)) as
    | { pin_hash: string | null; pin_failed_attempts: number | null; pin_locked_until: string | null }
    | undefined;
  if (!prov?.pin_hash) return { ok: false, status: 409, code: 'PIN_NOT_CONFIGURED', message: 'Primero crea tu PIN.' };
  const now = new Date();
  if (prov.pin_locked_until && new Date(prov.pin_locked_until) > now) {
    const minutes = Math.ceil((new Date(prov.pin_locked_until).getTime() - now.getTime()) / 60_000);
    return { ok: false, status: 423, code: 'PIN_LOCKED', message: `Bloqueamos el PIN por varios intentos fallidos. Inténtalo en ${minutes} min.` };
  }
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin) || !verifyPin(pin, prov.pin_hash)) {
    // P0-2 / F8: incremento atómico en PostgreSQL para evitar bypass por peticiones paralelas.
    const inc = (await db.prepare(
      'UPDATE provider_profiles SET pin_failed_attempts = COALESCE(pin_failed_attempts, 0) + 1 WHERE id = ? RETURNING pin_failed_attempts'
    ).get(providerId)) as { pin_failed_attempts: number } | undefined;
    const attempts = inc?.pin_failed_attempts ?? (prov.pin_failed_attempts ?? 0) + 1;
    if (attempts >= config.pinMaxAttempts) {
      const lockedUntil = new Date(now.getTime() + config.pinLockMinutes * 60_000).toISOString();
      await db.prepare('UPDATE provider_profiles SET pin_failed_attempts = 0, pin_locked_until = ? WHERE id = ?').run(lockedUntil, providerId);
      await audit({ actorType: 'MERCHANT', actorId: providerId, action: 'PIN_LOCKED', result: 'DENIED', ip, details: { role: 'PROVIDER', purpose } });
      return { ok: false, status: 423, code: 'PIN_LOCKED', message: `Bloqueamos el PIN por ${config.pinLockMinutes} min por varios intentos fallidos.` };
    }
    const left = config.pinMaxAttempts - attempts;
    return { ok: false, status: 401, code: 'PIN_INVALID', message: `PIN incorrecto. Te queda${left === 1 ? '' : 'n'} ${left} intento${left === 1 ? '' : 's'}.` };
  }
  return { ok: true };
}
