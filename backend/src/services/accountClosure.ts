// Baja de cuenta del Emprendedor.
//
// Se conservan (obligación legal y contable): ventas, créditos y cuotas, cobros, libro mayor y bitácora.
// Se borran o anonimizan: nombre, DNI, celular, RUC, dirección, resumen de KYC, avatar, tokens de notificación,
// PIN, huella, dispositivos y sesiones.
// Mientras haya deuda, cobros por liquidar o un perfil de Proveedor en la misma cuenta, no se puede cerrar.
import { paymentsDb, db as coreDb } from '../db/client.js';
import { revokeAllRefreshTokens, revokeIdentityTokens, revokeSessions } from '../security/auth.js';
import { nowIso } from '../security/time.js';

export interface ClosureBlocker {
  code: 'ACTIVE_CREDIT' | 'PENDING_INSTALLMENTS' | 'OPEN_LINKS' | 'UNSETTLED_PAYMENTS' | 'PROVIDER_PROFILE';
  message: string;
}

const count = (row: unknown) => Number((row as { n?: number | string } | undefined)?.n ?? 0);

export async function closureBlockers(merchantId: string): Promise<ClosureBlocker[]> {
  const blockers: ClosureBlocker[] = [];
  const credit = await coreDb.get("SELECT COUNT(*) AS n FROM credit_purchases WHERE merchant_id = ? AND status IN ('ACTIVE_ON_TIME', 'ACTIVE_OVERDUE')", merchantId);
  if (count(credit) > 0) blockers.push({ code: 'ACTIVE_CREDIT', message: 'Tienes una compra al crédito activa. Termina de pagarla para cerrar tu cuenta.' });
  const pending = await coreDb.get("SELECT COUNT(*) AS n FROM installments i JOIN credit_purchases p ON p.id = i.purchase_id WHERE p.merchant_id = ? AND i.status = 'PENDING'", merchantId);
  if (count(pending) > 0) blockers.push({ code: 'PENDING_INSTALLMENTS', message: 'Tienes cuotas pendientes de pago.' });
  const open = await paymentsDb.get("SELECT COUNT(*) AS n FROM payment_links WHERE merchant_id = ? AND status IN ('ACTIVE', 'ON_HOLD')", merchantId);
  if (count(open) > 0) blockers.push({ code: 'OPEN_LINKS', message: 'Tienes links de cobro abiertos. Cancélalos o espera a que venzan.' });
  const unsettled = await paymentsDb.get("SELECT COUNT(*) AS n FROM payment_links WHERE merchant_id = ? AND status = 'PAID' AND settled_at IS NULL", merchantId);
  if (count(unsettled) > 0) blockers.push({ code: 'UNSETTLED_PAYMENTS', message: 'Tienes cobros pagados que aún no se te liquidan. Espera a recibirlos para cerrar tu cuenta.' });
  const provider = await coreDb.get('SELECT p.id FROM provider_profiles p JOIN merchant_profiles m ON m.user_id = p.user_id WHERE m.id = ? LIMIT 1', merchantId);
  if (provider) blockers.push({ code: 'PROVIDER_PROFILE', message: 'Tu cuenta también tiene un perfil de Proveedor. Para cerrarla escríbenos desde Ayuda.' });
  return blockers;
}

/** Anonimiza y cierra. Idempotente: si ya estaba cerrada no hace nada. */
export async function closeAccount(merchantId: string, reason: string | null): Promise<{ closedAt: string } | null> {
  const merchant = (await coreDb.get('SELECT id, user_id, session_id, closed_at FROM merchant_profiles WHERE id = ?', merchantId)) as
    | { id: string; user_id: string | null; session_id: string | null; closed_at: string | null }
    | undefined;
  if (!merchant) return null;
  if (merchant.closed_at) return { closedAt: merchant.closed_at };
  const closedAt = nowIso();

  await coreDb.tx(async () => {
    await coreDb.run(
      `UPDATE merchant_profiles SET business_name = 'Cuenta cerrada', ruc = NULL, ruc_verified = FALSE, address = NULL, district = NULL,
         dni = NULL, full_name = NULL, phone = NULL, closed_at = ?, closure_reason = ?, updated_at = utc_now_text() WHERE id = ?`,
      closedAt, reason, merchantId
    );
    if (merchant.user_id) {
      await coreDb.run("UPDATE users SET phone = NULL, first_name = NULL, last_name = NULL, security_pin = NULL, status = 'CLOSED' WHERE id = ?", merchant.user_id);
      await coreDb.run('UPDATE onboarding_sessions SET ip = NULL, user_agent = NULL, security_pin = NULL WHERE user_id = ?', merchant.user_id);
      await coreDb.run('DELETE FROM device_tokens WHERE user_id = ?', merchant.user_id);
    }
    if (merchant.session_id) {
      // Las imágenes del DNI no se guardan (Didit las procesa); aquí queda el resumen de la verificación, con nombre y documento.
      await coreDb.run('UPDATE kyc_requests SET verification_url = NULL, decision_summary_json = NULL WHERE session_id = ?', merchant.session_id);
      await coreDb.run('UPDATE kyc_checks SET result_json = NULL WHERE request_id IN (SELECT id FROM kyc_requests WHERE session_id = ?)', merchant.session_id);
    }
    // El texto libre del cuaderno puede nombrar personas; los montos y categorías se conservan para la contabilidad.
    await coreDb.run('UPDATE expenses SET concept = NULL WHERE merchant_id = ?', merchantId);
    await coreDb.run('DELETE FROM merchant_avatars WHERE merchant_id = ?', merchantId);
    await coreDb.run('DELETE FROM notification_preferences WHERE merchant_id = ?', merchantId);
  });

  // Zona de pagos: se corta el acceso. Cada paso es idempotente.
  await revokeSessions(merchantId);
  await revokeIdentityTokens(merchantId);
  await revokeAllRefreshTokens(merchantId);
  await paymentsDb.run('UPDATE merchant_devices SET revoked_at = COALESCE(revoked_at, ?), label = NULL WHERE merchant_id = ?', closedAt, merchantId);
  await paymentsDb.run('UPDATE biometric_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE merchant_id = ?', closedAt, merchantId);
  await paymentsDb.run('DELETE FROM merchant_credentials WHERE merchant_id = ?', merchantId);
  return { closedAt };
}
