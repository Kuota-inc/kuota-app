// Baja de cuenta del Proveedor (mismas reglas que el Emprendedor: se conserva lo que la ley y la contabilidad exigen).
//
// Se conservan: compras a crédito y su ledger. Se borran o anonimizan: razón social, RUC, DNI del representante, celular,
// cuenta bancaria de liquidación (y la pendiente), PIN, tokens, catálogo y logo.
// Mientras haya compras sin saldar con este proveedor no se puede cerrar: el comercio aún le debe o él aún debe liquidar.
import { db as coreDb } from '../db/client.js';
import { nowIso } from '../security/time.js';

export interface ProviderClosureBlocker {
  code: 'OPEN_CREDIT_PURCHASES';
  message: string;
}

export async function providerClosureBlockers(providerId: string): Promise<ProviderClosureBlocker[]> {
  const open = (await coreDb.get(
    "SELECT COUNT(*) AS n FROM credit_purchases WHERE provider_id = ? AND status IN ('ACTIVE_ON_TIME', 'ACTIVE_OVERDUE')",
    providerId
  )) as { n?: number | string } | undefined;
  return Number(open?.n ?? 0) > 0
    ? [{ code: 'OPEN_CREDIT_PURCHASES', message: 'Tienes compras a crédito sin saldar. Espera a que se paguen para cerrar tu cuenta.' }]
    : [];
}

/** Anonimiza y cierra. Idempotente: si ya estaba cerrada no hace nada. */
export async function closeProviderAccount(providerId: string, reason: string | null): Promise<{ closedAt: string } | null> {
  const prov = (await coreDb.get('SELECT id, closed_at FROM provider_profiles WHERE id = ?', providerId)) as
    | { id: string; closed_at: string | null }
    | undefined;
  if (!prov) return null;
  if (prov.closed_at) return { closedAt: prov.closed_at };
  const closedAt = nowIso();
  await coreDb.tx(async () => {
    await coreDb.run(
      `UPDATE provider_profiles SET legal_name = 'Cuenta cerrada', ruc = NULL, legal_rep_dni = NULL, whatsapp = NULL,
         settlement_bank = NULL, settlement_cci = NULL, settlement_pending_bank = NULL, settlement_pending_cci = NULL, settlement_pending_at = NULL,
         pin_hash = NULL, access_token_hash = NULL, provider_token_expires_at = NULL, kyc_status = 'CLOSED', approved_limit_cents = 0,
         closed_at = ?, closure_reason = ?, updated_at = utc_now_text() WHERE id = ?`,
      closedAt, reason, providerId
    );
    await coreDb.run('DELETE FROM provider_product_variants WHERE product_id IN (SELECT id FROM provider_products WHERE provider_id = ?)', providerId);
    await coreDb.run('DELETE FROM provider_products WHERE provider_id = ?', providerId);
    await coreDb.run('DELETE FROM provider_avatars WHERE provider_id = ?', providerId);
  });
  return { closedAt };
}
