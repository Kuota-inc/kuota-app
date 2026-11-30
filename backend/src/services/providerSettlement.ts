// Cuenta de abono del proveedor: el primer registro es inmediato; cambiar una cuenta ya registrada
// queda pendiente durante una espera y la cuenta vigente sigue recibiendo los abonos.
import { db } from '../db/database.js';

export const SETTLEMENT_CHANGE_DELAY_HOURS = 24;

export const effectiveAt = (now: Date) => new Date(now.getTime() + SETTLEMENT_CHANGE_DELAY_HOURS * 3_600_000).toISOString();

/** Activa el cambio pendiente si su espera ya venció. Se llama antes de leer o usar la cuenta vigente. */
export async function activateDueSettlementChange(providerId: string, now = new Date()): Promise<boolean> {
  const done = await db
    .prepare(
      `UPDATE provider_profiles
          SET settlement_bank = settlement_pending_bank, settlement_cci = settlement_pending_cci,
              settlement_pending_bank = NULL, settlement_pending_cci = NULL, settlement_pending_at = NULL,
              updated_at = utc_now_text()
        WHERE id = ? AND settlement_pending_cci IS NOT NULL AND settlement_pending_at <= ?`
    )
    .run(providerId, now.toISOString());
  return done.changes > 0;
}

export async function cancelPendingSettlementChange(providerId: string): Promise<boolean> {
  const done = await db
    .prepare(
      `UPDATE provider_profiles
          SET settlement_pending_bank = NULL, settlement_pending_cci = NULL, settlement_pending_at = NULL, updated_at = utc_now_text()
        WHERE id = ? AND settlement_pending_cci IS NOT NULL`
    )
    .run(providerId);
  return done.changes > 0;
}
